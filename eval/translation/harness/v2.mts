/**
 * Candidate pipeline "v2": read twice, reconcile against the page, build a
 * document glossary, translate with the page in view, then check facts.
 *
 *   1. read       Sarvam Doc AI and Claude (page + high-res strips) read each page
 *                 independently, in the source language.
 *   2. reconcile  where the two readings differ, Claude looks at the page again and
 *                 decides; what the page cannot settle stays marked ⟦? ⟧. Pages
 *                 where the readers already agree skip this call.
 *   3. glossary   one pass over the whole document fixes a single English (or
 *                 target-language) form for every name, place, police station and
 *                 recurring legal term, so 10-page batches can't drift apart.
 *   4. translate  the reconciled text + page images + glossary -> production's
 *                 typed block model. Uncertain readings become flagged runs.
 *   5. verify     an independent call compares source and translation for numbers,
 *                 dates, sections, names and omissions, and flags what is wrong.
 *                 It never rewrites wording; it can only add flags.
 *
 * This lives in the eval harness until the numbers justify porting it into
 * src/lib/translate.
 */

import type { Block, Run } from "@/lib/translate/model";
import {
  type Item, type Effort, claudeText, pageImages, pagePaths, parseJson, mapLimit,
} from "./common.mts";
import { claudeRead, sarvamRead, joinPages, type PageText } from "./readers.mts";
import { cer } from "./judge.mts";
import { blocksToText, type System } from "./systems.mts";
import { BASE_GLOSSARY } from "./glossary.mts";

export interface V2Options {
  readModel: string;
  translateModel: string;
  verifyModel: string;
  tiles: number;
  effort: Effort;
  /** Skip reconciling a page when the two readings are this close (CER). */
  agreeCer: number;
  useSarvam: boolean;
}

const strip = (s: string) => s.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/[ \t]+/g, " ").trim();

const RECONCILE_PROMPT = (lang: string) => `Two independent readers transcribed this page of an Indian legal document. Produce the single correct transcription.

The first image is the whole page; any further images are higher-resolution horizontal strips of it, top to bottom.

READER A and READER B are below. Where they agree, keep the text unless the page clearly shows otherwise. Where they differ, look at the page and write what is actually there. Reader B may present tables as HTML: transcribe the content, not the markup.

Rules:
- Write every word in the script it appears in (expected main language: ${lang}). Do not translate, correct spelling or expand abbreviations.
- For names, numbers, dates and section numbers, if the page does not settle a disagreement, write both readings as ⟦?first|second⟧. If neither can be read, write ⟦?⟧. Never pick one silently.
- Keep the readers' labels for non-body text: [stamp: ...], [signature], [margin: ...], [seal: ...].
- One line of output per line or form field on the page, in reading order.

Output only the transcription.`;

const GLOSSARY_PROMPT = (src: string, tgt: string, base: string) => `Below is the full transcription of an Indian legal document in ${src}. It will be translated into ${tgt} in parts, and every part must use the same rendering for each name and term.

List:
- every person, place, village, police station, court, office and organisation named, with ONE ${tgt} rendering each. Transliterate names (do not translate their meaning). If the same person is written several ways in the source (OCR or spelling variants), give one entry and list the variants.
- every legal or administrative term that recurs or that has a standard ${tgt} equivalent in Indian courts (e.g. police diary terms, charge and section abbreviations). Prefer the standard terms below when they apply:
${base}

Readings marked ⟦? ⟧ are uncertain: include them with "uncertain": true and do not resolve them.

Output only JSON: {"names":[{"source":"...","variants":["..."],"target":"...","uncertain":false}],"terms":[{"source":"...","target":"..."}]}`;

