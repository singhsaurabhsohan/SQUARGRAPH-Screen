import { Buffer } from 'node:buffer';
import { auditEntry, pruneAudit, writeAudit } from './admin-access.js';
import { CATALOGUE_PATH, CONFIG_PATH, containsCommit, gh, gitSha, liveHead, managedFingerprint, managedTree, moveLiveRef, prepareCommit } from './admin-github.js';
import { digest, nowSeconds, problem, revision, revisionId, state } from './admin-drafts.js';

import { activeScheduleLease, hasScheduleLease, scheduleInProgress, schedulerReady } from './admin-schedule-store.js';

async function requireLease(env, schedule) {
  if (!await hasScheduleLease(env.VIEWERS, schedule, nowSeconds())) {
    throw Object.assign(problem('Scheduled publishing is paused or its claim expired.', 409), { scheduleOutcome: 'paused' });
  }
}

async function matchesManaged(env, schedule, head) {
  return head === schedule.base || await managedFingerprint(env, head) === schedule.managed;
}

function needsReview() {
  return Object.assign(problem('Live content changed. Preview and approve the revision again.', 409), { scheduleOutcome: 'needs_review' });
}

async function startJob(env, actor, input, restore, schedule) {
  const db = env.VIEWERS;
  const scheduling = Boolean(schedule) || await schedulerReady(db);
  if (schedule) await requireLease(env, schedule);
  else if (scheduling && (await db.prepare(`SELECT ${scheduleInProgress} AS pending`).first()).pending) {
    throw problem('Cancel the pending schedule before publishing immediately.', 409);
  }
  const current = await state(db);
  const active = current.active_publish ? await db.prepare('SELECT * FROM admin_publications WHERE id = ?')
    .bind(current.active_publish).first() : null;
  if (active) {
    const matches = restore ? active.restore_source === input.target && active.base === input.base : active.revision === input.revision;
    if (!matches) throw problem('Another publication needs to finish first.', 409);
    return active;
  }
  let base;
  let row;
  if (restore) {
    const completed = await db.prepare(`SELECT prepared FROM admin_publications
      WHERE restore_source = ? AND base = ? AND completed_at IS NOT NULL`).bind(input.target ?? '', input.base ?? '').first();
    if (completed && input.confirmation === 'Restore previous live version') return { completed_at: 1, prepared: completed.prepared };
    if (input.confirmation !== 'Restore previous live version' || !gitSha.test(input.target ?? '') ||
        input.target !== current.previous_live) throw problem('Confirm the current restore target.', 409);
    base = input.base;
  } else {
    row = await revision(db, input.revision);
    const completed = await db.prepare('SELECT prepared FROM admin_publications WHERE revision = ? AND completed_at IS NOT NULL')
      .bind(input.revision ?? '').first();
    if (completed) return { completed_at: 1, prepared: completed.prepared };
    if (schedule) {
      if (!row?.approved_at || row.digest !== schedule.digest) throw needsReview();
      base = await liveHead(env);
      if (!await matchesManaged(env, schedule, base)) throw needsReview();
    } else {
      if (!row?.approved_at || row.id !== current.current_draft) throw problem('Preview and approve the current revision first.', 409);
      base = row.base;
    }
  }
  if (!schedule && await liveHead(env) !== base) throw problem('Live content changed. Review and approve a rebased draft.', 409);
  const guard = schedule
    ? `AND EXISTS (SELECT 1 FROM admin_scheduled_publications WHERE ${activeScheduleLease})`
    : scheduling ? `AND NOT ${scheduleInProgress}` : '';
  const guardValues = schedule ? [schedule.id, schedule.lease, nowSeconds()] : [];
  const id = crypto.randomUUID();
  const now = nowSeconds();
  const source = restore ? input.target : null;
  const record = await auditEntry(env, actor, schedule ? 'schedule.publish' : restore ? 'live.restore' : 'draft.publish',
    { kind: restore ? 'commit' : 'draft', value: source ?? row.id }, 'requested');
  const created = await db.batch([
    db.prepare(`INSERT INTO admin_publications (id, revision, base, restore_source, created_at)
      SELECT ?, ?, ?, ?, ? FROM admin_publishing_state WHERE singleton = 1 AND active_publish IS NULL
        AND ((? IS NOT NULL AND previous_live = ?) OR
          ((? OR current_draft = ?) AND EXISTS (SELECT 1 FROM admin_draft_revisions WHERE id = ? AND approved_at IS NOT NULL)))
        ${guard}
      RETURNING id`)
      .bind(id, row?.id ?? null, base, source, now, source, source, Number(Boolean(schedule)), row?.id ?? null,
        row?.id ?? null, ...guardValues),
    writeAudit(db, record, 'change'),
    db.prepare('UPDATE admin_publications SET audit_id = last_insert_rowid() WHERE id = ?').bind(id),
    db.prepare(`UPDATE admin_publishing_state SET active_publish = ? WHERE singleton = 1
      AND EXISTS (SELECT 1 FROM admin_publications WHERE id = ?)`).bind(id, id),
    pruneAudit(db),
  ]);
  if (!created[0].results.length) throw problem('The publishing state changed. Reload and try again.', 409);
  return db.prepare('SELECT * FROM admin_publications WHERE id = ?').bind(id).first();
}

