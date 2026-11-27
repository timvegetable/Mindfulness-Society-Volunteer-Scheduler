-- Additive migration: lets the list of published schedule revisions page newest first without scanning every run.
CREATE INDEX IF NOT EXISTS idx_scheduling_runs_output_revision ON scheduling_runs (output_revision DESC, id DESC);
