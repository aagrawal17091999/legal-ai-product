/**
 * Shared structured pass for the translation (Feature 2) and OCR features.
 *
 * Both turn a source document into a typed block model (see
 * src/lib/translate/model.ts) — headings, numbered paragraphs, cause-title
 * key/value blocks, tables, party labels and signatures, with each run carrying
 * italic/bold and a `flagged` marker for spans the model couldn't read.
 *
 * There are two ways the source reaches Claude:
 *   - TEXT (preferred): Sarvam Doc AI has already read the page pixels and given
 *     us Markdown (see src/lib/sarvam/client.ts), so Claude gets `ocrText` and
 *     only has to structure/translate it. Cheaper, and Sarvam reads Indian-script
 *     court scans better than a general vision model.
 *   - VISION (fallback): no Sarvam text — the raw PDF/image goes to Claude, which
 *     reads AND structures in one pass. This is the original path, kept intact so
 *     a Sarvam outage or an empty Sarvam wallet degrades instead of failing.
 * A DOCX source has always used the text path (mammoth extracts it locally).
 *
 * The ONLY thing that differs between the two features is the prompt (translate
 * vs. transcribe) and how the caller wraps the result. Everything else — PDF
 * splitting/batching, the bounded-concurrency model calls with retries, robust
 * JSON parsing, block coercion and running-header de-dup — lives here so the two
 * pipelines share one battle-tested path.
 */

import Anthropic from "@anthropic-ai/sdk";
import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRawStream, PDFStream } from "pdf-lib";
import mammoth from "mammoth";
import sharp from "sharp";
import { getAnthropicClient } from "../claude";
import { addClaudeUsage } from "../billing/meter";
import { SARVAM_MAX_PAGES_PER_JOB } from "../sarvam/client";
import { logError } from "../error-logger";
import { type Block, type Run } from "../translate/model";

// Vision-grade model by default — strong on faded Hindi typewriter/handwriting.
// Override with VISION_MODEL / TRANSLATE_MODEL (e.g. an Opus tier) for the
// hardest scans.
// Default model when the caller doesn't pass one (translation uses this). A
// caller can override per-pass — OCR runs on Haiku, for example.
const DEFAULT_MODEL =
  process.env.VISION_MODEL?.trim() ||
  process.env.TRANSLATE_MODEL?.trim() ||
  process.env.CHAT_MODEL?.trim() ||
  "claude-sonnet-4-6";
// Output cap for one call. Sized for a full batch of dense legal pages rendered
// as block JSON — at PAGES_PER_BATCH = 10 the old 16k ceiling could truncate a
// batch mid-document. Well under Sonnet 4.6's 64k output limit.
const MAX_TOKENS = 32000;
// The 5.x models always think before answering, and thinking tokens count
// against max_tokens. They allow 128k output, so give them room for the
// thinking plus a full 10-page batch of block JSON.
const MAX_TOKENS_THINKING = 64000;
const maxTokensFor = (model: string) =>
  /^claude-(opus|sonnet|haiku|fable)-5/.test(model) ? MAX_TOKENS_THINKING : MAX_TOKENS;

// Cheap model that fixes a reply which is complete but not valid JSON (an
// unescaped quote inside Hindi text is the usual cause). Re-running the whole
// vision call on Opus to fix one stray character costs ~40x more.
const JSON_REPAIR_MODEL = process.env.JSON_REPAIR_MODEL?.trim() || "claude-haiku-5-5";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** Per-call options for {@link runBatch}. */
export interface BatchCallOptions {
  /** output_config.effort; omit for models that don't take it (Haiku 4.5). */
  effort?: Effort;
  /** Send PDF pages that are a single JPEG (phone photos, colour scans) as
   *  images instead of PDF pages, for higher resolution. See pageJpeg. */
  preferPageImages?: boolean;
  /** Where to send the batch when the model declines it (stop_reason
   *  "refusal"). Retrying the same model after a refusal is wasted money: Opus
   *  5.5 refused one Telugu handwritten page on every run in the eval. */
  fallback?: { model: string; effort?: Effort };
}

