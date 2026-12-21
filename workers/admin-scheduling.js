import { auditEntry, normaliseEmail, scheduledActor, writeAudit } from './admin-access.js';
import { analyticsDay, purgeAnalytics } from './analytics.js';
import { digest, nowSeconds, problem, purgeDrafts, revision, state } from './admin-drafts.js';
import { liveHead, managedFingerprint } from './admin-github.js';
import { publish, reconcileScheduledPublication } from './admin-release.js';
import { pendingSchedule, schedulerReady } from './admin-schedule-store.js';
import { scheduledTime } from '../assets/js/admin-schedule-time.js';

export const publishingCron = '*/5 * * * *';
const tick = 300;
const leaseDuration = 16 * 60;
const maxReleaseAttempts = 3;
const maxEmailAttempts = 3;
const emailWindow = 23 * 3600;
const historyAge = 90 * 86400;

const scheduleAudit = (env, actor, action, id, outcome = 'completed') =>
  auditEntry(env, actor, action, { kind: 'schedule', value: id }, outcome);

export async function scheduleStatus(db) {
  if (!await schedulerReady(db)) return { available: false, paused: false, pending: null, history: [] };
  const [settings, jobs] = await Promise.all([
    db.prepare('SELECT paused FROM admin_scheduler_state WHERE singleton = 1').first(),
    db.prepare(`SELECT id, revision, due_at AS dueAt, status, finished_at AS finishedAt, commit_sha AS "commit",
        email_status AS emailStatus, email_attempts AS emailAttempts,
        CASE WHEN ${pendingSchedule} THEN 1 ELSE 0 END AS active
      FROM admin_scheduled_publications ORDER BY active DESC, created_at DESC, id LIMIT 8`).all(),
  ]);
  return { available: true, paused: Boolean(settings.paused), pending: jobs.results.find(row => row.active) ?? null,
    history: jobs.results.filter(row => !row.active) };
}

async function enqueue(env, actor, input) {
  const db = env.VIEWERS;
  const due = scheduledTime(input.dueAt, nowSeconds());
  if (!due) throw problem('Choose a time between 10 minutes and 60 days ahead.');
  const row = await revision(db, input.revision);
  if (!row?.approved_at || row.id !== (await state(db)).current_draft || await digest(row.content) !== row.digest) {
    throw problem('Preview and approve the current revision before scheduling it.', 409);
  }
  const base = await liveHead(env);
  const managed = await managedFingerprint(env, row.base);
  if (base !== row.base && await managedFingerprint(env, base) !== managed) {
    throw problem('Live content changed. Rebase, preview, and approve it again.', 409);
  }
  const id = crypto.randomUUID();
  const now = nowSeconds();
  if (!scheduledTime(due, now)) throw problem('Choose a time between 10 minutes and 60 days ahead.');
  const record = await scheduleAudit(env, actor, 'schedule.create', id);
  const results = await db.batch([
    db.prepare(`INSERT INTO admin_scheduled_publications
        (id, revision, digest, base, managed, due_at, created_at, status, next_run)
      SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', ?
      FROM admin_publishing_state
      WHERE singleton = 1 AND active_publish IS NULL AND current_draft = ?
        AND EXISTS (SELECT 1 FROM admin_draft_revisions WHERE id = ? AND digest = ? AND approved_at IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM admin_scheduled_publications WHERE ${pendingSchedule})
      RETURNING id`)
      .bind(id, row.id, row.digest, base, managed, due, now, due, row.id, row.id, row.digest),
    writeAudit(db, record, 'change'),
  ]);
  if (!results[0].results.length) throw problem('Only one pending schedule is allowed. Refresh Publishing and try again.', 409);
}

async function setPause(env, actor, paused) {
  if (typeof paused !== 'boolean') throw problem('Choose whether to pause scheduled publishing.');
  const db = env.VIEWERS;
  const record = await scheduleAudit(env, actor, paused ? 'schedule.pause' : 'schedule.resume', 'settings');
  await db.batch([
    db.prepare('UPDATE admin_scheduler_state SET paused = ? WHERE singleton = 1 AND paused <> ?')
      .bind(Number(paused), Number(paused)),
    writeAudit(db, record, 'change'),
  ]);
}

