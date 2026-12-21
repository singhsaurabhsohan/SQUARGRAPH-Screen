CREATE TABLE IF NOT EXISTS admin_draft_revisions (
  id TEXT PRIMARY KEY, base TEXT NOT NULL, digest TEXT NOT NULL, content TEXT NOT NULL
    CHECK (length(CAST(content AS BLOB)) <= 524288),
  created_at INTEGER NOT NULL, approved_at INTEGER
);
CREATE INDEX IF NOT EXISTS admin_draft_revisions_age ON admin_draft_revisions(created_at);

CREATE TABLE IF NOT EXISTS admin_staged_artwork (
  path TEXT PRIMARY KEY, digest TEXT NOT NULL, data BLOB NOT NULL
    CHECK (length(data) BETWEEN 12 AND 1048576),
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS admin_staged_artwork_expiry ON admin_staged_artwork(expires_at);

CREATE TABLE IF NOT EXISTS admin_draft_artwork (
  revision TEXT NOT NULL REFERENCES admin_draft_revisions(id) ON DELETE CASCADE,
  path TEXT NOT NULL, PRIMARY KEY (revision, path)
);
CREATE INDEX IF NOT EXISTS admin_draft_artwork_path ON admin_draft_artwork(path);

CREATE TABLE IF NOT EXISTS admin_preview_receipts (
  revision TEXT NOT NULL REFERENCES admin_draft_revisions(id) ON DELETE CASCADE,
  session TEXT NOT NULL, digest TEXT NOT NULL, expires_at INTEGER NOT NULL,
  PRIMARY KEY (revision, session)
);
CREATE INDEX IF NOT EXISTS admin_preview_receipts_expiry ON admin_preview_receipts(expires_at);

CREATE TABLE IF NOT EXISTS admin_publications (
  id TEXT PRIMARY KEY, revision TEXT, base TEXT NOT NULL, restore_source TEXT,
  prepared TEXT, created_at INTEGER NOT NULL, completed_at INTEGER, audit_id INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS admin_publications_draft ON admin_publications(revision) WHERE revision IS NOT NULL;

CREATE TABLE IF NOT EXISTS admin_publishing_state (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  current_draft TEXT, active_publish TEXT, last_live TEXT, previous_live TEXT
);
INSERT OR IGNORE INTO admin_publishing_state(singleton) VALUES (1);