// NOTE: structured outputs (output_config.format) is intentionally NOT used for
// the block model. The full typed block schema is rejected by the API ("compiled
// grammar too large"), and any loose-enough schema lets the model emit `runs` as
// a scalar (" "/null) instead of an array — yielding empty transcriptions. We
// rely on the detailed prompt + robust JSON parsing + coerceBlock() instead. The
// generic `schema` param below is kept for callers that have a small, safe schema.

// Pages per batch unit. Pinned to Sarvam Doc AI's per-job page cap so one unit
// costs exactly one Sarvam request — and Doc AI is capped at 10 requests/minute
// account-wide on EVERY plan tier, making requests, not pages, the scarce
// resource. Also stays under Claude's document-block size limit on the vision
// fallback path. Short filings/orders still run in a single call.
const PAGES_PER_BATCH = SARVAM_MAX_PAGES_PER_JOB;
// Hard ceiling so a giant upload can't blow past the 300s function limit.
const MAX_TOTAL_PAGES = 150;
const MAX_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 2000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const IMAGE_MIME = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);

function isPdf(mime: string, filename: string): boolean {
  return (mime || "").toLowerCase() === "application/pdf" || /\.pdf$/i.test(filename);
}
function isDocx(mime: string, filename: string): boolean {
  return (
    (mime || "").toLowerCase() ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    /\.docx$/i.test(filename)
  );
}
/** The processing kind for a source — drives batching and `ocrUsed`. */
export function sourceKind(mime: string, filename: string): "pdf" | "image" | "text" {
  if (isDocx(mime, filename)) return "text";
  if (isPdf(mime, filename)) return "pdf";
  return "image";
}

export function imageMediaType(mime: string, filename: string): string {
  const m = (mime || "").toLowerCase();
  if (IMAGE_MIME.has(m)) return m === "image/jpg" ? "image/jpeg" : m;
  if (/\.png$/i.test(filename)) return "image/png";
  if (/\.webp$/i.test(filename)) return "image/webp";
  return "image/jpeg";
}

/** One unit of work: a 0-based, inclusive page range (null for non-PDF sources
 *  that are processed whole). `index` preserves reading order across batches. */
export interface BatchPlanItem {
  index: number;
  pageStart: number | null;
  pageEnd: number | null;
}

export interface BatchPlan {
  kind: "pdf" | "image" | "text";
  totalPages: number;
  batches: BatchPlanItem[];
}

/**
 * Plan how a source document will be chunked into vision calls WITHOUT doing any
 * model work. The durable queue stores one row per returned batch and the worker
 * processes them across separate function invocations (each with a fresh budget,
 * which is how arbitrarily large documents avoid the 300s cap). Returns page
 * RANGES only — the worker re-derives the sub-PDF bytes per batch from the stored
 * source via {@link runBatch}.
 *
 * Mirrors the bounds and batch sizing of the old splitPdf; a PDF over the page
 * cap throws the same user-facing message so the upload route can 400.
 */