async function finish(env, claim, status, commit = null, actor = scheduledActor) {
  const db = env.VIEWERS;
  const email = status === 'needs_review' || status === 'failed' ? 'pending' : null;
  const now = nowSeconds();
  const record = await scheduleAudit(env, actor, `schedule.${status}`, claim.id, email ? 'failed' : 'completed');
  const written = "EXISTS (SELECT 1 FROM admin_scheduled_publications WHERE id = ? AND lease = ? AND status = ?)";
  await db.batch([
    db.prepare(`UPDATE admin_scheduled_publications
      SET status = ?, finished_at = ?, commit_sha = ?, email_status = ?, email_next_run = ?
      WHERE id = ? AND lease = ? AND status = 'running'`)
      .bind(status, now, commit, email, email ? now : null, claim.id, claim.lease),
    writeAudit(db, record, 'change'),
    ...(status === 'needs_review' ? [
      db.prepare(`UPDATE admin_draft_revisions SET approved_at = NULL WHERE id = ? AND ${written}`)
        .bind(claim.revision, claim.id, claim.lease, status),
      db.prepare(`DELETE FROM admin_preview_receipts WHERE revision = ? AND ${written}`)
        .bind(claim.revision, claim.id, claim.lease, status),
    ] : []),
    ...(status === 'cancelled' || status === 'failed' ? [
      db.prepare(`UPDATE admin_draft_revisions SET approved_at = NULL WHERE id = ? AND ${written}
        AND id IS NOT (SELECT current_draft FROM admin_publishing_state WHERE singleton = 1)
        AND NOT EXISTS (SELECT 1 FROM admin_publications AS job
          JOIN admin_publishing_state AS publishing ON publishing.active_publish = job.id
          WHERE job.revision = admin_draft_revisions.id)`)
        .bind(claim.revision, claim.id, claim.lease, status),
    ] : []),
  ]);
}

async function releaseClaim(env, claim, paused = false, actor = scheduledActor) {
  const db = env.VIEWERS;
  const action = actor === scheduledActor ? paused ? 'schedule.held' : 'schedule.retry' : 'schedule.cancel';
  const record = await scheduleAudit(env, actor, action, claim.id, paused ? 'completed' : 'failed');
  await db.batch([
    db.prepare(`UPDATE admin_scheduled_publications SET status = 'pending', lease = NULL, lease_until = NULL,
      next_run = ?, attempts = attempts - ? WHERE id = ? AND lease = ? AND status = 'running'`)
      .bind(nowSeconds() + tick, Number(paused), claim.id, claim.lease),
    writeAudit(db, record, 'change'),
  ]);
}

async function cancel(env, actor, id) {
  const db = env.VIEWERS;
  const now = nowSeconds();
  // The same lease used by cron excludes a ref update while cancellation
  // checks whether a previous attempt has already reached GitHub.
  const claim = await db.prepare(`UPDATE admin_scheduled_publications SET status = 'running', lease = ?, lease_until = ?
    WHERE id = ? AND ${pendingSchedule} AND (lease_until IS NULL OR lease_until <= ?) RETURNING *`)
    .bind(crypto.randomUUID(), now + leaseDuration, id, now).first();
  if (!claim) throw problem('This schedule finished or is currently running. Refresh Publishing.', 409);
  let commit;
  try { commit = await reconcileScheduledPublication(env, claim, true); }
  catch (error) { await releaseClaim(env, claim, false, actor); throw error; }
  await finish(env, claim, commit ? 'published' : 'cancelled', commit, commit ? scheduledActor : actor);
}

export async function updateSchedule(env, actor, route, input) {
  if (!await schedulerReady(env.VIEWERS)) throw problem('Apply migration 0005 to enable scheduled publishing.', 503);
  if (route === 'schedule') await enqueue(env, actor, input);
  else if (route === 'schedule/cancel') await cancel(env, actor, input.id ?? '');
  else if (route === 'schedule/pause') await setPause(env, actor, input.paused);
  else throw problem('Schedule action unavailable.', 404);
  return scheduleStatus(env.VIEWERS);
}

export async function runDueSchedule(env, now = nowSeconds()) {
  const db = env.VIEWERS;
  const claim = await db.prepare(`UPDATE admin_scheduled_publications
    SET status = 'running', lease = ?, lease_until = ?, attempts = attempts + 1
    WHERE id = (SELECT id FROM admin_scheduled_publications
      WHERE ${pendingSchedule} AND due_at <= ? AND next_run <= ? AND (lease_until IS NULL OR lease_until <= ?)
      ORDER BY due_at LIMIT 1)
      AND (SELECT paused FROM admin_scheduler_state WHERE singleton = 1) = 0 RETURNING *`)
    .bind(crypto.randomUUID(), now + leaseDuration, now, now, now).first();
  if (!claim) return false;

  let published;
  try {
    if (claim.attempts <= maxReleaseAttempts) {
      published = await publish(env, scheduledActor, { revision: claim.revision }, false, claim);
    }
  } catch (error) {
    if (error.scheduleOutcome === 'paused') {
      await releaseClaim(env, claim, true);
      return true;
    }
    if (error.scheduleOutcome === 'needs_review') {
      await finish(env, claim, 'needs_review');
      return true;
    }
    if (claim.attempts < maxReleaseAttempts) {
      await releaseClaim(env, claim);
      return true;
    }
  }
  // A timeout can lose the response after the ref already moved. Reconcile
  // before recording a failure or freeing a recoverable publication.
  const commit = published?.commit ?? await reconcileScheduledPublication(env, claim).catch(() => null);
  await finish(env, claim, commit ? 'published' : 'failed', commit);
  return true;
}

