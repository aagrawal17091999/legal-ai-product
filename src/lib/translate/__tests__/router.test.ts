import { test } from "node:test";
import assert from "node:assert";
import { parseLabel, routeFor, groupRuns, type RoutedPage } from "../router";
import { collectGlossary } from "../translate";

const clean = { handwriting: "none", image: "digital", legibility: "good" } as const;

test("a clean digital page is easy", () => {
  assert.strictEqual(routeFor(clean), "easy");
});

test("signatures and stamps alone keep a page easy", () => {
  assert.strictEqual(routeFor({ ...clean, handwriting: "annotations", image: "clean_scan" }), "easy");
});

test("handwritten body text, photos, degraded scans and weak legibility are hard", () => {
  assert.strictEqual(routeFor({ ...clean, handwriting: "partial" }), "hard");
  assert.strictEqual(routeFor({ ...clean, handwriting: "mostly" }), "hard");
  assert.strictEqual(routeFor({ ...clean, image: "photo" }), "hard");
  assert.strictEqual(routeFor({ ...clean, image: "degraded" }), "hard");
  assert.strictEqual(routeFor({ ...clean, legibility: "fair" }), "hard");
});

test("a page the router could not label goes to the strong model", () => {
  assert.strictEqual(routeFor(null), "hard");
});

test("router replies parse only with known values", () => {
  assert.deepStrictEqual(
    parseLabel('Sure:\n{"handwriting":"mostly","image":"photo","legibility":"fair"}'),
    { handwriting: "mostly", image: "photo", legibility: "fair" }
  );
  assert.strictEqual(parseLabel('{"handwriting":"lots","image":"photo","legibility":"fair"}'), null);
  assert.strictEqual(parseLabel("no json here"), null);
  assert.strictEqual(parseLabel('{"handwriting":'), null);
});

const page = (p: number, route: "easy" | "hard"): RoutedPage => ({ page: p, label: null, route });

test("consecutive pages on one route become one call", () => {
  assert.deepStrictEqual(
    groupRuns([page(10, "easy"), page(11, "easy"), page(12, "hard"), page(13, "hard"), page(14, "easy")]),
    [
      { route: "easy", pageStart: 10, pageEnd: 11 },
      { route: "hard", pageStart: 12, pageEnd: 13 },
      { route: "easy", pageStart: 14, pageEnd: 14 },
    ]
  );
});

test("a single image is one run with no page range", () => {
  assert.deepStrictEqual(groupRuns([{ page: null, label: null, route: "hard" }]), [
    { route: "hard", pageStart: null, pageEnd: null },
  ]);
});

test("the glossary keeps the first spelling and skips junk", () => {
  const g = collectGlossary([
    { names: [{ source: "रमेश कुमार", english: "Ramesh Kumar" }, { source: "नौबस्ता", english: "Naubasta" }] },
    null,
    { names: "not a list" },
    { names: [{ source: "रमेश कुमार", english: "Ramesh Kumaar" }, { source: "", english: "x" }, 7] },
  ]);
  assert.deepStrictEqual(g, [
    { source: "रमेश कुमार", english: "Ramesh Kumar" },
    { source: "नौबस्ता", english: "Naubasta" },
  ]);
});
