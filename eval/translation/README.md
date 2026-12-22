# Translation test set

A fixed set of real pages for measuring document translation quality, and the
harness that runs a pipeline over it and scores the result. Its job is to show
whether a change to the translation feature made it better or worse, by how
much, on which kind of document, and at what cost per page.

## What is in the set

`set.json` lists every item. Each item is one document (1 to 8 pages) with a
category, a source and target language, and where it came from.

| Category | What it is | Source | Reference translation |
|---|---|---|---|
| typed-digital | Born-digital Supreme Court judgment in an Indian language | Supreme Court official translations (SUVAS), 11 languages | The court's own English original |
| typed-scan | The same kind of judgment, scanned | Same | The court's own English original |
| photo | A typed Hindi page photographed on a phone (simulated skew, blur, uneven light, JPEG) | Derived from typed-digital | Drafted, then checked by a person |
| form-handwritten | Pre-printed Hindi court form with handwritten entries (order sheets) | Chhattisgarh High Court case records | Drafted, then checked by a person |
| handwritten | Handwritten Hindi, Bengali and Telugu pages (not legal text) | ICDAR 2024 PLHWTR training set (IIIT Hyderabad) | Drafted, then checked; the transcript ships with the dataset |
| english-scan | Scanned English record, for English to Hindi | High Court case records | Drafted, then checked by a person |

All sources are public: the Supreme Court and High Court PDFs are from the
CC-BY-4.0 datasets on AWS Open Data that the app's case-law corpus already uses.

**Not yet in the set: handwritten legal documents in Indian languages** (FIRs, case
diaries, statements, applications). They are what users upload most, and public
sources have almost none: of 1,080 scanned High Court PDFs sampled, the page
labeller found one page with Hindi handwriting. They have to be collected
(lawyers, district court order sheets downloaded by hand) and dropped in as
category `legal-handwritten`. Until then, `form-handwritten` and `handwritten`
are the closest stand-ins, and results on them should not be read as results on
case diaries.

## Gold references

`gold/<id>.json` holds, per item:

- `transcript`: the source-language text of each page (used to score reading)
- `translation`: the reference translation
- `critical`: names, numbers, dates, sections and outcomes that must survive exactly
- `status`: `draft`, `verified` or `official` for transcript and translation

Drafts are written by Claude Opus 5.5 (`draft` command). Only `verified` and
`official` references count in scores that depend on them: reading accuracy is
reported only on verified transcripts. A person verifies drafts in the review page.

Drafting with Claude and judging with Claude can favour Claude-based systems. The
review page counters this for transcripts by highlighting every word where a
second, independent reader (Sarvam) disagrees with the draft. Translations are
judged on meaning and facts rather than wording, which limits phrasing bias, but
differences under about 10% between two Claude systems should be treated as
noise until spot-checked.

## Running it

```bash
# 1. Source material (public data, ~2 GB, gitignored under data/)
python3 -I eval/translation/source_sc_regional.py --out eval/translation/data/sc
python3 -I eval/translation/source_hc_scans.py --out eval/translation/data/hc --courts 22_18 --per-folder 60 --folders-per-court 77 --max-year 2026
python3 -I eval/translation/classify_candidates.py --dir eval/translation/data/hc
# ICDAR pages: pulls a few pages out of each 2-3 GB zip with HTTP range requests
for L in Hindi:10 Bengali:4 Telugu:4; do python3 -I eval/translation/fetch_icdar.py "https://cdn.iiit.ac.in/cdn/ilocr.iiit.ac.in/icdar_2024_hwd/assets/dataset/PLHWTR-1.0/Training-Set/Page_Level_${L%%:*}_Training_Set.zip" eval/translation/data/icdar/${L%%:*} ${L##*:}; done
python3 -I eval/translation/build_set.py

# 2. Gold drafts, then review them in the browser
npm run eval:translate -- draft
node eval/translation/review/server.mjs          # http://localhost:4317

# 3. Run and score systems
npm run eval:translate -- run --system routed
npm run eval:translate -- score --system routed
npm run eval:translate -- report routed prod v2-opus
```

