/**
 * Scoring. Two kinds of measure, kept apart on purpose:
 *
 *  - Deterministic: character error rate and word F1 of the reading against a
 *    VERIFIED transcript, and recall of every number in the reference. Cheap,
 *    repeatable, no model involved.
 *  - Judged: an error annotation of the translation against the reference
 *    (MQM-style: each error gets a category and a severity), plus a check of
 *    every critical fact. The judge also records whether each error sat inside a
 *    span the system flagged for review, because in a legal document a flagged
 *    error is a nuisance and a silent one is a liability.
 *
 * The judge is a Claude model and drafts were made with Claude, so judged scores
 * can favour Claude systems. Treat judged differences under ~10% as noise until a
 * person has spot-checked them (the review page shows judge annotations).
 */

import { type Item, type Gold, type Effort, claudeText, parseJson } from "./common.mts";
import type { PageText } from "./readers.mts";

// ── text normalisation ──────────────────────────────────────────────────────
const INDIC_DIGITS = /[०-९০-৯੦-੯૦-૯୦-୯௦-௯౦-౯೦-೯൦-൯۰-۹٠-٩]/g;
const DIGIT_BASES = [0x966, 0x9e6, 0xa66, 0xae6, 0xb66, 0xbe6, 0xc66, 0xce6, 0xd66, 0x6f0, 0x660];

export function asciiDigits(s: string): string {
  return s.replace(INDIC_DIGITS, (ch) => {
    const cp = ch.codePointAt(0)!;
    for (const b of DIGIT_BASES) if (cp >= b && cp <= b + 9) return String(cp - b);
    return ch;
  });
}

