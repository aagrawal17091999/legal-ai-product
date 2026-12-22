/**
 * scan_documents runs a model-supplied regex in Postgres, so its statement
 * timeout has to really apply. `SET LOCAL` outside a transaction is ignored
 * with a warning, which is how it went unenforced before; these tests check the
 * timeout fires, comes back as a tool error, and does not outlive the scan on
 * the pooled connection (pgbouncer runs in transaction mode, so a leaked
 * setting would reach other clients).
 *
 * Needs a real Postgres, like turnRunner.test.ts, so it self-skips unless
 * TEST_DATABASE_URL is set:
 *
 *   createdb nyaya_turn_test
 *   TEST_DATABASE_URL=postgresql://$USER@localhost:5432/nyaya_turn_test npm test
 */
import { test, before, after, mock } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";

const TEST_DB = process.env.TEST_DATABASE_URL;
const skip = TEST_DB ? false : "set TEST_DATABASE_URL to run scan timeout tests";

const SLOW_WS = "00000000-0000-0000-0000-00000000a001";
const FAST_WS = "00000000-0000-0000-0000-00000000a002";
const TIMEOUT_MS = 50;

let pool: Pool;
let tools: typeof import("../docAgentTools");
/** The connection's statement_timeout before any scan, to compare against. */
let baseline: string;

const SCHEMA = `
DROP TABLE IF EXISTS document_chunks;
DROP TABLE IF EXISTS workspace_documents;
CREATE TABLE workspace_documents (id UUID PRIMARY KEY, workspace_id UUID NOT NULL, filename TEXT NOT NULL);
CREATE TABLE document_chunks (
  id SERIAL PRIMARY KEY, workspace_id UUID NOT NULL, document_id UUID NOT NULL,
  page_no INTEGER, chunk_index INTEGER NOT NULL, chunk_text TEXT NOT NULL);
`;

before(async () => {
  if (!TEST_DB) return;
  // One connection, so the follow-up checks run on the same backend the scan used.
  pool = new Pool({ connectionString: TEST_DB, max: 1 });
  await pool.query(SCHEMA);
  await pool.query(
    `INSERT INTO workspace_documents VALUES
       ('00000000-0000-0000-0000-00000000d001', $1, 'big.pdf'),
       ('00000000-0000-0000-0000-00000000d002', $2, 'order.pdf')`,
    [SLOW_WS, FAST_WS]
  );
  // ~100 MB of text in the slow workspace: far more than a regex can scan in 50 ms.
  await pool.query(
    `INSERT INTO document_chunks (workspace_id, document_id, page_no, chunk_index, chunk_text)
     SELECT $1, '00000000-0000-0000-0000-00000000d001', g / 10, g, repeat(md5(g::text), 64)
       FROM generate_series(1, 50000) g`,
    [SLOW_WS]
  );
  await pool.query(
    `INSERT INTO document_chunks (workspace_id, document_id, page_no, chunk_index, chunk_text)
     VALUES ($1, '00000000-0000-0000-0000-00000000d002', 1, 0, 'The show cause notice was served on 4 May.')`,
    [FAST_WS]
  );
  // So the small workspace's scan reads its one row, not the slow workspace's 50k.
  await pool.query("CREATE INDEX ON document_chunks (workspace_id); ANALYZE document_chunks;");

  process.env.DOC_AGENT_SCAN_TIMEOUT_MS = String(TIMEOUT_MS);
  mock.module("@/lib/db", { defaultExport: pool, namedExports: {} });
  mock.module("@/lib/error-logger", { namedExports: { logError: () => {} } });
  mock.module("@/lib/docchat/retrieve", {
    namedExports: { retrieveWorkspaceChunks: async () => [] },
  });
  baseline = (await pool.query("SHOW statement_timeout")).rows[0].statement_timeout;
  tools = await import("../docAgentTools");
});

after(async () => {
  if (!pool) return;
  await pool.query("DROP TABLE IF EXISTS document_chunks; DROP TABLE IF EXISTS workspace_documents;");
  await pool.end();
});

function ctx(workspaceId: string) {
  return { workspaceId, registry: new tools.ChunkRegistry() };
}

test("a scan that runs past the timeout is cancelled and returned as a tool error", { skip }, async () => {
  const started = Date.now();
  const { text, record } = await tools.executeDocTool(ctx(SLOW_WS), "scan_documents", {
    pattern: "(a|b|c)+z9z9z9",
  });
  const elapsed = Date.now() - started;

  assert.match(text, /could not be run/);
  assert.match(text, /statement timeout/);
  assert.equal(record.status, "success", "a timeout is a recoverable tool result, not a tool failure");
  assert.ok(elapsed < 5_000, `scan should stop near ${TIMEOUT_MS} ms, took ${elapsed} ms`);
});

test("the timeout does not leak onto the pooled connection", { skip }, async () => {
  await tools.executeDocTool(ctx(SLOW_WS), "scan_documents", { pattern: "(a|b|c)+z9z9z9" });

  // Same backend (max: 1). A rolled-back transaction leaves the setting at its
  // default, and the connection is usable rather than stuck in an aborted transaction.
  const { rows } = await pool.query("SHOW statement_timeout");
  assert.equal(rows[0].statement_timeout, baseline);
  const tx = await pool.query("SELECT now() = statement_timestamp() AS fresh");
  assert.equal(tx.rows[0].fresh, true, "no transaction should be left open");
});

test("a normal scan still returns its matches and commits cleanly", { skip }, async () => {
  const { text, record } = await tools.executeDocTool(ctx(FAST_WS), "scan_documents", {
    pattern: "show cause",
  });
  assert.equal(record.status, "success");
  assert.match(text, /1 passage\(s\) match/);
  assert.match(text, /show cause notice/);

  const { rows } = await pool.query("SHOW statement_timeout");
  assert.equal(rows[0].statement_timeout, baseline);
});

test("an invalid pattern is still returned as guidance", { skip }, async () => {
  const { text } = await tools.executeDocTool(ctx(FAST_WS), "scan_documents", { pattern: "(" });
  assert.match(text, /could not be run/);
  const { rows } = await pool.query("SELECT 1 AS ok");
  assert.equal(rows[0].ok, 1);
});
