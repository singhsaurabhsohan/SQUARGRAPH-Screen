-- Additive and idempotent. The Owner is configured by ADMIN_EMAIL.
CREATE TABLE IF NOT EXISTS admin_editors (
  email_hash TEXT PRIMARY KEY,
  email_mask TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  added_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('requested', 'completed', 'failed')),
  actor_mask TEXT NOT NULL,
  actor_hash TEXT NOT NULL,
  target_mask TEXT,
  target_hash TEXT
);

CREATE INDEX IF NOT EXISTS admin_audit_expiry ON admin_audit(expires_at);

CREATE TABLE IF NOT EXISTS admin_auth_limits (
  scope TEXT PRIMARY KEY,
  window INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);
