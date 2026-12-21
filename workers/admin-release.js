import { auditEntry, pruneAudit, writeAudit } from './admin-access.js';
import { CATALOGUE_PATH, CONFIG_PATH, containsCommit, gh, gitSha, liveHead, managedTree, moveLiveRef, prepareCommit, toB64 } from './admin-github.js';
import { digest, nowSeconds, problem, revision, revisionId, state } from './admin-drafts.js';

async function startJob(env, actor, input, restore) {
  const db = env.VIEWERS;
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
    if (!row?.approved_at || row.id !== current.current_draft) throw problem('Preview and approve the current revision first.', 409);
    base = row.base;
  }
  if (await liveHead(env) !== base) throw problem('Live content changed. Review and approve a rebased draft.', 409);
  const id = crypto.randomUUID();
  const now = nowSeconds();
  const source = restore ? input.target : null;
  const record = await auditEntry(env, actor, restore ? 'live.restore' : 'draft.publish',
    { kind: restore ? 'commit' : 'draft', value: source ?? row.id }, 'requested');
  const created = await db.batch([
    db.prepare(`INSERT INTO admin_publications (id, revision, base, restore_source, created_at)
      SELECT ?, ?, ?, ?, ? FROM admin_publishing_state WHERE singleton = 1 AND active_publish IS NULL
        AND ((? IS NOT NULL AND previous_live = ?) OR
          (current_draft = ? AND EXISTS (SELECT 1 FROM admin_draft_revisions WHERE id = ? AND approved_at IS NOT NULL)))
      RETURNING id`)
      .bind(id, row?.id ?? null, base, source, now, source, source, row?.id ?? null, row?.id ?? null),
    writeAudit(db, record, 'change'),
    db.prepare('UPDATE admin_publications SET audit_id = last_insert_rowid() WHERE id = ?').bind(id),
    db.prepare(`UPDATE admin_publishing_state SET active_publish = ? WHERE singleton = 1
      AND EXISTS (SELECT 1 FROM admin_publications WHERE id = ?)`).bind(id, id),
    pruneAudit(db),
  ]);
  if (!created[0].results.length) throw problem('The publishing state changed. Reload and try again.', 409);
  return db.prepare('SELECT * FROM admin_publications WHERE id = ?').bind(id).first();
}

function encodeImage(data) {
  const bytes = new Uint8Array(data);
  let raw = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    raw += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(raw);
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
    entries.push(entry(path, await blob(toB64(JSON.stringify(value, null, 2) + '\n'))));
  }
  for (const image of content.artwork) {
    const row = await env.VIEWERS.prepare('SELECT data, digest FROM admin_staged_artwork WHERE path = ?').bind(image.path).first();
    if (!row || row.digest !== image.digest || await digest(new Uint8Array(row.data)) !== image.digest) {
      throw problem('Approved artwork is unavailable. Review the draft.', 409);
    }
    entries.push(entry(image.path.slice(1), await blob(encodeImage(row.data))));
  }
  entries.push(...(content.archivedArt ?? []).map(image => entry(image.path.slice(1), image.sha)));
  return [...entries, ...content.removals.map(path => entry(path.slice(1), null))].sort((a, b) => a.path.localeCompare(b.path));
}

async function settle(db, job, success) {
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
    ...(job.revision ? [
      db.prepare('UPDATE admin_draft_revisions SET approved_at = NULL WHERE id = ?').bind(job.revision),
      ...(!success ? [db.prepare('DELETE FROM admin_preview_receipts WHERE revision = ?').bind(job.revision)] : []),
    ] : []),
  ]);
}

export async function publish(env, actor, input, restore = false) {
  if (!restore && !revisionId.test(input.revision ?? '')) throw problem('Choose a draft revision.');
  const db = env.VIEWERS;
  let job = await startJob(env, actor, input, restore);
  if (job.completed_at) return { commit: job.prepared };
  let live = await liveHead(env);
  if (live !== job.base) {
    if (await containsCommit(env, live, job.prepared)) {
      await settle(db, job, true);
      return { commit: job.prepared };
    }
    await settle(db, job, false);
    throw problem('Live content changed. Review and approve a rebased draft.', 409);
  }
  if (!job.prepared) {
    const sha = await prepareCommit(env, job, await releaseEntries(env, job));
    await db.prepare('UPDATE admin_publications SET prepared = ? WHERE id = ? AND prepared IS NULL').bind(sha, job.id).run();
    job = await db.prepare('SELECT * FROM admin_publications WHERE id = ?').bind(job.id).first();
    if (!job) throw problem('Publication changed. Reload the publishing panel.', 409);
  }
  if (!await moveLiveRef(env, job.base, job.prepared)) {
    live = await liveHead(env);
    if (!await containsCommit(env, live, job.prepared)) {
      await settle(db, job, false);
      throw problem('Live content changed. Review the draft against the live version, then preview and approve it again.', 409);
    }
  }
  await settle(db, job, true);
  return { commit: job.prepared };
}