export async function planBatches(
  buffer: Buffer,
  mime: string,
  filename: string
): Promise<BatchPlan> {
  if (isDocx(mime, filename)) {
    return { kind: "text", totalPages: 1, batches: [{ index: 0, pageStart: null, pageEnd: null }] };
  }
  if (isPdf(mime, filename)) {
    let total: number;
    try {
      const src = await PDFDocument.load(buffer, { ignoreEncryption: true });
      // A password-protected PDF parses (we ignore encryption to read structure)
      // but its page content can't be rendered/extracted — reject it up front with
      // a clear message instead of billing a doomed vision call that fails later.
      if (src.isEncrypted) {
        throw new Error(
          "This PDF is password-protected. Please remove the password and try again."
        );
      }
      total = src.getPageCount();
    } catch (err) {
      // Re-throw our own validation errors (encryption) so the upload route 400s.
      if (err instanceof Error && /password-protected/.test(err.message)) throw err;
      // pdf-lib couldn't parse it — fall back to a single whole-document batch
      // (matches the old single-block fallback for unparseable PDFs).
      return { kind: "pdf", totalPages: 1, batches: [{ index: 0, pageStart: null, pageEnd: null }] };
    }
    if (total === 0) {
      throw new Error("This PDF has no pages. Please upload a valid document.");
    }
    if (total > MAX_TOTAL_PAGES) {
      throw new Error(
        `Document has ${total} pages; this supports up to ${MAX_TOTAL_PAGES}. ` +
          `Please split the file and try again.`
      );
    }
    if (total <= PAGES_PER_BATCH) {
      return { kind: "pdf", totalPages: total, batches: [{ index: 0, pageStart: 0, pageEnd: total - 1 }] };
    }
    const batches: BatchPlanItem[] = [];
    let index = 0;
    for (let start = 0; start < total; start += PAGES_PER_BATCH) {
      batches.push({
        index: index++,
        pageStart: start,
        pageEnd: Math.min(start + PAGES_PER_BATCH, total) - 1,
      });
    }
    return { kind: "pdf", totalPages: total, batches };
  }
  return { kind: "image", totalPages: 1, batches: [{ index: 0, pageStart: null, pageEnd: null }] };
}

/** Extract an inclusive 0-based page range from a PDF buffer into a new sub-PDF.
 *  Exported so the Sarvam submitter can send the same page slice this module
 *  would have sent to Claude. */
export async function extractPdfRange(buffer: Buffer, pageStart: number, pageEnd: number): Promise<Buffer> {
  const src = await PDFDocument.load(buffer, { ignoreEncryption: true });
  const sub = await PDFDocument.create();
  const indices: number[] = [];
  for (let i = pageStart; i <= pageEnd; i++) indices.push(i);
  const copied = await sub.copyPages(src, indices);
  copied.forEach((p) => sub.addPage(p));
  return Buffer.from(await sub.save());
}

/** Base64 images over 5 MB are rejected by the API; base64 adds a third. */
const MAX_JPEG_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4) - 1024;

/**
 * The JPEG behind a page that is nothing but one photo or scan, or null.
 *
 * Phone photos and colour scans saved as PDF store each page as a single JPEG.
 * Sent as a PDF page, Claude sees that page at roughly half the resolution it
 * gets from the image itself (about 2,650 input tokens against 5,700 on the
 * eval's handwritten complaints), and on handwriting that cost real accuracy:
 * Opus got 89.5-90% of key facts right from PDF pages against 92.5% from
 * images, and left 11-14 wrong facts unflagged instead of 2. The JPEG bytes are
 * already a valid image file, so no renderer is needed.
 *
 * Deliberately narrow, falling back to the PDF page whenever unsure: exactly
 * one image, DCT-encoded, no fonts (so no text layer the model would lose), no
 * rotation, no CMYK or inverted colours, and under the API's size cap.
 */