Systems are defined in `harness/systems.mts`:

- `prod`: the old Sarvam pipeline (Sarvam read, Sarvam translate, Claude Haiku 4.5
  structuring with Sonnet 4.6 escalation). Its code was removed on 2026-12-22;
  its scores stay in `results/prod` for comparison and it can no longer be re-run.
- `opus55-vision`, `sonnet55-vision`: production's one-pass vision prompt on a
  current model, with page images instead of a PDF block.
- `v2-opus`, `v2-mixed`, `v2-opus-single`: the proposed pipeline (`harness/v2.mts`):
  two independent readings reconciled against the page, a document glossary,
  translation with the page in view, and a fact check that can only add flags.

Every run calls paid APIs. A full run of the current set costs roughly ₹5 per page
for the one-pass systems and ₹15 to ₹30 per page for v2; `run` prints the cost.
Sarvam Doc AI calls share the production account's 10 requests/minute limit, so
run with `--concurrency 2` or less while users are active.

## Reading the report

| Column | Meaning |
|---|---|
| usable | Items a lawyer could file after fixing only the flagged spans (no unflagged critical error) |
| silent crit | Critical errors the system did not flag. The number that matters most |
| crit facts | Share of critical facts rendered correctly or honestly flagged |
| num recall | Share of the reference's numbers present in the translation (deterministic) |
| err/1k w | Weighted error points (critical 10, major 5, minor 1) per 1,000 reference words |
| CER (verified) | Character error rate of the reading, on verified transcripts only |
| ₹/page | API cost per source page |

Files: `results/<system>/outputs/<id>.json` (what the system produced, its log and
cost) and `results/<system>/scores/<id>.json` (judge annotations).

## Real handwritten documents

`real-handwritten` holds 20 photographs of real handwritten documents found on the open web: police complaints, a village agreement and applications in Hindi (15), Urdu (2), Marathi, Bengali and Tamil. They name real people, so the images live only under `data/web/` (gitignored); `web_picks.json` records where each came from. Never commit or republish them.

These pages have no reference translation. They are scored by [harness/realdocs.mts](harness/realdocs.mts):

1. `read`: Opus 5.5 and Sonnet 5.5 (with high-resolution strips) and Sarvam each transcribe the page.
2. `adjudicate`: Opus 5.5 at xhigh effort sees the page and the three readings under shuffled labels and writes one transcript.
3. A second pass checks that transcript line by line against zoomed strips of the page and fixes it (`data/realdocs/<id>/verify.json` logs each change). Pages a reader cannot verify are marked `unverifiable` and not scored. So far this check was done by Claude, not a person.
4. `facts`: names, dates, numbers, places, sections and the allegation, taken from the checked transcript.
5. `judge`: each system's English is checked fact by fact, and for other errors, by two judges (Opus 5.5 and Sonnet 5.5), against the page and the checked transcript.
6. `pairwise`: blind A/B preference between two systems, both orders, both judges.

```bash
R="node --experimental-strip-types --import ./scripts/ts-test-register.mjs eval/translation/harness/realdocs.mts"
# run each step with: $R read | adjudicate | facts | judge --systems routed,opus55-vision,sonnet55-vision | pairwise | report --systems ...
```

## Page routing

[route_pages.py](route_pages.py) labels every page the way a production router would (Claude Haiku 5.5 on a 1000 px render, about 1,200 input tokens a page): handwriting, image type, legibility. [simulate_routing.py](simulate_routing.py) then combines those labels with each system's judged results to compare "one model for everything" against "easy pages to a cheap model, hard pages to a strong one". A page counts as hard when it has partial or mostly handwritten text, is a photo or degraded, or is less than fully legible.

The routing now ships in [src/lib/translate/run.ts](../../src/lib/translate/run.ts) and [router.ts](../../src/lib/translate/router.ts). The `routed` system calls that production code directly on each item's PDF, so `run --system routed` followed by `score` and `realdocs judge --systems routed,...` measures what users get. One difference from the simulation: production sends pages as PDF pages, not the PNG renders the other vision systems use.
