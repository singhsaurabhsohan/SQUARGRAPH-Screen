-- Per-title totals and anonymous write quotas. IST days are integer day numbers.
CREATE TABLE IF NOT EXISTS analytics_daily (
  day INTEGER NOT NULL,
  video_id TEXT NOT NULL,
  views INTEGER NOT NULL,
  watch_seconds INTEGER NOT NULL,
  PRIMARY KEY (day, video_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS analytics_write_budget (
  day INTEGER NOT NULL,
  scope TEXT NOT NULL,
  batches INTEGER NOT NULL,
  PRIMARY KEY (day, scope)
) WITHOUT ROWID;

CREATE VIEW IF NOT EXISTS analytics_capture AS
  SELECT day, video_id, views, watch_seconds FROM analytics_daily WHERE 0;

-- Each accepted batch writes three rows. Allow up to 19,500 ingestion row
-- writes a day, with a separate 750-batch ceiling for every title.
CREATE TRIGGER IF NOT EXISTS analytics_capture_batch
INSTEAD OF INSERT ON analytics_capture
WHEN COALESCE((SELECT batches FROM analytics_write_budget WHERE day = NEW.day AND scope = '*'), 0) < 6500
 AND COALESCE((SELECT batches FROM analytics_write_budget WHERE day = NEW.day AND scope = NEW.video_id), 0) < 750
BEGIN
  INSERT INTO analytics_write_budget (day, scope, batches)
  VALUES (NEW.day, '*', 1), (NEW.day, NEW.video_id, 1)
  ON CONFLICT (day, scope) DO UPDATE SET batches = batches + 1;

  INSERT INTO analytics_daily (day, video_id, views, watch_seconds)
  VALUES (NEW.day, NEW.video_id, NEW.views, NEW.watch_seconds)
  ON CONFLICT (day, video_id) DO UPDATE SET
    views = views + excluded.views, watch_seconds = watch_seconds + excluded.watch_seconds;
END;