function pageJpeg(doc: PDFDocument, index: number): Buffer | null {
  try {
    const page = doc.getPage(index);
    if (page.getRotation().angle % 360 !== 0) return null;
    const res = page.node.Resources();
    if (!res) return null;
    const fonts = res.lookup(PDFName.of("Font"));
    if (fonts instanceof PDFDict && fonts.keys().length > 0) return null;
    const xobjects = res.lookup(PDFName.of("XObject"));
    if (!(xobjects instanceof PDFDict)) return null;
    const images: PDFRawStream[] = [];
    for (const key of xobjects.keys()) {
      const obj = xobjects.lookup(key);
      if (!(obj instanceof PDFStream)) continue;
      if (obj.dict.lookup(PDFName.of("Subtype")) !== PDFName.of("Image")) return null; // forms etc.
      if (!(obj instanceof PDFRawStream)) return null;
      images.push(obj);
    }
    if (images.length !== 1) return null;
    const dict = images[0].dict;
    const filter = dict.lookup(PDFName.of("Filter"));
    const isDct =
      filter === PDFName.of("DCTDecode") ||
      (filter instanceof PDFArray && filter.size() === 1 && filter.lookup(0) === PDFName.of("DCTDecode"));
    if (!isDct) return null;
    if (dict.lookup(PDFName.of("Decode"))) return null;
    if (dict.lookup(PDFName.of("ColorSpace")) === PDFName.of("DeviceCMYK")) return null;
    const bytes = Buffer.from(images[0].getContents());
    if (bytes.length > MAX_JPEG_BYTES || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
    return bytes;
  } catch {
    return null;
  }
}

// Claude's high-resolution image tier: long edge and visual-token budget (one
// token per 28x28 patch). An image under this is shown to the model as is.
const CLAUDE_MAX_EDGE = 2576;
const CLAUDE_MAX_PATCHES = 4784;

function fitForClaude(w: number, h: number): [number, number] {
  let scale = CLAUDE_MAX_EDGE / Math.max(w, h);
  for (;;) {
    const sw = Math.round(w * scale);
    const sh = Math.round(h * scale);
    if (Math.ceil(sw / 28) * Math.ceil(sh / 28) <= CLAUDE_MAX_PATCHES) return [sw, sh];
    scale *= 0.97;
  }
}

/**
 * Resize a page photo to the largest size Claude reads, up or down.
 *
 * Upscaling adds no detail, yet it measurably helps on handwriting: phone
 * photos of complaints found online are ~900 px wide, and the model reads them
 * better when each character covers more image patches. On the eval's real
 * handwritten pages the upscaled images used ~5,700 input tokens against
 * ~2,250 as uploaded. Downscaling matters too: a 12 MP phone photo is over the
 * API's 5 MB image cap and would fail outright. EXIF rotation is applied first.
 * Returns the input unchanged if sharp can't read it.
 */
async function fitImage(data: Buffer, mediaType: string): Promise<{ data: Buffer; mediaType: string }> {
  try {
    const img = sharp(data, { failOn: "none" }).rotate();
    const meta = await img.metadata();
    let w = meta.width ?? 0;
    let h = meta.height ?? 0;
    if (!w || !h) return { data, mediaType };
    if ((meta.orientation ?? 1) >= 5) [w, h] = [h, w];
    const [tw, th] = fitForClaude(w, h);
    const out = await img
      .resize(tw, th, { fit: "fill", kernel: "lanczos3" })
      .jpeg({ quality: 90 })
      .toBuffer();
    return out.length <= MAX_JPEG_BYTES ? { data: out, mediaType: "image/jpeg" } : { data, mediaType };
  } catch {
    return { data, mediaType };
  }
}

/** One JPEG per page for the range, or null unless every page qualifies. */
async function rangeJpegs(buffer: Buffer, pageStart: number, pageEnd: number): Promise<Buffer[] | null> {
  const doc = await PDFDocument.load(buffer, { ignoreEncryption: true });
  const out: Buffer[] = [];
  for (let i = pageStart; i <= pageEnd; i++) {
    const jpeg = pageJpeg(doc, i);
    if (!jpeg) return null;
    out.push(jpeg);
  }
  return out;
}

/**
 * Build the message content for one batch. Exported so the Batch-API submitter
 * can construct the same request body the worker sends synchronously.
 *
 * `ocrText` is the Markdown Sarvam already extracted for this page range. When
 * present it short-circuits every source-specific path: Claude receives text and
 * never sees the pixels. When absent we fall back to sending the PDF/image
 * itself — the original vision behaviour.
 */
export async function buildBatchContent(
  buffer: Buffer,
  mime: string,
  filename: string,
  batch: BatchPlanItem,
  prompt: string,
  ocrText?: string | null,
  preferPageImages = false
): Promise<Array<Record<string, unknown>>> {
  if (ocrText && ocrText.trim()) return textContent(ocrText.trim(), prompt);
  if (isDocx(mime, filename)) {
    const { value } = await mammoth.extractRawText({ buffer });
    return textContent((value || "").trim(), prompt);
  }
  if (isPdf(mime, filename)) {
    if (preferPageImages && batch.pageStart != null && batch.pageEnd != null) {
      const jpegs = await rangeJpegs(buffer, batch.pageStart, batch.pageEnd).catch(() => null);
      if (jpegs) {
        const fitted = await Promise.all(jpegs.map((j) => fitImage(j, "image/jpeg")));
        return [
          ...fitted.map((f) => ({
            type: "image",
            source: { type: "base64", media_type: f.mediaType, data: f.data.toString("base64") },
          })),
          { type: "text", text: prompt },
        ];
      }
    }
    const bytes =
      batch.pageStart != null && batch.pageEnd != null
        ? await extractPdfRange(buffer, batch.pageStart, batch.pageEnd)
        : buffer;
    return pdfContent(bytes, prompt);
  }
  const mediaType = imageMediaType(mime, filename);
  return imageContent(
    preferPageImages ? await fitImage(buffer, mediaType) : { mediaType, data: buffer },
    prompt
  );
}

function pdfContent(batch: Buffer, prompt: string): Array<Record<string, unknown>> {
  return [
    { type: "document", source: { type: "base64", media_type: "application/pdf", data: batch.toString("base64") } },
    { type: "text", text: prompt },
  ];
}
function imageContent(src: { mediaType: string; data: Buffer }, prompt: string): Array<Record<string, unknown>> {
  return [
    { type: "image", source: { type: "base64", media_type: src.mediaType, data: src.data.toString("base64") } },
    { type: "text", text: prompt },
  ];
}
function textContent(text: string, prompt: string): Array<Record<string, unknown>> {
  return [{ type: "text", text: `${prompt}\n\nDOCUMENT TEXT:\n"""\n${text}\n"""` }];
}

/** The parsed result of one batch — the raw `{detected_language, blocks}` object
 *  the model returned, or null if the call failed. Stored as `result_json` on the
 *  batch row and later fed to {@link assembleBlocks} in reading order. */
export type ParsedBatch = {
  detected_language?: string;
  blocks?: unknown;
  /** Translation only: names and terms the model spelled, for the job glossary. */
  names?: unknown;
  /** Translation only: how each page was routed (see translate/router.ts). */
  pages?: unknown;
} | null;

function parseJsonObject(raw: string): ParsedBatch {
  const s = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(s.slice(start, end + 1));
  } catch {
    return null;
  }
}

