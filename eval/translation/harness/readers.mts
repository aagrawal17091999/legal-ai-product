/**
 * Readers: turn an item's pages into source-language text. Used both to draft
 * gold transcripts and as the first stage of candidate pipelines, so the reading
 * step can be scored on its own (character error rate) before translation hides
 * where an error came from.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Item, type Effort, claudeText, pageImages, pagePaths, itemDir, addCost, mapLimit,
} from "./common.mts";

export interface PageText {
  page: number;
  text: string;
}

export interface ReadResult {
  reader: string;
  pages: PageText[];
  ms: number;
}

/** Marker for text the reader could not make out. Kept in transcripts on purpose. */
export const UNCLEAR = "⟦?⟧";

const READ_PROMPT = (language: string) => `Transcribe this page of an Indian legal or official document exactly as written.

The main language is expected to be ${language}, but write every word in the script it actually appears in: Devanagari stays Devanagari, English stays English, and a bilingual form keeps both. Do not translate, correct spelling, expand abbreviations or modernise anything.

The first image is the whole page. Any further images are overlapping horizontal strips of the same page at higher resolution, top to bottom; use them to read small or cramped writing, and do not transcribe the overlap twice.

Include printed text, handwritten entries, stamps and seals that contain words, and margin notes, in natural reading order. Keep one line of output per line or form field on the page. Put handwritten insertions where they belong in the text. Label things that are not body text in square brackets in English: [stamp: ...], [signature], [margin: ...], [seal: ...]. Skip page furniture such as barcodes.

If a word or number cannot be read with confidence, write your best reading inside ⟦? ⟧, like ⟦?रामदास⟧, and write ⟦?⟧ alone when nothing can be read. Never guess silently: a marked uncertain reading is useful, a confident wrong one is harmful in a legal document.

Output only the transcription, with no commentary.`;

/** Claude vision reader. `tiles` > 1 adds high-resolution strips per page. */
export async function claudeRead(item: Item, opts: { model: string; effort?: Effort; tiles?: number }): Promise<ReadResult> {
  const t0 = Date.now();
  const paths = pagePaths(item);
  const pages = await mapLimit(paths, 4, async (path, i) => {
    const images = await pageImages(path, opts.tiles ?? 0);
    const text = await claudeText({
      model: opts.model,
      effort: opts.effort ?? "high",
      content: [...images, { type: "text", text: READ_PROMPT(item.source_language) }],
      maxTokens: 32000,
    });
    return { page: i + 1, text: text.trim() };
  });
  return { reader: `claude:${opts.model}:${opts.effort ?? "high"}:t${opts.tiles ?? 0}`, pages, ms: Date.now() - t0 };
}

/**
 * Sarvam Doc AI, called exactly as production calls it (src/lib/sarvam/client.ts):
 * the whole source file as one job of at most 10 pages, no language hint.
 */
export async function sarvamRead(item: Item): Promise<ReadResult> {
  const { submitDigitise, getJobStatus, getDigitiseText, isTerminal } = await import("@/lib/sarvam/client");
  const t0 = Date.now();
  const buf = readFileSync(join(itemDir(item.id), item.source));
  const jobId = await submitDigitise(buf, "application/pdf", "source.pdf");
  let status = await getJobStatus(jobId);
  const deadline = Date.now() + 15 * 60 * 1000;
  while (!isTerminal(status.status)) {
    if (Date.now() > deadline) throw new Error(`Sarvam job ${jobId} still ${status.status} after 15 min`);
    await new Promise((r) => setTimeout(r, 5000));
    status = await getJobStatus(jobId);
  }
  if (status.status === "failed" || status.status === "rejected") {
    throw new Error(`Sarvam job ${jobId} ${status.status}`);
  }
  const { text, pages } = await getDigitiseText(jobId);
  addCost({ provider: "sarvam", model: "doc-ai", pages, usd: (pages * 0.5) / 86 });
  return { reader: "sarvam:doc-ai", pages: splitPages(text, item.pages), ms: Date.now() - t0 };
}

/** Split production's "--- page N ---" marked text back into pages. */
export function splitPages(text: string, pageCount: number): PageText[] {
  const out: PageText[] = Array.from({ length: pageCount }, (_, i) => ({ page: i + 1, text: "" }));
  const parts = text.split(/^--- page (\d+) ---$/m);
  for (let i = 1; i < parts.length; i += 2) {
    const n = Number(parts[i]);
    if (n >= 1 && n <= pageCount) out[n - 1].text = parts[i + 1].trim();
  }
  return out;
}

export function joinPages(pages: PageText[]): string {
  return pages.map((p) => `--- page ${p.page} ---\n${p.text}`).join("\n\n");
}
