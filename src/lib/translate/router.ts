/**
 * Per-page model routing for translation.
 *
 * Every page is looked at by a cheap model first and labelled for how hard it is
 * to read. Easy pages (typed, digital, clean scans) go to Sonnet; hard pages
 * (handwriting, phone photos, faint or degraded scans) go to Opus.
 *
 * Measured on the translation eval (eval/translation, December 2026; 57 items,
 * 116 pages, judged by Opus 5.5):
 *   - easy pages: Sonnet 5.5 was usable on 16 of 18 at ₹2.20/page, Opus on 17
 *     of 18 at ₹4.98. Opus isn't worth twice the price on a clean page.
 *   - hard pages: Opus 5.5 at medium effort was usable on 28.5 of 39 against
 *     Sonnet's 24.5, at ₹6.11/page. Medium matched Opus at high effort here for
 *     17% less. On 19 real handwritten complaints Opus got 92% of the key facts
 *     right against Sonnet's 88-89%, and won the blind comparison 30 to 8.
 *   - routed, the whole set came out at Opus quality (44.5 of 57 usable) for
 *     ₹3.58/page, against ₹5.81 for Opus on everything.
 * The router itself costs about ₹0.01 a page.
 *
 * When a page can't be labelled (the call fails or returns nonsense) it is
 * treated as hard: a wrong "easy" costs quality on exactly the pages where
 * quality is hardest to get, a wrong "hard" only costs a few rupees.
 */

import { PDFDocument } from "pdf-lib";
import { getAnthropicClient } from "../claude";
import type { BatchPlanItem, Effort } from "../vision/structured";
import { logError } from "../error-logger";

export type PageRoute = "easy" | "hard";

export interface PageLabel {
  handwriting: "none" | "annotations" | "partial" | "mostly";
  image: "digital" | "clean_scan" | "photo" | "degraded";
  legibility: "good" | "fair" | "poor";
}

export interface RouteModel {
  model: string;
  effort: Effort;
}

export const ROUTER_MODEL = process.env.TRANSLATE_ROUTER_MODEL?.trim() || "claude-haiku-5-5";

/** Model per route. Env-overridable so a price or quality shift needs no deploy. */
export const ROUTE_MODELS: Record<PageRoute, RouteModel> = {
  easy: {
    model: process.env.TRANSLATE_EASY_MODEL?.trim() || "claude-sonnet-5-5",
    effort: (process.env.TRANSLATE_EASY_EFFORT?.trim() as Effort) || "high",
  },
  hard: {
    model: process.env.TRANSLATE_HARD_MODEL?.trim() || "claude-opus-5-5",
    effort: (process.env.TRANSLATE_HARD_EFFORT?.trim() as Effort) || "medium",
  },
};

/** The other route's model, used when the first one declines a batch. */
export function fallbackFor(route: PageRoute): RouteModel {
  return ROUTE_MODELS[route === "hard" ? "easy" : "hard"];
}

const ROUTER_PROMPT = `You are routing a document page to a translation model. Look at this page and answer with ONLY JSON:
{"handwriting": "none" | "annotations" | "partial" | "mostly",
 "image": "digital" | "clean_scan" | "photo" | "degraded",
 "legibility": "good" | "fair" | "poor"}
handwriting: "annotations" = only signatures, stamps, ticks or short margin notes; "partial" = some body text or form entries are handwritten; "mostly" = the body is handwritten.
image: "digital" = rendered from a digital file, perfectly clean; "clean_scan" = flat scan, straight, even light; "photo" = phone photo (perspective, shadows, background, curvature); "degraded" = faint, blurred, stained, very low resolution or skewed.`;

const HANDWRITING = new Set(["none", "annotations", "partial", "mostly"]);
const IMAGE = new Set(["digital", "clean_scan", "photo", "degraded"]);
const LEGIBILITY = new Set(["good", "fair", "poor"]);

/** Parse the router's reply; null unless every field is one of the known values. */
export function parseLabel(raw: string): PageLabel | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const j = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
    if (
      HANDWRITING.has(j.handwriting as string) &&
      IMAGE.has(j.image as string) &&
      LEGIBILITY.has(j.legibility as string)
    ) {
      return j as unknown as PageLabel;
    }
  } catch {
    /* fall through */
  }
  return null;
}

