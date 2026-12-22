/**
 * Draft gold references for a person to correct in the review page.
 *
 * What gets drafted depends on what already exists upstream:
 *   transcript   ICDAR items ship one (taken as verified). Otherwise Claude Opus 5.5
 *                reads each page with high-resolution strips; Sarvam's reading is
 *                saved next to it so the reviewer can see where two readers differ.
 *   translation  Supreme Court pairs have the court's own English (official).
 *                Otherwise Opus 5.5 translates the draft transcript, looking at the
 *                page, and a person corrects it.
 *   critical     names, numbers, dates, sections and case numbers that must survive
 *                translation exactly, extracted from the reference and checked by
 *                the reviewer.
 *
 * Drafting with Opus biases the reference toward Opus's own phrasing. The review
 * page shows the Sarvam reading beside it to counter that for transcripts, and
 * translations are judged on meaning and facts, not wording, so phrasing bias
 * matters less there. Both are noted in the README.
 */

import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  type Item, type Gold, loadSet, loadGold, goldPath, writeJson, readJson, itemDir, pagePaths,
  pageImages, claudeText, parseJson, mapLimit, withCost, totalUsd, HERE,
} from "./common.mts";
import { claudeRead, sarvamRead, joinPages, type PageText } from "./readers.mts";

const DRAFT_MODEL = "claude-opus-5-5";
const ALT_DIR = join(HERE, "data/alt");

function emptyGold(id: string): Gold {
  return {
    id, transcript: null, translation: null, critical: [],
    status: { transcript: "none", translation: "none" }, drafted_with: [],
  };
}

const TRANSLATE_PROMPT = (src: string, tgt: string) => `You are preparing a reference translation of an Indian legal or official document for a test set. A human expert will check it, so be literal and complete rather than elegant.

The images are the document's pages. The text below is a transcription of them, in which ⟦? ⟧ marks uncertain readings. Use the images to settle anything the transcription got wrong.

Translate the whole document from ${src} into ${tgt}:
- Translate every line, including printed form labels, stamps, margin notes and handwritten entries. Keep the document's order and its line and paragraph breaks. Keep original numbering.
- Use the standard legal terms an Indian court would use in ${tgt}.
- Reproduce numbers, dates, case numbers, section numbers and amounts exactly as written. Transliterate personal and place names; do not translate their meaning.
- Where the source is unreadable or uncertain, write [unclear] or put your best reading in [? ...]. Never fill a gap with a guess.
- Text already in ${tgt} stays as it is.

Output only the translation.`;

const CRITICAL_PROMPT = `From this reference translation of an Indian legal document, list every fact a translation must preserve exactly. A wrong value here changes who or what the document is about.

Include: names of people, places, police stations, courts, companies; every number (case, FIR, crime, section and article numbers, ages, amounts, phone, vehicle, account and ID numbers); every date and time; every statute named with its section; the outcome or order (e.g. "appeal dismissed", "bail granted").

Copy each value exactly as it appears in the reference. Do not list the same value twice.

Output only JSON: {"critical":[{"kind":"name|number|date|section|case_no|amount|outcome|other","value":"..."}]}`;

async function draftItem(item: Item, items: Map<string, Item>, force: boolean): Promise<void> {
  const gold = loadGold(item.id) ?? emptyGold(item.id);
  const used = new Set(gold.drafted_with ?? []);

  // ── transcript ──
  if (item.reference_transcript) {
    if (!gold.transcript || force) {
      const text = readFileSync(join(itemDir(item.id), item.reference_transcript), "utf-8").trim();
      gold.transcript = [{ page: 1, text }];
      gold.status.transcript = "verified";
      used.add("upstream-transcript");
    }
  } else if (item.source_language !== "English" || item.category !== "typed-digital") {
    if (!gold.transcript || (force && gold.status.transcript !== "verified")) {
      const read = await claudeRead(item, { model: DRAFT_MODEL, effort: "high", tiles: 2 });
      gold.transcript = read.pages;
      gold.status.transcript = "draft";
      used.add(read.reader);
    }
    const altPath = join(ALT_DIR, `${item.id}.sarvam.json`);
    if (!existsSync(altPath)) {
      try {
        const s = await sarvamRead(item);
        writeJson(altPath, s);
      } catch (e) {
        console.warn(`  sarvam alt read failed for ${item.id}: ${(e as Error).message}`);
      }
    }
  }

  // ── translation ──
  if (item.reference_kind === "official" && item.reference_translation) {
    if (!gold.translation || force) {
      gold.translation = readFileSync(join(itemDir(item.id), item.reference_translation), "utf-8");
      gold.status.translation = "official";
    }
  } else if (item.reference_kind === "transcript-of" && item.reference_item) {
    const ref = loadGold(item.reference_item);
    if (ref?.transcript) {
      gold.translation = ref.transcript.map((p) => p.text).join("\n\n");
      gold.status.translation = ref.status.transcript === "verified" ? "verified" : "draft";
      used.add(`transcript-of:${item.reference_item}`);
    }
  } else if (!gold.translation || (force && gold.status.translation !== "verified")) {
    if (gold.transcript) {
      const images = (await mapLimit(pagePaths(item), 4, (p) => pageImages(p, 0))).flat();
      gold.translation = (await claudeText({
        model: DRAFT_MODEL, effort: "high",
        content: [
          ...images,
          { type: "text", text: `${TRANSLATE_PROMPT(item.source_language, item.target_language)}\n\nTRANSCRIPTION:\n"""\n${joinPages(gold.transcript as PageText[])}\n"""` },
        ],
      })).trim();
      gold.status.translation = "draft";
      used.add(`${DRAFT_MODEL}:translate`);
    }
  }

  // ── critical facts ──
  if (gold.translation && (gold.critical.length === 0 || force)) {
    const raw = await claudeText({
      model: DRAFT_MODEL, effort: "medium",
      content: [{ type: "text", text: `${CRITICAL_PROMPT}\n\nREFERENCE:\n"""\n${gold.translation}\n"""` }],
    });
    gold.critical = parseJson<{ critical: Gold["critical"] }>(raw).critical ?? [];
  }

  gold.drafted_with = [...used];
  gold.updated_at = new Date().toISOString();
  writeJson(goldPath(item.id), gold);
}

export async function draft(opts: { id?: string; force?: boolean; concurrency?: number }): Promise<void> {
  const set = loadSet();
  const byId = new Map(set.map((i) => [i.id, i]));
  // Items whose reference is another item's transcript go last.
  const todo = set
    .filter((i) => !opts.id || i.id === opts.id)
    .sort((a, b) => Number(a.reference_kind === "transcript-of") - Number(b.reference_kind === "transcript-of"));
  let spent = 0;
  await mapLimit(todo, opts.concurrency ?? 3, async (item) => {
    const t0 = Date.now();
    try {
      const { cost } = await withCost(() => draftItem(item, byId, Boolean(opts.force)));
      spent += totalUsd(cost);
      console.log(`drafted ${item.id}  $${totalUsd(cost).toFixed(3)}  ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    } catch (e) {
      console.error(`FAILED ${item.id}: ${(e as Error).message}`);
    }
  });
  console.log(`draft total ~$${spent.toFixed(2)}`);

}
