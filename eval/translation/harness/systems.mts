/**
 * Systems under test. Each takes one item and returns the source-language reading
 * (when the system has one) and the translation as plain text, with every span the
 * system flagged for review wrapped as ⟦FLAG: text | note⟧ so the judge can tell
 * an honestly flagged error from a silent one.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Block, Run, TranslationResult } from "@/lib/translate/model";
import { type Item, itemDir, pageImages, pagePaths, claudeText, mapLimit } from "./common.mts";
import { type PageText } from "./readers.mts";
import { v2 } from "./v2.mts";

export interface SystemOutput {
  transcript: PageText[] | null;
  translation: string;
  flagged: number;
  log: string[];
}

export type System = (item: Item) => Promise<SystemOutput>;

// ── rendering the block model to text ───────────────────────────────────────
function runsText(runs: Run[]): string {
  return runs
    .map((r) => (r.flagged ? `⟦FLAG: ${r.text}${r.note ? ` | ${r.note}` : ""}⟧` : r.text))
    .join("");
}

export function blocksToText(blocks: Block[]): string {
  const out: string[] = [];
  for (const b of blocks) {
    switch (b.type) {
      case "heading":
        out.push(`${"#".repeat(b.level)} ${runsText(b.runs)}`);
        break;
      case "paragraph":
        out.push(b.number ? `${b.number} ${runsText(b.runs)}` : runsText(b.runs));
        break;
      case "kv":
        out.push(b.rows.map((r) => `${r.key}: ${runsText(r.value)}`).join("\n"));
        break;
      case "table":
        if (b.header.length) out.push(b.header.join(" | "));
        out.push(b.rows.map((row) => row.map(runsText).join(" | ")).join("\n"));
        break;
      case "partyLabel":
      case "signature":
        out.push(runsText(b.runs));
        break;
    }
  }
  return out.join("\n\n");
}

// The old Sarvam pipeline ("prod") was removed with its production code on
// 2026-12-22. Its scores stay in results/prod for comparison.

// ── one-pass vision on a current model ─────────────────────────────────────
/**
 * Production's own vision prompt (read + translate + structure in one call), but
 * given page images at full usable resolution instead of a PDF block, on a
 * current model. Measures what the model upgrade alone buys.
 */
export function visionDirect(model: string, effort: "medium" | "high" | "xhigh", extra = ""): System {
  return async (item) => {
    const { translateBatchConfig, assembleTranslationResult } = await import("@/lib/translate/translate");
    const { prompt } = translateBatchConfig(item.target_language);
    const images = (await mapLimit(pagePaths(item), 4, (p) => pageImages(p, 0))).flat();
    const raw = await claudeText({ model, effort, content: [...images, { type: "text", text: extra ? `${prompt}\n\n${extra}` : prompt }] });
    const { parseJson } = await import("./common.mts");
    const parsed = parseJson<{ detected_language?: string; blocks?: unknown }>(raw);
    const result = assembleTranslationResult([parsed], "pdf", item.target_language);
    return { transcript: null, translation: blocksToText(result.blocks), flagged: result.flaggedCount, log: [] };
  };
}

// ── routed: the production translation path as it now ships ───────────────
/**
 * Calls src/lib/translate/run.ts directly on the item's PDF: Haiku 5.5 labels
 * each page, easy pages go to Sonnet 5.5 (high), hard pages to Opus 5.5
 * (medium), with the refusal fallback and JSON repair. Unlike visionDirect,
 * pages reach the model as PDF pages, the way production sends them.
 */
export const routed: System = async (item) => {
  const { runTranslationBatch } = await import("@/lib/translate/run");
  const { assembleTranslationResult } = await import("@/lib/translate/translate");
  const buf = readFileSync(join(itemDir(item.id), item.source));
  const parsed = await runTranslationBatch({
    jobId: `eval-${item.id}`,
    buffer: buf,
    mime: "application/pdf",
    filename: "source.pdf",
    targetLanguage: item.target_language,
    batch: { index: 0, pageStart: 0, pageEnd: item.pages - 1 },
    glossary: [],
  });
  const log = Array.isArray(parsed?.pages)
    ? (parsed.pages as Array<{ page: number; route: string }>).map((p) => `p${p.page}=${p.route}`)
    : ["batch failed"];
  const result = assembleTranslationResult([parsed], "pdf", item.target_language);
  return { transcript: null, translation: blocksToText(result.blocks), flagged: result.flaggedCount, log };
};

const FLAG_STRICT = `Handwritten, faint or photographed text needs one more rule. For every name, number, date, amount, place, police station or section whose characters you cannot read with certainty from the page itself, set "flagged":true and say in "note" what the alternatives are (for example "4 or 9", "Ramesh or Rajesh"). Read each such item from its own handwriting: never fill it in from context, such as the station a letter is addressed to, a nearby date, or what would make sense. If the writing is clear, do not flag it.`;

export const SYSTEMS: Record<string, () => System> = {
  routed: () => routed,
  "opus55-vision": () => visionDirect("claude-opus-5-5", "high"),
  "sonnet55-vision": () => visionDirect("claude-sonnet-5-5", "high"),
  // Cost levers for page routing: a cheaper model for clean pages, lower effort.
  "haiku55-vision": () => visionDirect("claude-haiku-5-5", "high"),
  "sonnet55-vision-med": () => visionDirect("claude-sonnet-5-5", "medium"),
  "opus55-vision-med": () => visionDirect("claude-opus-5-5", "medium"),
  // Opus guesses unclear handwriting instead of flagging it more often than Sonnet;
  // this tests a stricter flagging instruction.
  "opus55-vision-med-flag": () => visionDirect("claude-opus-5-5", "medium", FLAG_STRICT),
  "sonnet55-vision-flag": () => visionDirect("claude-sonnet-5-5", "high", FLAG_STRICT),
  // Full v2 on Opus throughout.
  "v2-opus": () => v2({
    readModel: "claude-opus-5-5", translateModel: "claude-opus-5-5", verifyModel: "claude-opus-5-5",
    tiles: 2, effort: "high", agreeCer: 0.02, useSarvam: true,
  }),
  // Opus where perception matters (reading), Sonnet 5.5 for translating and checking.
  "v2-mixed": () => v2({
    readModel: "claude-opus-5-5", translateModel: "claude-sonnet-5-5", verifyModel: "claude-sonnet-5-5",
    tiles: 2, effort: "high", agreeCer: 0.02, useSarvam: true,
  }),
  // v2 without the second reader: does the Sarvam cross-check earn its cost?
  "v2-opus-single": () => v2({
    readModel: "claude-opus-5-5", translateModel: "claude-opus-5-5", verifyModel: "claude-opus-5-5",
    tiles: 2, effort: "high", agreeCer: 1, useSarvam: false,
  }),
};
