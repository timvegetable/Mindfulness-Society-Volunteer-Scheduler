-- Destructive local-development/test reset. Never execute against production.
DROP TABLE IF EXISTS schedule_read_parts;
DROP TABLE IF EXISTS schedule_read_manifest;
DROP TABLE IF EXISTS schedule_change_emails;
DROP TABLE IF EXISTS volunteer_changes;
DROP TABLE IF EXISTS calendar_subscriptions;
DROP TABLE IF EXISTS synchronization_artifacts;
DROP TABLE IF EXISTS synchronization_outbox;
DROP TABLE IF EXISTS synchronization_jobs;
DROP TABLE IF EXISTS synchronizations;
DROP TABLE IF EXISTS idempotency;
DROP TABLE IF EXISTS imported_availability;
DROP TABLE IF EXISTS import_mappings;
DROP TABLE IF EXISTS imports;
DROP TABLE IF EXISTS backups;
DROP TABLE IF EXISTS assignments;
DROP TABLE IF EXISTS scheduling_runs;
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS candidate_schedules;
DROP TABLE IF EXISTS availability_exceptions;
DROP TABLE IF EXISTS recurring_availability;
DROP TABLE IF EXISTS users;
DROP TABLE IF EXISTS volunteers;
DROP TABLE IF EXISTS centers;
DROP TABLE IF EXISTS meta;

CREATE TABLE centers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE volunteers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  lifecycle_status TEXT NOT NULL,
  interview_status TEXT NOT NULL,
  readiness_rank INTEGER,
  source TEXT,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE volunteer_changes (
  id TEXT PRIMARY KEY,
  occurred_at TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_email TEXT NOT NULL,
  volunteer_id TEXT NOT NULL REFERENCES volunteers (id),
  volunteer_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('added', 'updated', 'removed')),
  changed_fields TEXT NOT NULL
);
CREATE INDEX volunteer_changes_occurred_at ON volunteer_changes (occurred_at DESC, id DESC);

-- Change emails commit with their publication and are delivered afterwards. Volunteer ids are not foreign keys, so roster edits never block delivery records.
CREATE TABLE schedule_change_emails (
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
CREATE INDEX idx_schedule_change_emails_status ON schedule_change_emails (status, created_at);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  roles TEXT NOT NULL,
  volunteer_id TEXT REFERENCES volunteers (id),
  center_ids TEXT,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE calendar_subscriptions (
  id TEXT PRIMARY KEY,
  volunteer_id TEXT NOT NULL UNIQUE REFERENCES volunteers (id),
  token_hash TEXT UNIQUE,
  token_ciphertext TEXT,
  token_iv TEXT,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (id = volunteer_id),
  CHECK ((enabled = 1 AND token_hash IS NOT NULL AND token_ciphertext IS NOT NULL AND token_iv IS NOT NULL)
    OR (enabled = 0 AND token_hash IS NULL AND token_ciphertext IS NULL AND token_iv IS NULL))
);

CREATE TABLE recurring_availability (
  id TEXT PRIMARY KEY,
  volunteer_id TEXT NOT NULL REFERENCES volunteers (id),
  weekday INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  source TEXT,
  updated_at TEXT
);

CREATE TABLE availability_exceptions (
  id TEXT PRIMARY KEY,
  volunteer_id TEXT NOT NULL REFERENCES volunteers (id),
  date TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('unavailable', 'available')),
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  reason TEXT,
  updated_at TEXT
);

CREATE TABLE candidate_schedules (
  id TEXT PRIMARY KEY,
  center_id TEXT NOT NULL REFERENCES centers (id),
  weekday INTEGER NOT NULL CHECK (weekday BETWEEN 1 AND 5),
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  requested_staff_count INTEGER NOT NULL DEFAULT 1
    CHECK (requested_staff_count BETWEEN 0 AND 2),
  status TEXT NOT NULL
    CHECK (status IN ('candidate', 'confirmed', 'cancelled')),
  created_by TEXT,
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('center', 'univ100')),
  center_id TEXT REFERENCES centers (id),
  title TEXT NOT NULL,
  date TEXT NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  time_zone TEXT NOT NULL,
  required_staff_count INTEGER NOT NULL DEFAULT 1
    CHECK (required_staff_count BETWEEN 0 AND 2),
  status TEXT NOT NULL
    CHECK (status IN ('locked', 'proposed', 'confirmed', 'cancelled')),
  source_candidate_id TEXT REFERENCES candidate_schedules (id),
  created_at TEXT,
  updated_at TEXT
);

