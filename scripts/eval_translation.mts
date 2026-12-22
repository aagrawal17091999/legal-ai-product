#!/usr/bin/env node
/**
 * Translation eval harness. See eval/translation/README.md for the set itself.
 *
 *   npm run eval:translate -- draft [--id X] [--force]        draft gold references
 *   npm run eval:translate -- run --system routed [--id X]      run a system over the set
 *   npm run eval:translate -- score --system routed [--id X]    judge a run
 *   npm run eval:translate -- report [routed opus55-vision ...] table by category
 *
 * Systems are defined in eval/translation/harness/systems.mts. Results land in
 * eval/translation/results/<system>/ (outputs/, scores/), so runs can be compared.
 * Every command skips work already on disk unless --force is given.
 */

import { join } from "node:path";
import { existsSync, readdirSync } from "node:fs";
import {
  loadEnv, patchAnthropicForCost, loadSet, loadGold, readJson, writeJson, withCost, totalUsd,
  arg, mapLimit, RESULTS_DIR, FX_INR_PER_USD, type CostLine,
} from "../eval/translation/harness/common.mts";

loadEnv();
patchAnthropicForCost();

const argv = process.argv.slice(2);
const cmd = argv[0];
const ID = arg("id");
const FORCE = argv.includes("--force");
const CONC = Number(arg("concurrency") ?? 3);

interface RunRecord {
  id: string;
  system: string;
  ok: boolean;
  error?: string;
  transcript: { page: number; text: string }[] | null;
  translation: string;
  flagged: number;
  log: string[];
  cost: CostLine[];
  usd: number;
  ms: number;
  at: string;
}

async function run(systemName: string): Promise<void> {
  const { SYSTEMS } = await import("../eval/translation/harness/systems.mts");
  const make = SYSTEMS[systemName];
  if (!make) throw new Error(`unknown system ${systemName}; have ${Object.keys(SYSTEMS).join(", ")}`);
  const system = make();
  const items = loadSet().filter((i) => !ID || ID.split(",").includes(i.id));
  let usd = 0;
  await mapLimit(items, CONC, async (item) => {
    const out = join(RESULTS_DIR, systemName, "outputs", `${item.id}.json`);
    const prev = readJson<RunRecord>(out);
    if (prev?.ok && !FORCE) return;
    const t0 = Date.now();
    const rec: RunRecord = {
      id: item.id, system: systemName, ok: false, transcript: null, translation: "", flagged: 0,
      log: [], cost: [], usd: 0, ms: 0, at: new Date().toISOString(),
    };
    try {
      const { result, cost } = await withCost(() => system(item));
      Object.assign(rec, result, { ok: true, cost, usd: totalUsd(cost) });
    } catch (e) {
      rec.error = (e as Error).message;
    }
    rec.ms = Date.now() - t0;
    usd += rec.usd;
    writeJson(out, rec);
    console.log(`${rec.ok ? "ok  " : "FAIL"} ${item.id}  ₹${(rec.usd * FX_INR_PER_USD).toFixed(1)}  ${(rec.ms / 1000).toFixed(0)}s${rec.error ? "  " + rec.error : ""}`);
  });
  console.log(`${systemName}: ~$${usd.toFixed(2)} (₹${(usd * FX_INR_PER_USD).toFixed(0)})`);
}

async function score(systemName: string): Promise<void> {
  const { judge, readingScores, numberRecall, weightedErrorRate } = await import("../eval/translation/harness/judge.mts");
  const judgeModel = arg("judge") ?? "claude-opus-5-5";
  const items = loadSet().filter((i) => !ID || ID.split(",").includes(i.id));
  let usd = 0;
  await mapLimit(items, CONC, async (item) => {
    const rec = readJson<RunRecord>(join(RESULTS_DIR, systemName, "outputs", `${item.id}.json`));
    const gold = loadGold(item.id);
    const out = join(RESULTS_DIR, systemName, "scores", `${item.id}.json`);
    if (!rec || !gold) return;
    if (existsSync(out) && !FORCE) return;
    const reading = readingScores(rec.transcript, gold);
    if (!rec.ok || !gold.translation) {
      writeJson(out, { id: item.id, ok: rec.ok, reading, judged: null, reason: rec.ok ? "no reference translation yet" : rec.error });
      return;
    }
    const { result: j, cost } = await withCost(() => judge(item, gold, rec.translation, { model: judgeModel }));
    usd += totalUsd(cost);
    writeJson(out, {
      id: item.id, ok: true, judge_model: judgeModel,
      reference_status: gold.status.translation,
      reading,
      numbers: numberRecall(rec.translation, gold.translation),
      weighted_errors_per_1k_words: weightedErrorRate(j, gold.translation),
      judged: j,
    });
    console.log(`scored ${item.id}`);
  });
  console.log(`judging ~$${usd.toFixed(2)}`);
}