/**
 * Ask a cheap model to turn a complete-but-unparseable reply into valid JSON
 * without touching its content. Returns null when the repair doesn't parse
 * either, so the caller falls back to re-running the real call.
 */
async function repairJson(client: Anthropic, raw: string): Promise<ParsedBatch> {
  try {
    const stream = client.messages.stream({
      model: JSON_REPAIR_MODEL,
      max_tokens: maxTokensFor(JSON_REPAIR_MODEL),
      messages: [
        {
          role: "user",
          content:
            "The text below was meant to be one JSON object but it does not parse. " +
            "Return the same object as valid JSON. Fix only the syntax: escape stray " +
            "quotes and control characters, add missing commas or brackets. Do not " +
            "change, translate, add, reorder or remove any content. Output only the " +
            `JSON.\n\n${raw}`,
        },
      ],
      output_config: { effort: "low" },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any);
    const resp = await stream.finalMessage();
    if (resp.usage) addClaudeUsage(JSON_REPAIR_MODEL, resp.usage);
    return parseJsonObject(
      resp.content
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("")
    );
  } catch {
    return null;
  }
}

// Run one vision/text call. Never throws — failures return null so the caller
// surfaces them as a flagged block rather than dropping content.
async function callBatch(
  client: Anthropic,
  content: Array<Record<string, unknown>>,
  index: number,
  feature: string,
  initialModel: string,
  schema: Record<string, unknown> | null,
  opts: BatchCallOptions = {}
): Promise<ParsedBatch> {
  let lastErr: unknown = null;
  let model = initialModel;
  let effort = opts.effort;
  let fellBack = false;
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    try {
      // STREAMING IS REQUIRED, not an optimisation: at this max_tokens the SDK
      // refuses a non-streaming request outright ("Streaming is required for
      // operations that may take longer than 10 minutes"), which failed every
      // batch. Streaming also removes the ceiling on how large a batch's JSON
      // output can get, so page-per-batch can grow without hitting it again.
      //
      // The metering proxy in ../claude.ts only wraps .create — it leaves
      // .stream alone precisely so streaming call sites don't get double
      // counted — so this one meters itself from finalMessage() below.
      const outputConfig: Record<string, unknown> = {};
      // Structured outputs: force schema-valid JSON when a schema is supplied.
      if (schema) outputConfig.format = { type: "json_schema", schema };
      if (effort) outputConfig.effort = effort;
      const stream = client.messages.stream({
        model,
        max_tokens: maxTokensFor(model),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        messages: [{ role: "user", content: content as any }],
        ...(Object.keys(outputConfig).length ? { output_config: outputConfig } : {}),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any);
      const resp = await stream.finalMessage();
      if (resp.usage) addClaudeUsage(model, resp.usage);

      if ((resp.stop_reason as string) === "refusal") {
        lastErr = new Error(`refusal from ${model}`);
        if (opts.fallback && !fellBack) {
          logError({
            category: "extraction",
            message: `${feature} batch ${index}: ${model} declined it, retrying on ${opts.fallback.model}`,
            severity: "warning",
            metadata: { feature, batch: index, model, fallback: opts.fallback.model },
          });
          model = opts.fallback.model;
          effort = opts.fallback.effort;
          fellBack = true;
          attempt--; // a refusal is not a failed attempt of the fallback model
          continue;
        }
        break; // the same model will decline again
      }

      const txt = resp.content
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("");
      const parsed = parseJsonObject(txt);
      if (parsed) return parsed;
      // A reply cut off at max_tokens is missing content, which no syntax fix
      // can restore; only a complete reply is worth repairing.
      if (resp.stop_reason !== "max_tokens" && txt.trim()) {
        const repaired = await repairJson(client, txt);
        if (repaired) {
          logError({
            category: "extraction",
            message: `${feature} batch ${index}: repaired invalid JSON from ${model}`,
            severity: "warning",
            metadata: { feature, batch: index, model },
          });
          return repaired;
        }
      }
      lastErr = new Error(
        resp.stop_reason === "max_tokens"
          ? "model output hit max_tokens"
          : "model did not return valid JSON"
      );
    } catch (err) {
      lastErr = err;
    }
    if (attempt < MAX_RETRIES - 1) await sleep(RETRY_BASE_DELAY_MS * 2 ** attempt);
  }
  logError({
    category: "extraction",
    message: `${feature} batch ${index} failed: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`,
    error: lastErr,
    severity: "error",
    metadata: { feature, batch: index, model },
  });
  return null;
}

function coerceRun(raw: unknown): Run {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    text: typeof r.text === "string" ? r.text : "",
    italic: r.italic === true,
    bold: r.bold === true,
    flagged: r.flagged === true,
    note: typeof r.note === "string" && r.note.trim() ? r.note.trim() : null,
  };
}
const coerceRuns = (raw: unknown): Run[] => (Array.isArray(raw) ? raw.map(coerceRun) : []);

