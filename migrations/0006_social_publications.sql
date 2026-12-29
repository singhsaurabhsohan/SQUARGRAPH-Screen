CREATE TABLE IF NOT EXISTS admin_social_posts (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes BETWEEN 12 AND 52428800),
  details TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_social_targets (
  post_id TEXT NOT NULL REFERENCES admin_social_posts(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('youtube', 'instagram', 'facebook')),
  status TEXT NOT NULL CHECK (status IN ('waiting', 'uploading', 'processing', 'finishing', 'submitted', 'failed', 'review')),
  updated_at INTEGER NOT NULL,
  container_id TEXT,
  remote_id TEXT,
  link TEXT,
  note TEXT,
  PRIMARY KEY (post_id, platform)
);

CREATE INDEX IF NOT EXISTS admin_social_target_status ON admin_social_targets(status, updated_at);
CREATE INDEX IF NOT EXISTS admin_social_post_created ON admin_social_posts(created_at);
