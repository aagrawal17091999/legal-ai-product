-- Migration 039: stored tsvectors for High Court chunks.
--
-- The chunk full-text lane ranks matches with ts_rank, and ts_rank on
-- to_tsvector(chunk_text) re-parses every matching chunk. A broad High Court
-- query ("quashing 498A FIR on settlement") matches ~20k Delhi chunks and
-- took 7.4 s; ranking the same rows from a stored tsvector takes ~0.2 s.
--
-- The tsvectors live in a side table rather than a new case_chunks column:
-- backfilling a column would UPDATE all 1.68M High Court rows, and every
-- such update adds a fresh entry to the 13 GB HNSW index. The side table is
-- insert-only, and a trigger keeps it in step with case_chunks_hc, so the
-- ingest code needs no change. Deleting a chunk cascades.
--
-- The backfill takes ~11 min on prod and is safe to re-run: the trigger is
-- created first, so chunks inserted meanwhile are covered, and the backfill
-- skips rows already present.

CREATE TABLE IF NOT EXISTS case_chunks_hc_tsv (
  chunk_id INTEGER PRIMARY KEY REFERENCES case_chunks_hc (id) ON DELETE CASCADE,
  tsv      TSVECTOR NOT NULL
);

CREATE OR REPLACE FUNCTION case_chunks_hc_tsv_sync() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO case_chunks_hc_tsv (chunk_id, tsv)
  VALUES (NEW.id, to_tsvector('english', NEW.chunk_text))
  ON CONFLICT (chunk_id) DO UPDATE SET tsv = EXCLUDED.tsv;
  RETURN NULL;
END $$;

DROP TRIGGER IF EXISTS case_chunks_hc_tsv_sync ON case_chunks_hc;
CREATE TRIGGER case_chunks_hc_tsv_sync
  AFTER INSERT OR UPDATE OF chunk_text ON case_chunks_hc
  FOR EACH ROW EXECUTE FUNCTION case_chunks_hc_tsv_sync();

INSERT INTO case_chunks_hc_tsv (chunk_id, tsv)
SELECT c.id, to_tsvector('english', c.chunk_text)
  FROM case_chunks_hc c
 WHERE NOT EXISTS (SELECT 1 FROM case_chunks_hc_tsv t WHERE t.chunk_id = c.id)
ON CONFLICT (chunk_id) DO NOTHING;

SET maintenance_work_mem = '1GB';
CREATE INDEX IF NOT EXISTS idx_chunks_hc_tsv ON case_chunks_hc_tsv USING gin (tsv);
ANALYZE case_chunks_hc_tsv;
