/**
 * Translate one queued batch: route each page, translate each run of pages on
 * its model, and merge the results back into one batch result.
 *
 * Every translation is a single vision pass: the model reads the page, translates
 * and structures it in one call. Sarvam used to read and translate first and was
 * removed. On the eval it was the main source of errors: its reading had 23% character error on real
 * handwritten pages against 7.5% for Opus 5.5 reading the page itself, and its
 * language detection often answered English or nothing for Hindi pages, which
 * then went untranslated. Only 14 of 39 documents came out usable from the old
 * Sarvam pipeline; single-pass vision on a current model got 35-36 of 38.
 *
 * A DOCX has no pages to look at, so it skips routing and goes to the easy
 * model as text.
 */

import {
  runBatch,
  sourceKind,
  imageMediaType,
  type BatchPlanItem,
  type ParsedBatch,
} from "../vision/structured";
import {
  translateBatchConfig,
  batchLooksUntranslated,
  collectGlossary,
  type GlossaryEntry,
} from "./translate";
import {
  routeBatchPages,
  groupRuns,
  fallbackFor,
  ROUTE_MODELS,
  type PageRoute,
  type RouteRun,
} from "./router";
import { getDoneBatchNames } from "../jobs/batches";
import { logError } from "../error-logger";

export interface TranslateBatchInput {
  jobId: string;
  buffer: Buffer;
  mime: string;
  filename: string;
  targetLanguage: string;
  batch: BatchPlanItem;
  /** Spellings from earlier batches. Omit to read them from the job's finished
   *  batches; the eval passes its own so it needs no database. */
  glossary?: GlossaryEntry[];
}

async function translateRun(
  input: TranslateBatchInput,
  run: RouteRun,
  prompt: string
): Promise<ParsedBatch> {
  const { buffer, mime, filename, targetLanguage, batch } = input;
  const plan: BatchPlanItem = { index: batch.index, pageStart: run.pageStart, pageEnd: run.pageEnd };
  const call = (route: PageRoute) =>
    runBatch(buffer, mime, filename, plan, prompt, "translate", ROUTE_MODELS[route].model, null, null, {
      effort: ROUTE_MODELS[route].effort,
      fallback: fallbackFor(route),
      preferPageImages: true,
    });

  let r = await call(run.route);
  // A clean page that comes back still in the source language gets one more
  // try on the strong model before it is shipped that way.
  if (run.route === "easy" && batchLooksUntranslated(r, targetLanguage)) {
    logError({
      category: "extraction",
      message: `Translation batch ${batch.index} came back untranslated on ${ROUTE_MODELS.easy.model}; retrying on ${ROUTE_MODELS.hard.model}`,
      severity: "warning",
      metadata: { feature: "translate_escalate", jobId: input.jobId },
    });
    r = (await call("hard")) ?? r;
  }
  return r;
}

/**
 * Run one translation batch end to end. Returns null if any run failed, so the
 * queue retries the batch (a batch with a silently missing page range would be
 * worse than a retry).
 */
export async function runTranslationBatch(input: TranslateBatchInput): Promise<ParsedBatch> {
  const { buffer, mime, filename, targetLanguage, batch } = input;
  const kind = sourceKind(mime, filename);

  const glossary: GlossaryEntry[] =
    input.glossary ?? collectGlossary(await getDoneBatchNames(input.jobId));

  if (kind === "text") {
    // Same prompt a DOCX always got: the "text" framing is about OCR errors,
    // which a Word file doesn't have.
    const { prompt } = translateBatchConfig(targetLanguage, glossary);
    return translateRun(input, { route: "easy", pageStart: batch.pageStart, pageEnd: batch.pageEnd }, prompt);
  }

  const pages = await routeBatchPages(buffer, kind, imageMediaType(mime, filename), batch);
  const runs = groupRuns(pages);
  const { prompt } = translateBatchConfig(targetLanguage, glossary);

  // Runs are independent calls; run them side by side so a mixed batch takes as
  // long as its slowest run, not the sum.
  const results = await Promise.all(runs.map((run) => translateRun(input, run, prompt)));
  if (results.some((r) => !r)) return null;

  const merged: NonNullable<ParsedBatch> = { blocks: [], names: [] };
  for (const r of results) {
    if (!r) continue;
    if (!merged.detected_language && typeof r.detected_language === "string" && r.detected_language.trim()) {
      merged.detected_language = r.detected_language;
    }
    if (Array.isArray(r.blocks)) (merged.blocks as unknown[]).push(...r.blocks);
    if (Array.isArray(r.names)) (merged.names as unknown[]).push(...r.names);
  }
  // Kept on the batch row so routing decisions can be audited against cost and
  // complaints later. Page numbers are 1-based here to match what users see.
  merged.pages = pages.map((p) => ({
    page: p.page == null ? null : p.page + 1,
    route: p.route,
    model: ROUTE_MODELS[p.route].model,
    label: p.label,
  }));
  return merged;
}
