CREATE TABLE IF NOT EXISTS admin_scheduler_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  cleanup_day INTEGER
);
INSERT OR IGNORE INTO admin_scheduler_state(singleton) VALUES (1);

CREATE TABLE IF NOT EXISTS admin_scheduled_publications (
  id TEXT PRIMARY KEY,
  revision TEXT NOT NULL,
  digest TEXT NOT NULL,
  base TEXT NOT NULL,
  managed TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'published', 'cancelled', 'needs_review', 'failed')),
  next_run INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease TEXT,
  lease_until INTEGER,
  finished_at INTEGER,
  commit_sha TEXT,
  email_status TEXT CHECK (email_status IN ('pending', 'sent', 'failed')),
  email_attempts INTEGER NOT NULL DEFAULT 0,
  email_first_at INTEGER,
  email_next_run INTEGER,
  email_lease TEXT,
  email_lease_until INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS admin_schedule_single
  ON admin_scheduled_publications ((1)) WHERE status IN ('pending', 'running');
CREATE INDEX IF NOT EXISTS admin_schedule_email
  ON admin_scheduled_publications(email_next_run, email_lease_until) WHERE email_status = 'pending';
CREATE INDEX IF NOT EXISTS admin_schedule_history
  ON admin_scheduled_publications(finished_at);
