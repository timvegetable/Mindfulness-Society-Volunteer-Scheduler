-- Additive migration for the schedule change email outbox. Existing data is preserved.
CREATE TABLE IF NOT EXISTS schedule_change_emails (
  schedule_revision INTEGER NOT NULL,
  volunteer_id TEXT NOT NULL,
  volunteer_name TEXT NOT NULL,
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_attempt_at TEXT,
  PRIMARY KEY (schedule_revision, volunteer_id)
);
CREATE INDEX IF NOT EXISTS idx_schedule_change_emails_status ON schedule_change_emails (status, created_at);