CREATE TABLE scheduling_runs (
  id TEXT PRIMARY KEY,
  input_revision INTEGER NOT NULL,
  output_revision INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('staged', 'completed', 'failed')),
  started_at TEXT,
  completed_at TEXT,
  assignment_ids TEXT NOT NULL DEFAULT '[]',
  backup_ids TEXT NOT NULL DEFAULT '[]',
  shortfalls TEXT NOT NULL DEFAULT '[]',
  diagnostic TEXT,
  published_by TEXT
);

CREATE TABLE assignments (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions (id),
  volunteer_id TEXT NOT NULL REFERENCES volunteers (id),
  schedule_revision INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('assigned', 'cancelled')),
  created_at TEXT,
  cancelled_at TEXT,
  cancellation_reason TEXT
);

CREATE TABLE backups (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions (id),
  volunteer_id TEXT NOT NULL REFERENCES volunteers (id),
  schedule_revision INTEGER NOT NULL,
  position INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('available', 'promoted', 'skipped'))
);

CREATE TABLE imports (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('staged', 'completed', 'failed')),
  started_at TEXT,
  completed_at TEXT,
  actor_id TEXT,
  result_id TEXT,
  participant_count INTEGER,
  matched_count INTEGER,
  unmatched TEXT,
  staged_availability TEXT,
  diagnostic TEXT,
  promoted_at TEXT,
  promoted_by TEXT
);

CREATE TABLE import_mappings (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  source_participant_id TEXT,
  source_email TEXT,
  source_name TEXT,
  volunteer_id TEXT NOT NULL REFERENCES volunteers (id),
  created_at TEXT,
  updated_at TEXT,
  updated_by TEXT
);

CREATE TABLE imported_availability (
  id TEXT PRIMARY KEY,
  volunteer_id TEXT NOT NULL REFERENCES volunteers (id),
  source_participant_id TEXT,
  source TEXT,
  weekday INTEGER CHECK (weekday BETWEEN 1 AND 7),
  start_time TEXT,
  end_time TEXT,
  time_zone TEXT,
  imported_at TEXT,
  import_run_id TEXT
);

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE idempotency (
  actor_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  response TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (actor_id, operation, idempotency_key)
);

CREATE INDEX idx_recurring_availability_volunteer
  ON recurring_availability (volunteer_id);

CREATE INDEX idx_availability_exceptions_volunteer
  ON availability_exceptions (volunteer_id, date);

CREATE INDEX idx_sessions_center_date
  ON sessions (center_id, date);

CREATE INDEX idx_assignments_session
  ON assignments (session_id);

CREATE INDEX idx_assignments_volunteer
  ON assignments (volunteer_id);

CREATE INDEX idx_backups_session
  ON backups (session_id);

CREATE INDEX IF NOT EXISTS idx_scheduling_runs_output_revision ON scheduling_runs (output_revision DESC, id DESC);

CREATE INDEX idx_candidate_schedules_center
  ON candidate_schedules (center_id);

CREATE INDEX idx_imported_availability_volunteer
  ON imported_availability (volunteer_id);

CREATE INDEX idx_idempotency_created_at
  ON idempotency (created_at);

