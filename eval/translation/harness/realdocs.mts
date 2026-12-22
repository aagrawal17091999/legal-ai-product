#!/usr/bin/env node
/**
 * Sonnet vs Opus on real handwritten documents (category "real-handwritten"), scored
 * without a reference translation.
 *
 * Model-written reference translations favour the model that wrote them, so these
 * items are scored against things that can be checked on the page instead:
 *
 *   read        three independent readings of each page: Opus 5.5 and Sonnet 5.5 with
 *               high-resolution strips, and Sarvam Doc AI.
 *   adjudicate  Opus 5.5 at xhigh effort sees the page and the three readings under
 *               shuffled labels (it is not told which reader is which) and writes one
 *               transcript, marking what nobody can read as ⟦?⟧. A person then checks it.
 *   facts       the names, dates, numbers, places, amounts and legal sections in the
 *               checked transcript, each with its source-language spelling.
 *   judge       each system's English is checked fact by fact, and for errors, against
 *               the page and the checked transcript, by two judges (Opus 5.5 and
 *               Sonnet 5.5). Judges see the output under a neutral label.
 *   pairwise    blind A/B preference between two systems, both orders, both judges.
 *   report      the table.
 *
 *   node --experimental-strip-types --import ./scripts/ts-test-register.mjs \
 *     eval/translation/harness/realdocs.mts <command> [--id X] [--force]
 */

import { join } from "node:path";
import { existsSync } from "node:fs";
import {
  type Item, type Gold, loadEnv, patchAnthropicForCost, loadSet, loadGold, goldPath, writeJson, readJson,
  pagePaths, pageImages, claudeText, parseJson, mapLimit, withCost, totalUsd, arg, HERE, RESULTS_DIR,
  FX_INR_PER_USD, type CostLine,
} from "./common.mts";
import { claudeRead, sarvamRead, type ReadResult } from "./readers.mts";
import { cer } from "./judge.mts";

loadEnv();
patchAnthropicForCost();

const argv = process.argv.slice(2);
const cmd = argv[0];
const ID = arg("id");
const FORCE = argv.includes("--force");
const CONC = Number(arg("concurrency") ?? 3);
const DIR = join(HERE, "data/realdocs");
const SYSTEMS = (arg("systems") ?? "opus55-vision,sonnet55-vision").split(",");
const JUDGES = ["claude-opus-5-5", "claude-sonnet-5-5"];

const items = (): Item[] =>
  loadSet().filter((i) => i.category === "real-handwritten" && (!ID || i.id === ID));
const readPath = (id: string, who: string) => join(DIR, id, `read.${who}.json`);

// ── read ────────────────────────────────────────────────────────────────────
async function read(): Promise<void> {
  const spent: CostLine[] = [];
  await mapLimit(items(), CONC, async (item) => {
    const jobs: [string, () => Promise<ReadResult>][] = [
      ["opus", () => claudeRead(item, { model: "claude-opus-5-5", effort: "high", tiles: 2 })],
      ["sonnet", () => claudeRead(item, { model: "claude-sonnet-5-5", effort: "high", tiles: 2 })],
      ["sarvam", async () => {
        const prod = readJson<{ transcript: { page: number; text: string }[] | null }>(join(RESULTS_DIR, "prod/outputs", `${item.id}.json`));
        if (prod?.transcript?.length) return { reader: "sarvam (from prod run)", pages: prod.transcript, ms: 0 };
        return sarvamRead(item);
      }],
    ];
    for (const [who, fn] of jobs) {
      if (!FORCE && existsSync(readPath(item.id, who))) continue;
      try {
        const { result, cost } = await withCost(fn);
        spent.push(...cost);
        writeJson(readPath(item.id, who), result);
      } catch (e) {
        writeJson(readPath(item.id, who), { reader: who, error: (e as Error).message, pages: [] });
      }
    }
    console.log(`read ${item.id}`);
  });
  console.log(`read total ~$${totalUsd(spent).toFixed(2)}`);
}

