/**
 * Legal document translation (Feature 2) — vision-native, structure-preserving.
 *
 * Unlike a flat OCR→text→translate chain (which discards all layout before
 * translation even begins), this sends the SOURCE document straight to a vision
 * model and does OCR + translation + structuring in ONE pass. The model sees the
 * actual page (faded ink, handwriting, stamps) and reasons about degraded
 * characters using legal context, emitting a typed block model (see model.ts)
 * with the translation already done.
 *
 * The heavy lifting (PDF batching, bounded-concurrency vision calls, JSON
 * parsing, block coercion) lives in src/lib/vision/structured.ts and is shared
 * with the OCR feature; this module only supplies the translation prompt and
 * wraps the result into a TranslationResult.
 *
 * Source language is auto-detected; the target language is user-selected. Each
 * run carries a `flagged` flag — when the model cannot confidently read part of
 * the source it flags that span rather than guessing.
 */

import {
  assembleBlocks,
  type ParsedBatch,
} from "../vision/structured";
import {
  type TranslationResult,
  countFlagged,
  flattenToSegments,
} from "./model";
import {
  languageCode,
  foreignScriptShare,
  scriptOf,
  stripGlosses,
} from "./languages";

/** One name or term as written in the source and as the model spelled it. */
export interface GlossaryEntry {
  source: string;
  english: string;
}

/** Most entries carried into one prompt. A long bundle can name hundreds of
 *  people; the earliest are the parties, which matter most. */
const GLOSSARY_MAX = 80;

/**
 * Collect the names earlier batches reported, first spelling wins, deduped on
 * the source form. Tolerates any junk the model put in `names`.
 */
export function collectGlossary(parsed: ParsedBatch[]): GlossaryEntry[] {
  const seen = new Map<string, GlossaryEntry>();
  for (const p of parsed) {
    if (!p || !Array.isArray(p.names)) continue;
    for (const raw of p.names) {
      const r = (raw ?? {}) as Record<string, unknown>;
      const source = typeof r.source === "string" ? r.source.trim() : "";
      const english = typeof r.english === "string" ? r.english.trim() : "";
      if (!source || !english || source.length > 80 || english.length > 80) continue;
      const key = source.toLowerCase();
      if (!seen.has(key)) seen.set(key, { source, english });
      if (seen.size >= GLOSSARY_MAX) return [...seen.values()];
    }
  }
  return [...seen.values()];
}

function glossarySection(glossary: GlossaryEntry[]): string {
  if (glossary.length === 0) return "";
  const lines = glossary.map((g) => `- ${g.source} → ${g.english}`).join("\n");
  return `

Earlier pages of this same document were translated separately. These are the names and terms they spelled (as written in the source → English used):
${lines}
When the SAME name or term appears on these pages, spell it the same way so the document reads consistently. This list only settles spelling. Never use it to decide what a page says: read every name, number, date and place from the page itself, and if the page shows a different name, write what the page shows.`;
}