export async function sendScheduleEmail(env, now = nowSeconds()) {
  const db = env.VIEWERS;
  await db.prepare(`UPDATE admin_scheduled_publications SET email_status = 'failed', email_lease = NULL, email_lease_until = NULL
    WHERE email_status = 'pending' AND (email_lease_until IS NULL OR email_lease_until <= ?)
      AND (email_attempts >= ? OR email_first_at <= ?)`)
    .bind(now, maxEmailAttempts, now - emailWindow).run();
  const claim = await db.prepare(`UPDATE admin_scheduled_publications SET
      email_lease = ?, email_lease_until = ?, email_attempts = email_attempts + 1,
      email_first_at = COALESCE(email_first_at, ?)
    WHERE id = (SELECT id FROM admin_scheduled_publications
      WHERE email_status = 'pending' AND email_next_run <= ? AND email_attempts < ?
        AND (email_first_at IS NULL OR email_first_at > ?) AND (email_lease_until IS NULL OR email_lease_until <= ?)
      ORDER BY email_next_run, id LIMIT 1) RETURNING id, status, email_attempts, email_lease`)
    .bind(crypto.randomUUID(), now + leaseDuration, now, now, maxEmailAttempts, now - emailWindow, now).first();
  if (!claim) return;
  let sent = false;
  const owner = normaliseEmail(env.ADMIN_EMAIL);
  try {
    if (owner && env.RESEND_API_KEY) {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json',
          'Idempotency-Key': `varta-schedule-${claim.id}` },
        body: JSON.stringify({
          from: env.MAIL_FROM || 'VARTA Admin <onboarding@resend.dev>', to: [owner],
          subject: claim.status === 'needs_review' ? 'VARTA scheduled publication needs review' : 'VARTA scheduled publication could not finish',
          text: 'Open Publishing to review the status of a scheduled VARTA publication.\n\nhttps://watch.squargraph.com/admin/',
        }),
      });
      sent = response.ok;
    }
  } catch {}
  const status = sent ? 'sent' : claim.email_attempts >= maxEmailAttempts ? 'failed' : 'pending';
  const record = await scheduleAudit(env, scheduledActor, 'schedule.email', claim.id, sent ? 'completed' : 'failed');
  await db.batch([
    db.prepare(`UPDATE admin_scheduled_publications SET email_status = ?, email_next_run = ?,
      email_lease = NULL, email_lease_until = NULL WHERE id = ? AND email_lease = ? AND email_status = 'pending'`)
      .bind(status, status === 'pending' ? now + tick : null, claim.id, claim.email_lease),
    writeAudit(db, record, 'change'),
  ]);
}

export async function runPublishingCron(controller, env) {
  const db = env.VIEWERS;
  const date = analyticsDay(Math.floor(controller.scheduledTime / 1000));
  const maintenance = () => Promise.all([
    purgeAnalytics(db, controller.scheduledTime), purgeDrafts(env, Math.floor(controller.scheduledTime / 1000)),
  ]);
  if (!await schedulerReady(db)) {
    if ((Math.floor(controller.scheduledTime / 1000) + 19800) % 86400 < tick) await maintenance();
    return;
  }
  if (await runDueSchedule(env)) return;
  const settings = await db.prepare('SELECT cleanup_day FROM admin_scheduler_state WHERE singleton = 1').first();
  if (settings.cleanup_day == null || settings.cleanup_day < date) {
    await maintenance();
    await db.batch([
      db.prepare('DELETE FROM admin_scheduled_publications WHERE finished_at < ?').bind(nowSeconds() - historyAge),
      db.prepare('UPDATE admin_scheduler_state SET cleanup_day = ? WHERE singleton = 1').bind(date),
    ]);
    return;
  }
  await sendScheduleEmail(env);
}
