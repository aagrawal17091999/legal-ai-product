#!/usr/bin/env node
/**
 * Local review page for the translation test set's gold references.
 *
 *   node eval/translation/review/server.mjs        then open http://localhost:4317
 *
 * Shows each item's page images beside its draft transcript and translation,
 * highlights where the draft reading disagrees with Sarvam's independent reading,
 * and saves corrections straight into eval/translation/gold/<id>.json. Marking a
 * part "verified" is what lets the scorer use it. Binds to 127.0.0.1 only.
 */

import http from "node:http";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve, dirname, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PORT) || 4317;

const read = (p) => JSON.parse(readFileSync(p, "utf-8"));
const setItems = () => read(join(HERE, "set.json")).items;
const goldPath = (id) => join(HERE, "gold", `${id}.json`);

function send(res, code, body, type = "application/json") {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function safeId(id) {
  if (!/^[\w.-]+$/.test(id)) throw new Error("bad id");
  return id;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    if (req.method === "GET" && url.pathname === "/") {
      return send(res, 200, readFileSync(join(HERE, "review", "index.html")), "text/html; charset=utf-8");
    }
    if (req.method === "GET" && url.pathname === "/api/items") {
      const items = setItems().map((it) => {
        const g = existsSync(goldPath(it.id)) ? read(goldPath(it.id)) : null;
        return { ...it, status: g?.status ?? null };
      });
      return send(res, 200, items);
    }
    let m = url.pathname.match(/^\/api\/item\/([\w.-]+)$/);
    if (m && req.method === "GET") {
      const id = safeId(m[1]);
      const item = setItems().find((i) => i.id === id);
      const gold = existsSync(goldPath(id)) ? read(goldPath(id)) : null;
      const altPath = join(HERE, "data", "alt", `${id}.sarvam.json`);
      const alt = existsSync(altPath) ? read(altPath) : null;
      return send(res, 200, { item, gold, alt });
    }
    if (m && req.method === "POST") {
      const id = safeId(m[1]);
      let body = "";
      for await (const chunk of req) body += chunk;
      const incoming = JSON.parse(body);
      const prev = existsSync(goldPath(id)) ? read(goldPath(id)) : { id };
      const next = {
        ...prev,
        transcript: incoming.transcript ?? prev.transcript,
        translation: incoming.translation ?? prev.translation,
        critical: incoming.critical ?? prev.critical,
        status: { ...prev.status, ...(incoming.status ?? {}) },
        reviewer: incoming.reviewer || prev.reviewer,
        updated_at: new Date().toISOString(),
      };
      writeFileSync(goldPath(id), JSON.stringify(next, null, 2) + "\n");
      return send(res, 200, { ok: true, status: next.status });
    }
    m = url.pathname.match(/^\/img\/([\w.-]+)\/(p\d+\.png)$/);
    if (m && req.method === "GET") {
      const p = normalize(join(HERE, "data", "items", safeId(m[1]), m[2]));
      if (!p.startsWith(join(HERE, "data", "items")) || !existsSync(p)) return send(res, 404, "not found", "text/plain");
      return send(res, 200, readFileSync(p), "image/png");
    }
    send(res, 404, "not found", "text/plain");
  } catch (e) {
    send(res, 500, { error: String(e?.message ?? e) });
  }
});

server.listen(PORT, "127.0.0.1", () => console.log(`review page: http://localhost:${PORT}`));