CREATE TABLE IF NOT EXISTS synchronizations (
  id TEXT PRIMARY KEY CHECK (id = 'whenIsGood'),
  generation INTEGER NOT NULL,
  check_id TEXT,
  last_attempt_at TEXT,
  last_success_at TEXT,
  effective_change_at TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('never','changed','unchanged','failed')),
  diagnostic TEXT,
  participant_count INTEGER NOT NULL,
  matched_count INTEGER NOT NULL,
  pending_count INTEGER NOT NULL,
  participants TEXT NOT NULL,
  pending TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS synchronization_jobs (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  actor_kind TEXT NOT NULL CHECK(actor_kind IN ('system', 'administrator')),
  operation TEXT NOT NULL,
  intent_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  started_check_id TEXT,
  source_hash TEXT,
  phase TEXT NOT NULL CHECK(phase IN ('fetch','parse','prepare','reconcile','commit','done','failed')),
  version INTEGER NOT NULL DEFAULT 0,
  reconcile_attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  diagnostic TEXT,
  UNIQUE(actor_id, operation, intent_key)
);
CREATE TABLE IF NOT EXISTS synchronization_artifacts (
  job_id TEXT NOT NULL REFERENCES synchronization_jobs(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  part INTEGER NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY(job_id, kind, part)
);
CREATE TABLE IF NOT EXISTS synchronization_outbox (
  job_id TEXT PRIMARY KEY REFERENCES synchronization_jobs(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  phase TEXT NOT NULL,
  last_delivery_attempt_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_synchronization_jobs_created ON synchronization_jobs(created_at);
CREATE INDEX IF NOT EXISTS idx_synchronization_jobs_updated ON synchronization_jobs(updated_at);

-- Additive prepared schedule storage. Never run the destructive schema initializer remotely.
CREATE TABLE IF NOT EXISTS schedule_read_manifest (
  id TEXT PRIMARY KEY CHECK(id='schedule'),
  schema_version INTEGER NOT NULL,
  source_version INTEGER NOT NULL,
  input_revision INTEGER,
  part_count INTEGER NOT NULL CHECK(part_count > 0),
  digest TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS schedule_read_parts (
  part INTEGER PRIMARY KEY,
  body TEXT NOT NULL
);
INSERT OR IGNORE INTO meta(key,value) VALUES ('scheduleViewRevision','0');
CREATE TRIGGER IF NOT EXISTS schedule_read_volunteers_insert AFTER INSERT ON volunteers
BEGIN
  INSERT INTO meta(key,value) VALUES ('scheduleViewRevision','1')
  ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT);
END;
CREATE TRIGGER IF NOT EXISTS schedule_read_volunteers_update AFTER UPDATE ON volunteers
BEGIN
  INSERT INTO meta(key,value) VALUES ('scheduleViewRevision','1')
  ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT);
END;
CREATE TRIGGER IF NOT EXISTS schedule_read_volunteers_delete AFTER DELETE ON volunteers
BEGIN
  INSERT INTO meta(key,value) VALUES ('scheduleViewRevision','1')
  ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT);
END;
CREATE TRIGGER IF NOT EXISTS schedule_read_sessions_insert AFTER INSERT ON sessions
BEGIN
  INSERT INTO meta(key,value) VALUES ('scheduleViewRevision','1')
  ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT);
END;
CREATE TRIGGER IF NOT EXISTS schedule_read_sessions_update AFTER UPDATE ON sessions
BEGIN
  INSERT INTO meta(key,value) VALUES ('scheduleViewRevision','1')
  ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT);
END;
CREATE TRIGGER IF NOT EXISTS schedule_read_sessions_delete AFTER DELETE ON sessions
BEGIN
  INSERT INTO meta(key,value) VALUES ('scheduleViewRevision','1')
  ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT);
END;
CREATE TRIGGER IF NOT EXISTS schedule_read_scheduling_runs_insert AFTER INSERT ON scheduling_runs
BEGIN
  INSERT INTO meta(key,value) VALUES ('scheduleViewRevision','1')
  ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT);
END;
CREATE TRIGGER IF NOT EXISTS schedule_read_scheduling_runs_update AFTER UPDATE ON scheduling_runs
BEGIN
  INSERT INTO meta(key,value) VALUES ('scheduleViewRevision','1')
  ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT);
END;
CREATE TRIGGER IF NOT EXISTS schedule_read_scheduling_runs_delete AFTER DELETE ON scheduling_runs
BEGIN
  INSERT INTO meta(key,value) VALUES ('scheduleViewRevision','1')
  ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT);
END;
CREATE TRIGGER IF NOT EXISTS schedule_read_assignments_insert AFTER INSERT ON assignments
BEGIN
  INSERT INTO meta(key,value) VALUES ('scheduleViewRevision','1')
  ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT);
END;
CREATE TRIGGER IF NOT EXISTS schedule_read_assignments_update AFTER UPDATE ON assignments
BEGIN
  INSERT INTO meta(key,value) VALUES ('scheduleViewRevision','1')
  ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT);
END;
CREATE TRIGGER IF NOT EXISTS schedule_read_assignments_delete AFTER DELETE ON assignments
BEGIN
  INSERT INTO meta(key,value) VALUES ('scheduleViewRevision','1')
  ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT);
END;
CREATE TRIGGER IF NOT EXISTS schedule_read_backups_insert AFTER INSERT ON backups
BEGIN
  INSERT INTO meta(key,value) VALUES ('scheduleViewRevision','1')
  ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT);
END;
CREATE TRIGGER IF NOT EXISTS schedule_read_backups_update AFTER UPDATE ON backups
BEGIN
  INSERT INTO meta(key,value) VALUES ('scheduleViewRevision','1')
  ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT);
END;
CREATE TRIGGER IF NOT EXISTS schedule_read_backups_delete AFTER DELETE ON backups
BEGIN
  INSERT INTO meta(key,value) VALUES ('scheduleViewRevision','1')
  ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT);
END;