/** Validate/normalise a raw block from the model into a typed Block, or null. */
function coerceBlock(raw: unknown): Block | null {
  const b = (raw ?? {}) as Record<string, unknown>;
  switch (b.type) {
    case "heading": {
      const level = b.level === 2 ? 2 : b.level === 3 ? 3 : 1;
      return { type: "heading", level, runs: coerceRuns(b.runs) };
    }
    case "paragraph":
      return {
        type: "paragraph",
        number: typeof b.number === "string" && b.number.trim() ? b.number.trim() : null,
        runs: coerceRuns(b.runs),
      };
    case "kv": {
      const rows = Array.isArray(b.rows)
        ? b.rows.map((row) => {
            const rr = (row ?? {}) as Record<string, unknown>;
            return { key: typeof rr.key === "string" ? rr.key : "", value: coerceRuns(rr.value) };
          })
        : [];
      return { type: "kv", rows };
    }
    case "table": {
      const header = Array.isArray(b.header) ? b.header.map((h) => (typeof h === "string" ? h : "")) : [];
      const rows = Array.isArray(b.rows)
        ? b.rows.map((row) => (Array.isArray(row) ? row.map(coerceRuns) : []))
        : [];
      return { type: "table", header, rows };
    }
    case "partyLabel":
      return { type: "partyLabel", runs: coerceRuns(b.runs) };
    case "signature":
      return { type: "signature", runs: coerceRuns(b.runs) };
    default: {
      // Unknown type with runs → treat as a plain paragraph rather than drop it.
      const runs = coerceRuns(b.runs);
      return runs.length ? { type: "paragraph", number: null, runs } : null;
    }
  }
}