export function encodeArtwork(data) {
  // D1 returns an ArrayBuffer. Use a view so encoding doesn't copy the source.
  return Buffer.from(data).toString('base64');
}

const entry = (path, sha) => ({ path, mode: '100644', type: 'blob', sha });

async function releaseEntries(env, job) {
  if (job.restore_source) {
    const [previous, current] = await Promise.all([managedTree(env, job.restore_source), managedTree(env, job.base)]);
    const old = new Map(previous.map(file => [file.path, file]));
    return [
      ...previous.map(file => ({ path: file.path, mode: file.mode, type: file.type, sha: file.sha })),
      ...current.filter(file => !old.has(file.path)).map(file => entry(file.path, null)),
    ];
  }
  const row = await revision(env.VIEWERS, job.revision);
  if (!row?.approved_at || await digest(row.content) !== row.digest) throw problem('This approved draft is unavailable.', 409);
  const content = JSON.parse(row.content);
  const blob = async (value, encoding = 'base64') => (await gh(env, 'git/blobs', {
    method: 'POST', body: JSON.stringify({ content: value, encoding }),
  })).sha;
  const entries = [];
  for (const [path, value] of [[CONFIG_PATH, content.config], [CATALOGUE_PATH, content.catalogue]]) {
    entries.push(entry(path, await blob(Buffer.from(JSON.stringify(value, null, 2) + '\n').toString('base64'))));
  }
  for (const image of content.artwork) {
    const row = await env.VIEWERS.prepare('SELECT data, digest FROM admin_staged_artwork WHERE path = ?').bind(image.path).first();
    if (!row || row.digest !== image.digest || await digest(new Uint8Array(row.data)) !== image.digest) {
      throw problem('Approved artwork is unavailable. Review the draft.', 409);
    }
    entries.push(entry(image.path.slice(1), await blob(encodeArtwork(row.data))));
  }
  entries.push(...(content.archivedArt ?? []).map(image => entry(image.path.slice(1), image.sha)));
  return [...entries, ...content.removals.map(path => entry(path.slice(1), null))].sort((a, b) => a.path.localeCompare(b.path));
}