const TRANSLATE_PROMPT = (src: string, tgt: string) => `You are a meticulous legal translator for Indian courts. Translate the document below from ${src} into ${tgt} and reproduce its structure as typed blocks.

You have three inputs: the page images, a transcription of them (already checked against the page by two readers), and a glossary fixing the ${tgt} form of names and terms for this document. Translate the transcription; use the images only for layout and to understand context. Use the glossary renderings exactly.

Uncertain readings in the transcription look like ⟦?text⟧ or ⟦?a|b⟧ or ⟦?⟧. Translate your best reading of each, put it in its own run with "flagged": true, and say in "note" what was uncertain (quote both readings when there are two). Never resolve an uncertain name or number from context.

Rules:
- Translate everything: printed form labels, handwritten entries, stamps, margin notes. Text already in ${tgt} stays as it is. Do not summarise, add commentary, or omit anything.
- Reproduce numbers, dates, FIR/case/crime numbers, section numbers, amounts, phone and ID numbers exactly, in international digits.
- Keep the original paragraph numbering in "number"; never renumber.
- Use the standard Indian legal term in ${tgt} (e.g. "recovery memo", "case diary", "accused", "complainant"), not a literal rendering.
- If a span is garbled or makes no sense even in the source, translate as best you can, flag it, and explain.
- Emit content once in reading order; do not repeat running headers.

Output ONLY a JSON object: {"blocks":[<block>, ...]}
Each <block> is one of:
- {"type":"heading","level":1|2|3,"runs":[<run>]}
- {"type":"paragraph","number":"<original number>"|null,"runs":[<run>]}
- {"type":"kv","rows":[{"key":"<label>","value":[<run>]}]}       // label:value parts, cause titles, form fields
- {"type":"table","header":["<col>",...],"rows":[[[<run>],...],...]}
- {"type":"partyLabel","runs":[<run>]}
- {"type":"signature","runs":[<run>]}
Each <run> is {"text":"<translated text>","italic":<bool>,"bold":<bool>,"flagged":<bool>,"note":<string|null>}. Set italic on case names in citations.`;

const VERIFY_PROMPT = (src: string, tgt: string) => `You are checking a translation of an Indian legal document from ${src} into ${tgt} before a lawyer relies on it. Compare SOURCE and TRANSLATION line by line.

Report only real problems:
- a number, date, case/FIR/section number, amount, age or ID that differs from the source
- a name of a person, place, police station or court that refers to someone or somewhere else (a different but valid transliteration is NOT a problem)
- a sentence, clause, entry or table row of the source that is missing from the translation, or content the translation added
- a meaning change with legal effect (wrong party, negation flipped, wrong outcome, wrong legal term)
- text left untranslated

Ignore style. Ignore anything already marked ⟦FLAG ...⟧ in the translation unless it is ALSO wrong in a way the flag's note does not mention.

For each problem give an exact short quote from the TRANSLATION (copy it character for character so it can be found; for an omission, quote the translated text just before the gap).

Output only JSON: {"issues":[{"quote":"...","problem":"...","severity":"critical|major"}]}`;

async function readPages(item: Item, o: V2Options, log: string[]): Promise<PageText[]> {
  const [mine, sarvam] = await Promise.all([
    claudeRead(item, { model: o.readModel, effort: o.effort, tiles: o.tiles }),
    o.useSarvam
      ? sarvamRead(item).catch((e) => {
          log.push(`sarvam read failed: ${(e as Error).message}`);
          return null;
        })
      : Promise.resolve(null),
  ]);
  if (!sarvam) return mine.pages;
  return mapLimit(mine.pages, 4, async (p) => {
    const b = strip(sarvam.pages.find((x) => x.page === p.page)?.text ?? "");
    if (!b) return p;
    const d = cer(b, p.text);
    if (d <= o.agreeCer) {
      log.push(`p${p.page}: readers agree (cer ${(100 * d).toFixed(1)}%)`);
      return p;
    }
    log.push(`p${p.page}: reconcile (cer ${(100 * d).toFixed(1)}%)`);
    const images = await pageImages(pagePaths(item)[p.page - 1], o.tiles);
    const text = await claudeText({
      model: o.readModel,
      effort: o.effort,
      content: [...images, { type: "text", text: `${RECONCILE_PROMPT(item.source_language)}\n\nREADER A:\n"""\n${p.text}\n"""\n\nREADER B:\n"""\n${b}\n"""` }],
      maxTokens: 32000,
    });
    return { page: p.page, text: text.trim() };
  });
}

interface Glossary {
  names: { source: string; variants?: string[]; target: string; uncertain?: boolean }[];
  terms: { source: string; target: string }[];
}