/** For reading comparisons: NFC, no zero-width marks, no uncertainty/label markup, one space. */
export function normForCer(s: string): string {
  return asciiDigits(
    s.normalize("NFC")
      .replace(/^--- page \d+ ---$/gm, " ")
      // Sarvam returns tables as HTML; the markup is layout, not text.
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
      .replace(/[\u200b-\u200d\ufeff]/g, "")
      .replace(/⟦\?([^⟧|]*)(?:\|[^⟧]*)?⟧/g, "$1") // keep the first reading of ⟦?a|b⟧
      .replace(/\[(?:stamp|signature|margin|seal)[^\]]*\]/gi, " ")
      .replace(/[“”"‘’'`]/g, "'")
      .replace(/[‐-―−]/g, "-")
      .replace(/\s+/g, " ")
  ).trim();
}

function levenshtein(a: string[], b: string[]): number {
  if (a.length < b.length) [a, b] = [b, a];
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** Character error rate over grapheme clusters, so a conjunct counts once. */
export function cer(hyp: string, ref: string): number {
  const seg = new Intl.Segmenter("und", { granularity: "grapheme" });
  const g = (s: string) => [...seg.segment(normForCer(s))].map((x) => x.segment);
  const r = g(ref);
  return r.length ? levenshtein(g(hyp), r) / r.length : 0;
}

/** Order-insensitive word overlap, robust to reading-order differences on forms. */
export function wordF1(hyp: string, ref: string): number {
  const bag = (s: string) => {
    const m = new Map<string, number>();
    for (const w of normForCer(s).toLowerCase().split(/[\s,.;:()।|]+/).filter(Boolean)) m.set(w, (m.get(w) ?? 0) + 1);
    return m;
  };
  const h = bag(hyp);
  const r = bag(ref);
  let common = 0;
  for (const [w, n] of h) common += Math.min(n, r.get(w) ?? 0);
  const hn = [...h.values()].reduce((a, b) => a + b, 0);
  const rn = [...r.values()].reduce((a, b) => a + b, 0);
  if (!hn || !rn) return 0;
  const p = common / hn;
  const rec = common / rn;
  return p + rec ? (2 * p * rec) / (p + rec) : 0;
}

/** Share of the reference's numbers (2+ digits) that appear in the candidate. */
export function numberRecall(candidate: string, reference: string): { recall: number; missing: string[]; total: number } {
  const nums = (s: string) => (asciiDigits(s).match(/\d[\d,./-]*\d/g) ?? []).map((n) => n.replace(/[,]/g, ""));
  const ref = [...new Set(nums(reference))];
  const cand = new Set(nums(candidate));
  const candJoined = asciiDigits(candidate).replace(/,/g, "");
  const missing = ref.filter((n) => !cand.has(n) && !candJoined.includes(n));
  return { recall: ref.length ? 1 - missing.length / ref.length : 1, missing, total: ref.length };
}

export function readingScores(transcript: PageText[] | null, gold: Gold): { cer: number; wordF1: number } | null {
  if (!transcript || !gold.transcript || gold.status.transcript !== "verified") return null;
  const hyp = transcript.map((p) => p.text).join("\n");
  const ref = gold.transcript.map((p) => p.text).join("\n");
  return { cer: cer(hyp, ref), wordF1: wordF1(hyp, ref) };
}

// ── judged ──────────────────────────────────────────────────────────────────
export interface JudgeError {
  category: "omission" | "addition" | "mistranslation" | "name" | "number_or_date" | "legal_term" | "untranslated" | "garbled" | "other";
  severity: "critical" | "major" | "minor";
  flagged: boolean;
  candidate: string;
  reference: string;
  explanation: string;
}

export interface JudgeResult {
  errors: JudgeError[];
  critical_facts: { value: string; status: "correct" | "wrong" | "missing" | "flagged"; candidate?: string }[];
  source_defects?: { candidate: string; reference: string; explanation: string }[];
  unnecessary_flags: number;
  usable_for_filing: boolean;
  summary: string;
}

const JUDGE_PROMPT = (src: string, tgt: string, scope: string) => `You are a senior legal translator auditing a machine translation of an Indian legal document from ${src} into ${tgt}, against a trusted reference translation of the same source.

${scope}

Annotate every error in the CANDIDATE, judged on meaning, not wording. A different but correct phrasing is not an error; a different but standard spelling of a transliterated name (Mohd / Mohammad, Ramesh Chandra / Ramesh Chander) is not an error. Text the reference leaves out because it is layout (page numbers, margin letters, running heads) is not an omission.

Categories: omission (source content missing), addition (content not in the source), mistranslation (wrong meaning), name (wrong person, place or institution name), number_or_date (any wrong digit, date, section, case number or amount), legal_term (wrong or misleading legal term, e.g. bail vs. anticipatory bail, acquitted vs. discharged), untranslated (left in the source language), garbled (unreadable or nonsensical output), other.

Severity:
- critical: changes the legal meaning or the facts: a wrong name, number, date, section, party, outcome or obligation; an omitted or invented sentence with legal effect.
- major: a meaning error a reader would notice and that needs fixing before use, but does not change parties, facts or outcome.
- minor: awkward, slightly imprecise, or a small omission with no legal effect.

Spans the system itself marked for human review appear in the candidate as ⟦FLAG: text | note⟧. For each error, set "flagged": true if it falls inside such a span. Count flags that cover text with no error as "unnecessary_flags".

When the SOURCE TRANSCRIPTION is given, use it to tell translation errors from source defects. The source is sometimes itself a translation with mistakes (a misprinted number, a wrong authority, a dropped sentence). If the candidate faithfully renders what the source says, that is NOT an error of the candidate even when it differs from the reference; list it under "source_defects" instead. The transcription is machine-drafted and can contain reading slips of its own; trust it only where it is clearly legible text.

Then check each CRITICAL FACT from the list: "correct" if the candidate has it right, "wrong" if it gives a different value, "missing" if absent, "flagged" if the candidate has it inside a review flag (right or wrong).

Finally decide "usable_for_filing": could a lawyer file this translation after correcting only the flagged spans? It is false if any unflagged critical error exists.

Output only JSON:
{"errors":[{"category":"...","severity":"critical|major|minor","flagged":false,"candidate":"<short quote>","reference":"<short quote>","explanation":"<one sentence>"}],
 "critical_facts":[{"value":"...","status":"correct|wrong|missing|flagged","candidate":"<what the candidate says, if wrong>"}],
 "source_defects":[{"candidate":"<short quote>","reference":"<short quote>","explanation":"<one sentence>"}],
 "unnecessary_flags":0,"usable_for_filing":true,"summary":"<two sentences>"}`;

export async function judge(item: Item, gold: Gold, candidate: string, opts: { model: string; effort?: Effort }): Promise<JudgeResult> {
  const scope =
    gold.status.translation === "official"
      ? "The reference is the court's own version of the whole document; the source is a version of the same judgment in the source language, so passages can be ordered or split differently."
      : "The reference was produced from the same pages as the candidate.";
  const source = gold.transcript?.length
    ? `\n\nSOURCE TRANSCRIPTION (${item.source_language}, machine-drafted):\n"""\n${gold.transcript.map((p) => p.text).join("\n\n")}\n"""`
    : "";
  const facts = gold.critical.map((c) => `- [${c.kind}] ${c.value}`).join("\n") || "(none)";
  const raw = await claudeText({
    model: opts.model,
    effort: opts.effort ?? "high",
    content: [{
      type: "text",
      text: `${JUDGE_PROMPT(item.source_language, item.target_language, scope)}${source}\n\nREFERENCE:\n"""\n${gold.translation}\n"""\n\nCRITICAL FACTS:\n${facts}\n\nCANDIDATE:\n"""\n${candidate}\n"""`,
    }],
  });
  return parseJson<JudgeResult>(raw);
}

/** Weighted error points per 1,000 reference words (MQM weights 10/5/1). Lower is better. */
export function weightedErrorRate(j: JudgeResult, reference: string): number {
  const words = reference.split(/\s+/).filter(Boolean).length || 1;
  const pts = j.errors.reduce((s, e) => s + (e.severity === "critical" ? 10 : e.severity === "major" ? 5 : 1), 0);
  return (pts * 1000) / words;
}