async function settle(db, job, success, keepApproval = false) {
  const completed = success ? nowSeconds() : null;
  // Keep successful jobs for idempotent retries. Abandon conflicting attempts
  // so an Owner can rebase the working draft.
  await db.batch([
    db.prepare(`UPDATE admin_publishing_state
      SET previous_live = CASE WHEN ? THEN ? ELSE previous_live END,
          last_live = CASE WHEN ? THEN ? ELSE last_live END,
          current_draft = CASE WHEN ? AND current_draft = ? THEN NULL ELSE current_draft END,
          active_publish = NULL
      WHERE singleton = 1 AND active_publish = ?`)
      .bind(Number(success), job.base, Number(success), job.prepared ?? null, Number(success), job.revision ?? null, job.id),
    db.prepare('UPDATE admin_audit SET outcome = ? WHERE id = ? AND changes() > 0')
      .bind(success ? 'completed' : 'failed', job.audit_id),
    success ? db.prepare('UPDATE admin_publications SET completed_at = ? WHERE id = ? AND completed_at IS NULL').bind(completed, job.id)
      : db.prepare('DELETE FROM admin_publications WHERE id = ? AND completed_at IS NULL').bind(job.id),
    ...(!keepApproval && job.revision ? [
      db.prepare('UPDATE admin_draft_revisions SET approved_at = NULL WHERE id = ?').bind(job.revision),
      ...(!success ? [db.prepare('DELETE FROM admin_preview_receipts WHERE revision = ?').bind(job.revision)] : []),
    ] : []),
  ]);
}

export async function publish(env, actor, input, restore = false, schedule = null) {
  if (!restore && !revisionId.test(input.revision ?? '')) throw problem('Choose a draft revision.');
  const db = env.VIEWERS;
  let job = await startJob(env, actor, input, restore, schedule);
  if (job.completed_at) return { commit: job.prepared };
  let live = await liveHead(env);
  if (live !== job.base) {
    if (await containsCommit(env, live, job.prepared)) {
      await settle(db, job, true);
      return { commit: job.prepared };
    }
    if (schedule) await handleScheduledMove(env, job, schedule, live);
    await settle(db, job, false);
    throw problem('Live content changed. Review and approve a rebased draft.', 409);
  }
  if (!job.prepared) {
    const sha = await prepareCommit(env, job, await releaseEntries(env, job));
    await db.prepare('UPDATE admin_publications SET prepared = ? WHERE id = ? AND prepared IS NULL').bind(sha, job.id).run();
    job = await db.prepare('SELECT * FROM admin_publications WHERE id = ?').bind(job.id).first();
    if (!job) throw problem('Publication changed. Reload the publishing panel.', 409);
  }
  if (schedule) await requireLease(env, schedule);
  if (!await moveLiveRef(env, job.base, job.prepared)) {
    live = await liveHead(env);
    if (!await containsCommit(env, live, job.prepared)) {
      if (schedule) await handleScheduledMove(env, job, schedule, live);
      await settle(db, job, false);
      throw problem('Live content changed. Review the draft against the live version, then preview and approve it again.', 409);
    }
  }
  await settle(db, job, true);
  return { commit: job.prepared };
}

async function handleScheduledMove(env, job, schedule, head) {
  await requireLease(env, schedule);
  // Any unrelated change after preparation needs a new parent. An explicit
  // 422 with the same head still requires review, as in immediate publishing.
  const canRetry = head !== job.base && await matchesManaged(env, schedule, head);
  await settle(env.VIEWERS, job, false, canRetry);
  if (!canRetry) throw needsReview();
  throw Object.assign(problem('Live head advanced. Retry on the current parent.', 409), { scheduleOutcome: 'retry' });
}

export async function reconcileScheduledPublication(env, schedule, keepApproval = false) {
  const db = env.VIEWERS;
  const job = await db.prepare('SELECT * FROM admin_publications WHERE revision = ?').bind(schedule.revision).first();
  if (!job) return null;
  if (job.completed_at) return job.prepared;
  if (job.prepared && await containsCommit(env, await liveHead(env), job.prepared)) {
    await settle(db, job, true);
    return job.prepared;
  }
  await settle(db, job, false, keepApproval);
  return null;
}