/**
 * Hard = any handwritten body text or form entries, a phone photo or degraded
 * scan, or anything short of good legibility. Signatures and stamps alone don't
 * count: nearly every court document has them.
 */
export function routeFor(label: PageLabel | null): PageRoute {
  if (!label) return "hard";
  if (label.handwriting === "partial" || label.handwriting === "mostly") return "hard";
  if (label.image === "photo" || label.image === "degraded") return "hard";
  if (label.legibility !== "good") return "hard";
  return "easy";
}

async function labelPage(block: Record<string, unknown>): Promise<PageLabel | null> {
  try {
    // .create goes through the metering proxy in ../claude.ts, so the router's
    // tokens land on the same usage event as the translation itself.
    const resp = await getAnthropicClient().messages.create({
      model: ROUTER_MODEL,
      max_tokens: 1000,
      messages: [
        {
          role: "user",
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          content: [block as any, { type: "text", text: ROUTER_PROMPT }],
        },
      ],
      output_config: { effort: "low" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    const text = resp.content
      .filter((b) => b.type === "text")
      .map((b) => (b as { text: string }).text)
      .join("");
    return parseLabel(text);
  } catch (err) {
    logError({
      category: "extraction",
      message: `Translation page router failed: ${err instanceof Error ? err.message : String(err)}`,
      error: err,
      severity: "warning",
      metadata: { feature: "translate_route", model: ROUTER_MODEL },
    });
    return null;
  }
}

/** Run `fn` over `xs` with at most `limit` in flight, keeping order. */
async function mapLimit<T, R>(xs: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, xs.length) }, async () => {
      while (next < xs.length) {
        const i = next++;
        out[i] = await fn(xs[i]);
      }
    })
  );
  return out;
}

/** Router calls in flight per batch. Ten pages, five at a time. */
const ROUTER_CONCURRENCY = 5;

export interface RoutedPage {
  /** 0-based page index in the source; null for a single image. */
  page: number | null;
  label: PageLabel | null;
  route: PageRoute;
}

/**
 * Label every page of one batch. A PDF is split into single-page PDFs (Claude
 * renders them itself, so no image library is needed on the box); an image is
 * labelled as it is. A PDF that pdf-lib can't split is sent whole to the hard
 * route without a router call.
 */
export async function routeBatchPages(
  buffer: Buffer,
  kind: "pdf" | "image",
  imageMediaType: string,
  batch: BatchPlanItem
): Promise<RoutedPage[]> {
  if (kind === "image") {
    const label = await labelPage({
      type: "image",
      source: { type: "base64", media_type: imageMediaType, data: buffer.toString("base64") },
    });
    return [{ page: null, label, route: routeFor(label) }];
  }
  if (batch.pageStart == null || batch.pageEnd == null) {
    return [{ page: null, label: null, route: "hard" }];
  }

  const src = await PDFDocument.load(buffer, { ignoreEncryption: true });
  const pages: number[] = [];
  for (let p = batch.pageStart; p <= batch.pageEnd; p++) pages.push(p);
  return mapLimit(pages, ROUTER_CONCURRENCY, async (p) => {
    const one = await PDFDocument.create();
    const [copied] = await one.copyPages(src, [p]);
    one.addPage(copied);
    const data = Buffer.from(await one.save()).toString("base64");
    const label = await labelPage({
      type: "document",
      source: { type: "base64", media_type: "application/pdf", data },
    });
    return { page: p, label, route: routeFor(label) };
  });
}

export interface RouteRun {
  route: PageRoute;
  pageStart: number | null;
  pageEnd: number | null;
}

/**
 * Collapse consecutive pages on the same route into one call each, so a
 * ten-page typed order is still one Sonnet call and only the handwritten pages
 * in a mixed bundle go to Opus.
 */
export function groupRuns(pages: RoutedPage[]): RouteRun[] {
  const runs: RouteRun[] = [];
  for (const p of pages) {
    const last = runs[runs.length - 1];
    if (last && last.route === p.route && p.page != null && last.pageEnd != null && last.pageEnd === p.page - 1) {
      last.pageEnd = p.page;
    } else {
      runs.push({ route: p.route, pageStart: p.page, pageEnd: p.page });
    }
  }
  return runs;
}