function glossaryText(g: Glossary): string {
  const names = g.names.map((n) => `- ${[n.source, ...(n.variants ?? [])].join(" / ")} → ${n.target}${n.uncertain ? " (uncertain reading)" : ""}`);
  const terms = g.terms.map((t) => `- ${t.source} → ${t.target}`);
  return `NAMES:\n${names.join("\n") || "(none)"}\n\nTERMS:\n${terms.join("\n") || "(none)"}`;
}

function markIssues(blocks: Block[], issues: { quote: string; problem: string; severity: string }[], log: string[]): number {
  let marked = 0;
  const visit = (runs: Run[]) => {
    for (const issue of issues) {
      const q = issue.quote.trim();
      if (!q) continue;
      const r = runs.find((x) => x.text.includes(q) || (q.length > 12 && x.text.includes(q.slice(0, 12))));
      if (r && !(r as Run & { _v?: boolean })._v) {
        r.flagged = true;
        r.note = `Check: ${issue.problem}${r.note ? ` (${r.note})` : ""}`;
        (r as Run & { _v?: boolean })._v = true;
        marked++;
      }
    }
  };
  for (const b of blocks) {
    if (b.type === "kv") b.rows.forEach((row) => visit(row.value));
    else if (b.type === "table") b.rows.forEach((row) => row.forEach(visit));
    else visit(b.runs);
  }
  if (marked < issues.length) log.push(`verifier: ${issues.length - marked} issue(s) not located in text`);
  return marked;
}

export function v2(o: V2Options): System {
  return async (item) => {
    const { assembleTranslationResult } = await import("@/lib/translate/translate");
    const log: string[] = [];
    const src = item.source_language;
    const tgt = item.target_language;

    // 1-2. read and reconcile
    const pages = await readPages(item, o, log);
    const transcript = joinPages(pages);

    // 3. glossary
    const base = BASE_GLOSSARY[tgt] ?? "";
    let glossary: Glossary = { names: [], terms: [] };
    try {
      glossary = parseJson<Glossary>(await claudeText({
        model: o.translateModel, effort: "medium",
        content: [{ type: "text", text: `${GLOSSARY_PROMPT(src, tgt, base)}\n\nTRANSCRIPTION:\n"""\n${transcript}\n"""` }],
      }));
    } catch (e) {
      log.push(`glossary failed: ${(e as Error).message}`);
    }

    // 4. translate + structure (one call: every item here is at most 10 pages)
    const images = (await mapLimit(pagePaths(item), 4, (p) => pageImages(p, 0))).flat();
    const raw = await claudeText({
      model: o.translateModel, effort: o.effort,
      content: [
        ...images,
        { type: "text", text: `${TRANSLATE_PROMPT(src, tgt)}\n\nGLOSSARY:\n${glossaryText(glossary)}\n\nTRANSCRIPTION:\n"""\n${transcript}\n"""` },
      ],
    });
    const parsed = parseJson<{ blocks?: unknown }>(raw);
    const result = assembleTranslationResult([parsed], "pdf", tgt);

    // 5. verify: flags only, never rewrites
    try {
      const out = parseJson<{ issues: { quote: string; problem: string; severity: string }[] }>(await claudeText({
        model: o.verifyModel, effort: "high",
        content: [{ type: "text", text: `${VERIFY_PROMPT(src, tgt)}\n\nSOURCE:\n"""\n${transcript}\n"""\n\nTRANSLATION:\n"""\n${blocksToText(result.blocks)}\n"""` }],
      }));
      const n = markIssues(result.blocks, out.issues ?? [], log);
      log.push(`verifier: ${out.issues?.length ?? 0} issue(s), ${n} flagged`);
    } catch (e) {
      log.push(`verify failed: ${(e as Error).message}`);
    }

    const flagged = result.blocks.reduce((n, b) => {
      const runs = b.type === "kv" ? b.rows.flatMap((r) => r.value) : b.type === "table" ? b.rows.flat(2) : b.runs;
      return n + runs.filter((r) => r.flagged).length;
    }, 0);
    return { transcript: pages, translation: blocksToText(result.blocks), flagged, log };
  };
}
