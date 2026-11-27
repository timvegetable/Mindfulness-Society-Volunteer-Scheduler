-- Additive migration recording which administrator published each schedule revision.
-- Existing revisions keep a NULL publisher. Run this once: SQLite has no ADD COLUMN IF NOT EXISTS.
ALTER TABLE scheduling_runs ADD COLUMN published_by TEXT;
