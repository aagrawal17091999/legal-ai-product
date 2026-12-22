/**
 * Shared plumbing for the translation eval: the set manifest, item files, cost
 * accounting, Claude calls and page images.
 *
 * Cost is captured by wrapping the Anthropic SDK's Messages prototype once, so
 * calls made deep inside production code (src/lib/vision/structured.ts streams
 * its own requests) are counted too, without touching the app's billing meter,
 * which needs a database.
 */

import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AsyncLocalStorage } from "node:async_hooks";
import Anthropic from "@anthropic-ai/sdk";
import sharp from "sharp";

export const HERE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const ROOT = resolve(HERE, "../..");
export const ITEMS_DIR = join(HERE, "data/items");
export const GOLD_DIR = join(HERE, "gold");
export const RESULTS_DIR = join(HERE, "results");

// ── env ─────────────────────────────────────────────────────────────────────
// Only the keys the harness needs are read from .env.local. DATABASE_URL is
// pointed nowhere on purpose: production code imported here logs errors to the
// database, and an eval run must never write to a real one.
export function loadEnv(): void {
  const wanted = ["ANTHROPIC_API_KEY", "SARVAM_API_KEY", "GEMINI_API_KEY", "GOOGLE_DOCAI_PROCESSOR",
    "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT"];
  try {
    for (const line of readFileSync(join(ROOT, ".env.local"), "utf-8").split("\n")) {
      const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.+)$/);
      if (m && wanted.includes(m[1]) && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
    }
  } catch {
    /* no .env.local */
  }
  process.env.DATABASE_URL = "postgresql://eval:eval@127.0.0.1:1/none";
}

// ── manifest ────────────────────────────────────────────────────────────────
export interface Item {
  id: string;
  category: string;
  source_language: string;
  target_language: string;
  pages: number;
  source: string;
  reference_translation: string | null;
  reference_kind: "official" | "gold" | "transcript-of";
  reference_item?: string;
  reference_transcript?: string;
  derived_from?: string;
  origin: Record<string, unknown>;
}

export function loadSet(): Item[] {
  return JSON.parse(readFileSync(join(HERE, "set.json"), "utf-8")).items as Item[];
}

export function itemDir(id: string): string {
  return join(ITEMS_DIR, id);
}

export function pagePaths(item: Item): string[] {
  const out: string[] = [];
  for (let i = 1; i <= item.pages; i++) out.push(join(itemDir(item.id), `p${i}.png`));
  return out;
}

export function readJson<T>(path: string): T | null {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf-8")) as T) : null;
}

export function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

// ── gold ────────────────────────────────────────────────────────────────────
/** A checked (or still draft) reference for one item. Pages are 1-based. */
export interface Gold {
  id: string;
  /** Source-language text of each page, in reading order. */
  transcript: { page: number; text: string }[] | null;
  /** Reference translation into the item's target language. */
  translation: string | null;
  /** Facts that must survive translation exactly: names, numbers, dates, sections. */
  critical: { kind: string; value: string; note?: string }[];
  status: { transcript: "none" | "draft" | "verified"; translation: "none" | "draft" | "verified" | "official" };
  reviewer?: string;
  drafted_with?: string[];
  updated_at?: string;
}

export function goldPath(id: string): string {
  return join(GOLD_DIR, `${id}.json`);
}

export function loadGold(id: string): Gold | null {
  return readJson<Gold>(goldPath(id));
}

// ── cost accounting ─────────────────────────────────────────────────────────
export const FX_INR_PER_USD = 86;

/** USD per million tokens: input, output. Cache reads/writes are not used here. */
const CLAUDE_USD: Record<string, [number, number]> = {
  "claude-opus-5-5": [4, 20],
  "claude-sonnet-5-5": [2, 10],
  "claude-haiku-5-5": [0.1, 0.5],
  "claude-sonnet-4-6": [3, 15],
  "claude-haiku-4-5": [1, 5],
};

export interface CostLine {
  provider: string;
  model: string;
  input_tokens?: number;
  output_tokens?: number;
  pages?: number;
  chars?: number;
  usd: number;
}

const costCtx = new AsyncLocalStorage<CostLine[]>();

export function addCost(line: CostLine): void {
  costCtx.getStore()?.push(line);
}

export async function withCost<T>(fn: () => Promise<T>): Promise<{ result: T; cost: CostLine[] }> {
  const lines: CostLine[] = [];
  const result = await costCtx.run(lines, fn);
  return { result, cost: lines };
}

export function totalUsd(lines: CostLine[]): number {
  return lines.reduce((s, l) => s + l.usd, 0);
}

function claudeUsd(model: string, u: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }): number {
  const key = Object.keys(CLAUDE_USD).find((k) => model.startsWith(k));
  if (!key) return 0;
  const [i, o] = CLAUDE_USD[key];
  const inTok = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) * 1.25 + (u.cache_read_input_tokens ?? 0) * 0.1;
  return (inTok * i + (u.output_tokens ?? 0) * o) / 1e6;
}

function recordUsage(model: string, usage: Anthropic.Usage | undefined): void {
  if (!usage) return;
  addCost({
    provider: "claude", model,
    input_tokens: usage.input_tokens, output_tokens: usage.output_tokens,
    usd: claudeUsd(model, usage),
  });
}