interface ScoreRec {
  id: string;
  ok: boolean;
  reference_status?: string;
  reading: { cer: number; wordF1: number } | null;
  numbers?: { recall: number };
  weighted_errors_per_1k_words?: number;
  judged: null | {
    errors: { severity: string; flagged: boolean }[];
    critical_facts: { status: string }[];
    usable_for_filing: boolean;
    unnecessary_flags: number;
  };
}

function report(systems: string[]): void {
  const set = loadSet();
  const cats = [...new Set(set.map((i) => i.category))];
  const pct = (x: number) => `${(100 * x).toFixed(0)}%`;
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
  const rows: string[][] = [[
    "system", "category", "items", "ok", "usable", "silent crit", "crit facts", "num recall", "err/1k w", "CER (verified)", "₹/page",
  ]];
  for (const s of systems) {
    for (const cat of [...cats, "ALL"]) {
      const its = set.filter((i) => cat === "ALL" || i.category === cat);
      const scores = its.map((i) => readJson<ScoreRec>(join(RESULTS_DIR, s, "scores", `${i.id}.json`))).filter(Boolean) as ScoreRec[];
      const runs = its.map((i) => readJson<RunRecord>(join(RESULTS_DIR, s, "outputs", `${i.id}.json`))).filter(Boolean) as RunRecord[];
      const judged = scores.filter((x) => x.judged);
      const silent = judged.reduce((n, x) => n + x.judged!.errors.filter((e) => e.severity === "critical" && !e.flagged).length, 0);
      const facts = judged.flatMap((x) => x.judged!.critical_facts);
      const pages = its.filter((i) => runs.some((r) => r.id === i.id)).reduce((n, i) => n + i.pages, 0);
      const inr = runs.reduce((n, r) => n + r.usd, 0) * FX_INR_PER_USD;
      const cers = scores.map((x) => x.reading?.cer).filter((x): x is number => typeof x === "number");
      rows.push([
        s, cat, String(its.length), `${runs.filter((r) => r.ok).length}/${runs.length}`,
        judged.length ? `${judged.filter((x) => x.judged!.usable_for_filing).length}/${judged.length}` : "-",
        judged.length ? String(silent) : "-",
        facts.length ? pct(facts.filter((f) => f.status === "correct" || f.status === "flagged").length / facts.length) : "-",
        judged.length ? pct(avg(judged.map((x) => x.numbers?.recall ?? 1))) : "-",
        judged.length ? avg(judged.map((x) => x.weighted_errors_per_1k_words ?? 0)).toFixed(0) : "-",
        cers.length ? `${pct(avg(cers))} (n=${cers.length})` : "-",
        pages ? (inr / pages).toFixed(2) : "-",
      ]);
    }
  }
  const widths = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
  for (const r of rows) console.log(r.map((v, c) => v.padEnd(widths[c])).join("  "));
}

if (cmd === "draft") {
  const { draft } = await import("../eval/translation/harness/draft.mts");
  await draft({ id: ID, force: FORCE, concurrency: CONC });
} else if (cmd === "run") {
  await run(arg("system") ?? "routed");
} else if (cmd === "score") {
  await score(arg("system") ?? "routed");
} else if (cmd === "report") {
  const names = argv.slice(1).filter((a) => !a.startsWith("--"));
  report(names.length ? names : existsSync(RESULTS_DIR) ? readdirSync(RESULTS_DIR) : []);
} else {
  console.log("usage: eval_translation.mts draft|run|score|report  (see file header)");
}
process.exit(0);
