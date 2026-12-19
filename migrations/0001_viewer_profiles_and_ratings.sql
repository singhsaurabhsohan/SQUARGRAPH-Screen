-- Additive on the existing varta-viewers database. Safe to apply more than once.
CREATE TABLE IF NOT EXISTS viewer_profiles (
  user_id TEXT NOT NULL,
  id TEXT NOT NULL,
  slot INTEGER NOT NULL CHECK (slot BETWEEN 0 AND 3),
  nickname TEXT NOT NULL,
  avatar TEXT NOT NULL,
  age_limit TEXT,
  autoplay INTEGER NOT NULL DEFAULT 1,
  pin_salt TEXT,
  pin_hash TEXT,
  pin_failures INTEGER NOT NULL DEFAULT 0,
  pin_locked_until INTEGER NOT NULL DEFAULT 0,
  reset_nonce TEXT,
  reset_failures INTEGER NOT NULL DEFAULT 0,
  library TEXT NOT NULL DEFAULT '{}',
  revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, id),
  UNIQUE (user_id, slot),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS viewer_votes (
  user_id TEXT NOT NULL,
  title_key TEXT NOT NULL,
  vote INTEGER NOT NULL CHECK (vote IN (-1, 1)),
  PRIMARY KEY (user_id, title_key),
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS viewer_vote_totals (
  title_key TEXT PRIMARY KEY,
  thumbs_up INTEGER NOT NULL DEFAULT 0,
  thumbs_down INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS viewer_vote_limits (
  user_id TEXT PRIMARY KEY,
  minute INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TRIGGER IF NOT EXISTS viewer_vote_insert AFTER INSERT ON viewer_votes
BEGIN
  INSERT INTO viewer_vote_totals (title_key, thumbs_up, thumbs_down)
  VALUES (NEW.title_key, NEW.vote = 1, NEW.vote = -1)
  ON CONFLICT(title_key) DO UPDATE SET
    thumbs_up = thumbs_up + excluded.thumbs_up,
    thumbs_down = thumbs_down + excluded.thumbs_down;
END;

CREATE TRIGGER IF NOT EXISTS viewer_vote_update AFTER UPDATE OF vote ON viewer_votes
BEGIN
  UPDATE viewer_vote_totals SET
    thumbs_up = thumbs_up + (NEW.vote = 1) - (OLD.vote = 1),
    thumbs_down = thumbs_down + (NEW.vote = -1) - (OLD.vote = -1)
  WHERE title_key = NEW.title_key;
END;

CREATE TRIGGER IF NOT EXISTS viewer_vote_delete AFTER DELETE ON viewer_votes
BEGIN
  UPDATE viewer_vote_totals SET
    thumbs_up = thumbs_up - (OLD.vote = 1),
    thumbs_down = thumbs_down - (OLD.vote = -1)
  WHERE title_key = OLD.title_key;
  DELETE FROM viewer_vote_totals WHERE title_key = OLD.title_key AND thumbs_up = 0 AND thumbs_down = 0;
END;