let patched = false;
/** Wrap Messages.create/stream on the SDK prototype so every client is counted. */
export function patchAnthropicForCost(): void {
  if (patched) return;
  patched = true;
  const probe = new Anthropic({ apiKey: "x" });
  const proto = Object.getPrototypeOf(probe.messages) as {
    create: (...a: unknown[]) => unknown;
    stream: (...a: unknown[]) => { on: (ev: string, cb: (m: Anthropic.Message) => void) => unknown };
  };
  const origCreate = proto.create;
  const origStream = proto.stream;
  proto.create = function (this: unknown, ...args: unknown[]) {
    const model = (args[0] as { model?: string })?.model ?? "";
    const ret = origCreate.apply(this, args) as Promise<Anthropic.Message> & { withResponse?: unknown };
    const store = costCtx.getStore();
    // create() returns an APIPromise; observe it without changing what callers get.
    Promise.resolve(ret).then(
      (m) => store && costCtx.run(store, () => recordUsage(model, m?.usage)),
      () => {}
    );
    return ret;
  };
  proto.stream = function (this: unknown, ...args: unknown[]) {
    const model = (args[0] as { model?: string })?.model ?? "";
    const s = origStream.apply(this, args);
    const store = costCtx.getStore();
    s.on("finalMessage", (m: Anthropic.Message) => {
      if (store) costCtx.run(store, () => recordUsage(model, m.usage));
    });
    return s;
  };
}

// ── Claude calls ────────────────────────────────────────────────────────────
let client: Anthropic | null = null;
export function anthropic(): Anthropic {
  if (!client) client = new Anthropic({ maxRetries: 4, timeout: 15 * 60 * 1000 });
  return client;
}

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** One streamed Claude call; returns the final text. Thinking stays adaptive. */
export async function claudeText(opts: {
  model: string;
  effort?: Effort;
  system?: string;
  content: Anthropic.ContentBlockParam[];
  maxTokens?: number;
}): Promise<string> {
  const params = {
    model: opts.model,
    max_tokens: opts.maxTokens ?? 64000,
    ...(opts.system ? { system: opts.system } : {}),
    messages: [{ role: "user" as const, content: opts.content }],
    ...(opts.effort ? { output_config: { effort: opts.effort } } : {}),
  };
  const msg = await anthropic().messages.stream(params as Anthropic.MessageStreamParams).finalMessage();
  if (msg.stop_reason === "refusal") throw new Error(`refusal from ${opts.model}`);
  if (msg.stop_reason === "max_tokens") throw new Error(`hit max_tokens on ${opts.model}`);
  return msg.content
    .filter((b): b is Anthropic.TextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
}

/** Parse the first JSON object in a model reply (tolerates code fences / prose). */
export function parseJson<T>(raw: string): T {
  const s = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/i, "");
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error(`no JSON object in reply: ${raw.slice(0, 200)}`);
  return JSON.parse(s.slice(a, b + 1)) as T;
}

// ── page images ─────────────────────────────────────────────────────────────
/** Long edge Claude's high-resolution tier reads without downscaling. */
const CLAUDE_MAX_EDGE = 2576;
const CLAUDE_MAX_VISUAL_TOKENS = 4784;

/** Largest aspect-preserving size within both Claude limits (patches of 28 px). */
function fitForClaude(w: number, h: number): [number, number] {
  let scale = Math.min(1, CLAUDE_MAX_EDGE / Math.max(w, h));
  for (;;) {
    const sw = Math.round(w * scale);
    const sh = Math.round(h * scale);
    if (Math.ceil(sw / 28) * Math.ceil(sh / 28) <= CLAUDE_MAX_VISUAL_TOKENS) return [sw, sh];
    scale *= 0.97;
  }
}

async function toClaudeImage(input: sharp.Sharp): Promise<Anthropic.ImageBlockParam> {
  const { data, info } = await input.png().toBuffer({ resolveWithObject: true });
  const [w, h] = fitForClaude(info.width, info.height);
  const buf = w === info.width && h === info.height ? data : await sharp(data).resize(w, h).png().toBuffer();
  return { type: "image", source: { type: "base64", media_type: "image/png", data: buf.toString("base64") } };
}

/**
 * A page as Claude image blocks: the whole page (for layout and reading order),
 * plus, when `tiles` is set, overlapping horizontal strips at higher resolution
 * so small or cramped handwriting isn't lost to downscaling.
 */
export async function pageImages(path: string, tiles = 0): Promise<Anthropic.ImageBlockParam[]> {
  const out = [await toClaudeImage(sharp(path))];
  if (tiles > 1) {
    const meta = await sharp(path).metadata();
    const W = meta.width ?? 0;
    const H = meta.height ?? 0;
    const step = H / tiles;
    const overlap = Math.round(step * 0.12);
    for (let t = 0; t < tiles; t++) {
      const top = Math.max(0, Math.round(t * step) - overlap);
      const bottom = Math.min(H, Math.round((t + 1) * step) + overlap);
      out.push(await toClaudeImage(sharp(path).extract({ left: 0, top, width: W, height: bottom - top })));
    }
  }
  return out;
}

// ── misc ────────────────────────────────────────────────────────────────────
export function arg(name: string, argv = process.argv.slice(2)): string | undefined {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
}

export async function mapLimit<T, R>(xs: T[], limit: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, xs.length) }, async () => {
      while (next < xs.length) {
        const i = next++;
        out[i] = await fn(xs[i], i);
      }
    })
  );
  return out;
}