// ── adjudicate ──────────────────────────────────────────────────────────────
const ADJUDICATE_PROMPT = (lang: string, readings: string) => `You are producing the reference transcription of a handwritten ${lang} document for a test set. Three independent readers transcribed it; their readings are below under arbitrary labels. Any of them may be wrong anywhere, and agreement between two is evidence, not proof.

The first image is the whole page; the others are overlapping high-resolution strips, top to bottom.

Work through the page line by line. Where the readings differ, look at the handwriting itself and decide. Write what is actually written, including the writer's own misspellings: do not correct, normalise or translate. Keep printed text, stamps and margin notes, labelled in square brackets in English as the readers did ([stamp: ...], [signature]). Skip anything that is not part of the document (photo captions, channel logos, watermarks).

Where nobody, including you, can read a word with confidence, write your best reading as ⟦?word⟧, or ⟦?⟧ when nothing can be read. Do not guess silently.

${readings}

Reply with only a JSON object:
{"transcript": "<the full transcription, one line per written line>",
 "decisions": [{"readings": "<what the readers had, briefly>", "chosen": "<what you wrote>", "why": "<what on the page decided it>"}],
 "unclear": ["<each ⟦?⟧ you left, with a word of context>"]}`;

function shuffle<T>(xs: T[], seed: string): T[] {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    h = (h * 1103515245 + 12345) >>> 0;
    const j = h % (i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

async function adjudicate(): Promise<void> {
  const spent: CostLine[] = [];
  await mapLimit(items(), CONC, async (item) => {
    const out = join(DIR, item.id, "adjudicated.json");
    if (!FORCE && existsSync(out)) return;
    const reads = ["opus", "sonnet", "sarvam"]
      .map((w) => ({ who: w, r: readJson<ReadResult & { error?: string }>(readPath(item.id, w)) }))
      .filter((x) => x.r && !x.r.error && x.r.pages.length);
    const order = shuffle(reads, item.id);
    const labels = ["R1", "R2", "R3"];
    const block = order
      .map((x, i) => `<reading label="${labels[i]}">\n${x.r!.pages.map((p) => p.text).join("\n")}\n</reading>`)
      .join("\n\n");
    const images = await pageImages(pagePaths(item)[0], 2);
    try {
      const { result: raw, cost } = await withCost(() =>
        claudeText({ model: "claude-opus-5-5", effort: "xhigh", content: [...images, { type: "text", text: ADJUDICATE_PROMPT(item.source_language, block) }] }));
      spent.push(...cost);
      const j = parseJson<{ transcript: string; decisions: unknown[]; unclear: string[] }>(raw);
      writeJson(out, { ...j, label_map: Object.fromEntries(order.map((x, i) => [labels[i], x.who])) });
      const gold: Gold = loadGold(item.id) ?? {
        id: item.id, transcript: null, translation: null, critical: [],
        status: { transcript: "none", translation: "none" },
      };
      if (gold.status.transcript !== "verified") {
        gold.transcript = [{ page: 1, text: j.transcript }];
        gold.status.transcript = "draft";
        gold.drafted_with = ["adjudicated: opus+sonnet+sarvam readings, opus-5-5 xhigh"];
        gold.updated_at = new Date().toISOString();
        writeJson(goldPath(item.id), gold);
      }
      console.log(`adjudicated ${item.id}  ${j.decisions?.length ?? 0} decisions, ${j.unclear?.length ?? 0} unclear`);
    } catch (e) {
      console.log(`FAILED ${item.id}: ${(e as Error).message}`);
    }
  });
  console.log(`adjudicate total ~$${totalUsd(spent).toFixed(2)}`);
}

// ── facts ───────────────────────────────────────────────────────────────────
const FACTS_PROMPT = (lang: string, transcript: string) => `Below is the checked transcription of a handwritten ${lang} document (the page image is attached). List every fact a lawyer would need to come through a translation exactly: names of people, places, police stations, districts and organisations; dates and times; amounts; phone, vehicle, case, FIR and document numbers; ages; legal sections and acts; and the core allegation or request in one short phrase.

For each fact give the source text exactly as written and the correct English rendering (transliterate names; convert Indic digits to Western digits). Skip facts that sit inside ⟦?⟧ marks: they are not reliably readable.

<transcript>
${transcript}
</transcript>

Reply with only JSON: {"facts": [{"kind": "name|place|date|time|number|amount|section|phone|allegation|other", "source": "<as written>", "english": "<correct English rendering>"}]}`;

async function facts(): Promise<void> {
  const spent: CostLine[] = [];
  await mapLimit(items(), CONC, async (item) => {
    const gold = loadGold(item.id);
    if (!gold?.transcript || gold.status.transcript !== "verified") return;
    if (!FORCE && gold.critical.length) return;
    const images = await pageImages(pagePaths(item)[0], 0);
    const { result: raw, cost } = await withCost(() =>
      claudeText({ model: "claude-opus-5-5", effort: "high", content: [...images, { type: "text", text: FACTS_PROMPT(item.source_language, gold.transcript!.map((p) => p.text).join("\n")) }] }));
    spent.push(...cost);
    const j = parseJson<{ facts: { kind: string; source: string; english: string }[] }>(raw);
    gold.critical = j.facts.map((f) => ({ kind: f.kind, value: f.english, note: f.source }));
    gold.updated_at = new Date().toISOString();
    writeJson(goldPath(item.id), gold);
    console.log(`facts ${item.id}  ${gold.critical.length}`);
  });
  console.log(`facts total ~$${totalUsd(spent).toFixed(2)}`);
}

// ── judge (reference-free) ──────────────────────────────────────────────────
const JUDGE_PROMPT = (lang: string, transcript: string, factList: string, candidate: string) => `You are checking an English translation of a handwritten ${lang} document for a lawyer. The page image is attached, with a checked transcription of it. There is no reference translation: judge the candidate against the source itself.

Spans the candidate marked for human review appear as ⟦FLAG: text | note⟧.

<source_transcription>
${transcript}
</source_transcription>

<facts_to_check>
${factList}
</facts_to_check>

<candidate>
${candidate}
</candidate>

1. For every numbered fact, say whether the candidate renders it "correct" (same fact; a reasonable transliteration variant of a name is correct), "wrong" (present but different: another name, number, date, place or meaning), or "missing". Set "flagged": true when the candidate marked that spot for review.
2. List any other translation errors: mistranslation, omission of a sentence or clause, addition of content not on the page, wrong legal term. Severity "critical" if it changes who, what, when, where, how much, or the legal meaning; "major" if it loses or distorts content without changing those; "minor" otherwise. Ignore style.
3. "usable": could a lawyer rely on this translation, with its flags, without re-reading the original?

Reply with only JSON:
{"facts": [{"n": <number>, "verdict": "correct|wrong|missing", "flagged": bool, "candidate_text": "<what the candidate has>"}],
 "errors": [{"severity": "critical|major|minor", "flagged": bool, "candidate": "<quote>", "source": "<quote>", "explanation": "<one sentence>"}],
 "usable": bool}`;

interface FactVerdict { n: number; verdict: "correct" | "wrong" | "missing"; flagged: boolean; candidate_text?: string }
interface RefFreeJudgement { facts: FactVerdict[]; errors: { severity: string; flagged: boolean; candidate: string; source: string; explanation: string }[]; usable: boolean }

async function judgeAll(): Promise<void> {
  const spent: CostLine[] = [];
  const jobs = items().flatMap((item) => SYSTEMS.flatMap((s) => JUDGES.map((j) => ({ item, s, j }))));
  await mapLimit(jobs, CONC, async ({ item, s, j }) => {
    const out = join(DIR, item.id, `judge.${s}.${j}.json`);
    if (!FORCE && existsSync(out)) return;
    const gold = loadGold(item.id);
    const rec = readJson<{ ok: boolean; translation: string }>(join(RESULTS_DIR, s, "outputs", `${item.id}.json`));
    if (!gold?.transcript || gold.status.transcript !== "verified" || !gold.critical.length || !rec) return;
    if (!rec.ok) { writeJson(out, { failed: true }); return; }
    const factList = gold.critical.map((f, i) => `${i + 1}. [${f.kind}] ${f.note ?? ""} = ${f.value}`).join("\n");
    const images = await pageImages(pagePaths(item)[0], 0);
    try {
      const { result: raw, cost } = await withCost(() => claudeText({
        model: j, effort: "high",
        content: [...images, { type: "text", text: JUDGE_PROMPT(item.source_language, gold.transcript!.map((p) => p.text).join("\n"), factList, rec.translation) }],
      }));
      spent.push(...cost);
      writeJson(out, parseJson<RefFreeJudgement>(raw));
    } catch (e) {
      console.log(`judge failed ${item.id} ${s} ${j}: ${(e as Error).message}`);
    }
  });
  console.log(`judge total ~$${totalUsd(spent).toFixed(2)}`);
}

// ── pairwise ────────────────────────────────────────────────────────────────
const PAIR_PROMPT = (lang: string, transcript: string, a: string, b: string) => `Two English translations of the same handwritten ${lang} document are below, with the page image and a checked transcription. A lawyer will rely on one of them. Which is more faithful and complete? Weigh wrong or missing names, numbers, dates and allegations most; then omissions; ignore style. Flags (⟦FLAG: ...⟧) that point a reader at a genuinely unclear spot are good; flags on clear text are noise.

<source_transcription>
${transcript}
</source_transcription>

<translation_A>
${a}
</translation_A>

<translation_B>
${b}
</translation_B>

Reply with only JSON: {"winner": "A" | "B" | "tie", "reason": "<one or two sentences naming the decisive differences>"}`;

async function pairwise(): Promise<void> {
  const [s1, s2] = SYSTEMS;
  const spent: CostLine[] = [];
  const jobs = items().flatMap((item) => JUDGES.flatMap((j) => [0, 1].map((swap) => ({ item, j, swap }))));
  await mapLimit(jobs, CONC, async ({ item, j, swap }) => {
    const out = join(DIR, item.id, `pair.${s1}.vs.${s2}.${j}.${swap}.json`);
    if (!FORCE && existsSync(out)) return;
    const gold = loadGold(item.id);
    const r1 = readJson<{ ok: boolean; translation: string }>(join(RESULTS_DIR, s1, "outputs", `${item.id}.json`));
    const r2 = readJson<{ ok: boolean; translation: string }>(join(RESULTS_DIR, s2, "outputs", `${item.id}.json`));
    if (!gold?.transcript || gold.status.transcript !== "verified" || !r1?.ok || !r2?.ok) return;
    const [a, b] = swap ? [r2.translation, r1.translation] : [r1.translation, r2.translation];
    const images = await pageImages(pagePaths(item)[0], 0);
    const { result: raw, cost } = await withCost(() => claudeText({
      model: j, effort: "high",
      content: [...images, { type: "text", text: PAIR_PROMPT(item.source_language, gold.transcript!.map((p) => p.text).join("\n"), a, b) }],
    }));
    spent.push(...cost);
    const v = parseJson<{ winner: "A" | "B" | "tie"; reason: string }>(raw);
    const winner = v.winner === "tie" ? "tie" : (v.winner === "A") !== Boolean(swap) ? s1 : s2;
    writeJson(out, { ...v, winner_system: winner });
  });
  console.log(`pairwise total ~$${totalUsd(spent).toFixed(2)}`);
}

// ── report ──────────────────────────────────────────────────────────────────
function report(): void {
  const all = items();
  const its = all.filter((i) => loadGold(i.id)?.status.transcript === "verified");
  console.log(`${all.length} real handwritten pages, ${its.length} with a verified transcript (only these are scored)\n`);
  const header = ["system", "judge", "facts correct", "facts wrong (silent)", "facts missing", "crit errors (silent)", "usable", "₹/page"];
  const rows: string[][] = [header];
  for (const s of SYSTEMS) {
    const costs = its.map((i) => readJson<{ usd: number }>(join(RESULTS_DIR, s, "outputs", `${i.id}.json`))?.usd ?? 0);
    const inr = (costs.reduce((a, b) => a + b, 0) / its.length) * FX_INR_PER_USD;
    for (const j of JUDGES) {
      let total = 0, ok = 0, wrong = 0, silentWrong = 0, missing = 0, crit = 0, silentCrit = 0, usable = 0, n = 0;
      for (const i of its) {
        const v = readJson<RefFreeJudgement & { failed?: boolean }>(join(DIR, i.id, `judge.${s}.${j}.json`));
        if (!v) continue;
        n++;
        if (v.failed) { total += loadGold(i.id)?.critical.length ?? 0; missing += loadGold(i.id)?.critical.length ?? 0; continue; }
        for (const f of v.facts) {
          total++;
          if (f.verdict === "correct") ok++;
          else if (f.verdict === "wrong") { wrong++; if (!f.flagged) silentWrong++; }
          else missing++;
        }
        for (const e of v.errors) if (e.severity === "critical") { crit++; if (!e.flagged) silentCrit++; }
        if (v.usable) usable++;
      }
      const pct = (x: number) => (total ? `${((100 * x) / total).toFixed(1)}%` : "-");
      rows.push([s, j.replace("claude-", ""), `${pct(ok)} (${ok}/${total})`, `${wrong} (${silentWrong})`, String(missing), `${crit} (${silentCrit})`, `${usable}/${n}`, inr.toFixed(2)]);
    }
  }
  const w = header.map((_, c) => Math.max(...rows.map((r) => r[c].length)));
  for (const r of rows) console.log(r.map((x, c) => x.padEnd(w[c])).join("  "));

  // Reading accuracy of each raw reader against the checked transcript.
  console.log("\nreading CER against the checked transcript (verified pages only, lower is better):");
  for (const who of ["opus", "sonnet", "sarvam"]) {
    const cers: number[] = [];
    for (const i of its) {
      const g = loadGold(i.id);
      const r = readJson<ReadResult & { error?: string }>(readPath(i.id, who));
      if (g?.status.transcript !== "verified" || !g.transcript || !r || r.error || !r.pages.length) continue;
      cers.push(cer(r.pages.map((p) => p.text).join("\n"), g.transcript.map((p) => p.text).join("\n")));
    }
    const avg = cers.length ? cers.reduce((a, b) => a + b, 0) / cers.length : NaN;
    console.log(`  ${who.padEnd(7)} ${(100 * avg).toFixed(1)}%  (n=${cers.length})`);
  }

  const [s1, s2] = SYSTEMS;
  const tally: Record<string, Record<string, number>> = {};
  for (const i of its) for (const j of JUDGES) for (const swap of [0, 1]) {
    const v = readJson<{ winner_system: string }>(join(DIR, i.id, `pair.${s1}.vs.${s2}.${j}.${swap}.json`));
    if (!v) continue;
    tally[j] ??= {};
    tally[j][v.winner_system] = (tally[j][v.winner_system] ?? 0) + 1;
  }
  console.log(`\npairwise ${s1} vs ${s2} (each page judged in both orders):`);
  for (const [j, t] of Object.entries(tally)) console.log(`  judge ${j}: ${JSON.stringify(t)}`);
}

const commands: Record<string, () => Promise<void> | void> = { read, adjudicate, facts, judge: judgeAll, pairwise, report };
if (!commands[cmd]) {
  console.log(`usage: realdocs.mts ${Object.keys(commands).join("|")} [--id X] [--force] [--systems a,b]`);
  process.exit(1);
}
await commands[cmd]();