/** Drop a heading/partyLabel block that immediately repeats the previous one
 *  (running page-headers that slipped past the prompt's de-dup instruction). */
function dedupeRunningHeaders(blocks: Block[]): Block[] {
  const out: Block[] = [];
  let lastHeaderText = "";
  for (const block of blocks) {
    if (block.type === "heading" || block.type === "partyLabel") {
      const text = block.runs.map((r) => r.text).join("").trim().toLowerCase();
      if (text && text === lastHeaderText) continue;
      lastHeaderText = text;
    } else {
      lastHeaderText = "";
    }
    out.push(block);
  }
  return out;
}

export interface StructuredVisionResult {
  detectedLanguage: string;
  blocks: Block[];
  /** True when a vision pass read the source pixels/PDF (vs. a DOCX text path). */
  ocrUsed: boolean;
}

/**
 * Run the Claude call for ONE batch and return its parsed JSON (never throws —
 * a failed call returns null so the caller can mark the batch failed/retry). The
 * durable-queue worker calls this once per batch, each in its own invocation.
 *
 * Pass `ocrText` to structure text Sarvam already extracted; omit it to fall
 * back to sending the source pixels. `opts` sets effort and a model to fall back
 * to when the first one declines the request.
 */
export async function runBatch(
  buffer: Buffer,
  mime: string,
  filename: string,
  batch: BatchPlanItem,
  prompt: string,
  feature: string,
  modelOverride?: string,
  schema: Record<string, unknown> | null = null,
  ocrText?: string | null,
  opts: BatchCallOptions = {}
): Promise<ParsedBatch> {
  const client = getAnthropicClient();
  const model = modelOverride?.trim() || DEFAULT_MODEL;
  const content = await buildBatchContent(buffer, mime, filename, batch, prompt, ocrText, opts.preferPageImages);
  return callBatch(client, content, batch.index, feature, model, schema, opts);
}

/**
 * Combine per-batch parsed results (in reading order) into the final block model.
 * `parsed[i]` is the result of batch index `i`; a null/unparseable entry becomes a
 * flagged paragraph so content is never silently dropped.
 *
 * @param kind source kind from {@link planBatches} — drives `ocrUsed` (a DOCX
 *   text path is the only non-OCR source).
 */
export function assembleBlocks(
  parsed: ParsedBatch[],
  kind: BatchPlan["kind"]
): StructuredVisionResult {
  let detectedLanguage = "Unknown";
  const blocks: Block[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const p = parsed[i];
    if (p && typeof p.detected_language === "string" && p.detected_language.trim() && detectedLanguage === "Unknown") {
      detectedLanguage = p.detected_language.trim();
    }
    if (p && Array.isArray(p.blocks)) {
      for (const raw of p.blocks) {
        const block = coerceBlock(raw);
        if (block) blocks.push(block);
      }
    } else {
      // Batch failed to parse — surface it as a flagged paragraph, never drop it.
      blocks.push({
        type: "paragraph",
        number: null,
        runs: [
          {
            text: "",
            flagged: true,
            note: "This section could not be processed automatically and needs manual review.",
          },
        ],
      });
    }
  }

  return {
    detectedLanguage,
    blocks: dedupeRunningHeaders(blocks),
    ocrUsed: kind !== "text",
  };
}
