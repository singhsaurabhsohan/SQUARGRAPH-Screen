export const pendingSchedule = "status IN ('pending', 'running')";
export const scheduleInProgress = `EXISTS (SELECT 1 FROM admin_scheduled_publications WHERE ${pendingSchedule})`;
export const activeScheduleLease = `status = 'running' AND id = ? AND lease = ? AND lease_until > ?
  AND (SELECT paused FROM admin_scheduler_state WHERE singleton = 1) = 0`;

export async function schedulerReady(db) {
  return Boolean(await db?.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'admin_scheduler_state'"
  ).first());
}

export function hasScheduleLease(db, claim, now) {
  return db.prepare(`SELECT id FROM admin_scheduled_publications WHERE ${activeScheduleLease}`)
    .bind(claim.id, claim.lease, now).first();
}