function buildPrompt(targetLanguage: string, glossary: GlossaryEntry[] = []): string {
  return `You are a meticulous legal translator and document-structure parser for Indian legal documents.

You are given a legal/official document. In ONE pass:
1. Read every word — including faded typewriter ink, handwriting, stamps, seals, and marginalia. Use surrounding legal context to resolve degraded characters; never invent content.
2. Translate everything faithfully into ${targetLanguage}, preserving legal meaning, and reproduce the document's STRUCTURE as typed blocks.

Output ONLY a JSON object (no prose, no code fences) of this exact shape:
{"detected_language": "<source language name>", "blocks": [ <block>, ... ], "names": [{"source": "<as written in the source>", "english": "<your spelling>"}, ...]}

Each <block> is exactly one of:
- {"type":"heading","level":1|2|3,"runs":[<run>]}              // court name (level 1), section titles like "Order", "Present:" (level 2/3)
- {"type":"paragraph","number":"<original number e.g. 1.>"|null,"runs":[<run>]}  // body paragraphs; keep the ORIGINAL numbering, never renumber
- {"type":"kv","rows":[{"key":"<label>","value":[<run>]}]}     // a label:value block such as the cause-title (Presiding Officer, Bail Application No., C.I.S., C.N.R.)
- {"type":"table","header":["<col>",...],"rows":[[[<run>],...],...]}  // real tables, e.g. the prior-bail-applications footnote table
- {"type":"partyLabel","runs":[<run>]}                          // party designations like "--- Applicant-Accused", "--- Non-Applicant", "Versus"
- {"type":"signature","runs":[<run>]}                           // signatory block (judge name + designation)

Each <run> is {"text":"<translated text>","italic":<bool>,"bold":<bool>,"flagged":<bool>,"note":<string|null>}.

Rules:
- Set "italic":true on case citations / case names (e.g. Prabir Purkayastha Vs State (NCT of Delhi)).
- Reproduce ALL numbers, dates, FIR/case numbers, statute section numbers, phone numbers, IMEI/IDs and proper names EXACTLY. Transliterate names; if unsure of a spelling, set "flagged":true.
- Keep each paragraph's original number in "number" (e.g. "1.", "2."). Use null when a paragraph has no number.
- If any span is illegible, ambiguous, cut off, or in a script you cannot confidently read, set "flagged":true on that run and explain in "note". Give your best-effort text but NEVER guess at unreadable content — a flagged gap is far safer than a confident wrong translation.
- Emit the content ONCE in natural reading order. Do NOT repeat running page-headers/footers that appear on every page.
- Do not summarise, add commentary, or omit anything.
- "names" lists each person, place, police station, court and organisation name you transliterated, once each, so later pages of the same document can spell them the same way. Use [] when there are none.${glossarySection(glossary)}`;
}

/**
 * Above this share of non-target-script letters, a batch's output is treated as
 * untranslated. A genuine translation scores near zero (the verified Sonnet run
 * on the bylaws page left 1 Devanagari character in ~3,000), so this sits far
 * above the transliteration noise floor and far below a passthrough.
 *
 * The census is taken AFTER {@link stripGlosses}, so bilingual field labels a
 * faithful translation keeps ("Sections (धाराएं)") no longer count against it.
 */
const UNTRANSLATED_OUTPUT_SHARE = 0.15;

/** Collect every human-readable string out of a raw parsed batch. */
function collectText(value: unknown, out: string[]): void {
  if (Array.isArray(value)) {
    for (const v of value) collectText(v, out);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if ((key === "text" || key === "key") && typeof v === "string") out.push(v);
    else collectText(v, out);
  }
}

/**
 * Whether a batch came back structured but not translated.
 *
 * Checked on the easy route's output so run.ts can retry on the hard route
 * instead of shipping the source language to the user. Deliberately
 * script-based: it needs no second model call, and the failure it catches is
 * always a wholesale passthrough rather than a subtle mistranslation.
 */
export function batchLooksUntranslated(parsed: ParsedBatch, targetLanguage: string): boolean {
  const code = languageCode(targetLanguage);
  if (!parsed || !code) return false;
  const script = scriptOf(code);
  if (!script) return false;

  const out: string[] = [];
  collectText(parsed, out);
  const share = foreignScriptShare(stripGlosses(out.join(" "), script), code);
  return share != null && share > UNTRANSLATED_OUTPUT_SHARE;
}

/** Per-batch config. No structured-output schema — the detailed prompt + robust
 *  parsing suffice (see vision/structured.ts). The model is chosen per page by
 *  router.ts and run.ts, not here.
 *
 *  @param glossary spellings from earlier batches of the same job. */
export function translateBatchConfig(
  targetLanguage: string,
  glossary: GlossaryEntry[] = []
): { prompt: string; schema: Record<string, unknown> | null; feature: string } {
  return {
    prompt: buildPrompt(targetLanguage, glossary),
    schema: null,
    feature: "translate",
  };
}

/** Assemble per-batch results (in reading order) into the final TranslationResult. */
export function assembleTranslationResult(
  parsed: ParsedBatch[],
  kind: "pdf" | "image" | "text",
  targetLanguage: string
): TranslationResult {
  const { detectedLanguage, blocks, ocrUsed } = assembleBlocks(parsed, kind);
  return {
    detectedLanguage,
    targetLanguage,
    blocks,
    segments: flattenToSegments(blocks),
    flaggedCount: countFlagged(blocks),
    ocrUsed,
  };
}
