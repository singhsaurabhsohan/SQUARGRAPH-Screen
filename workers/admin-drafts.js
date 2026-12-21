import { auditEntry, pruneAudit, writeAudit } from './admin-access.js';
import { CATALOGUE_PATH, CONFIG_PATH, gitSha, liveHead, liveJson, managedTree } from './admin-github.js';
import { localCover, normaliseCatalogue, normaliseConfig } from './admin-content.js';
import { pendingSchedule, schedulerReady } from './admin-schedule-store.js';

const day = 86400;
const maxDrafts = 50;
const maxDraftBytes = 512 * 1024;
const maxImage = 1024 * 1024;
const maxArtwork = 10 * maxImage;
const maxArtworkFiles = 50;
const maxRevisionArtwork = 12;
const encoder = new TextEncoder();
export const nowSeconds = () => Math.floor(Date.now() / 1000);
export const revisionId = /^[0-9a-f-]{36}$/;
export const stagePath = /^\/assets\/covers\/draft-[0-9a-f-]{36}\.webp$/;

export function problem(message, status = 400) {
  return Object.assign(new Error(message), { status, exposed: true });
}

export async function publishingReady(env) {
  return Boolean(await env.VIEWERS?.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'admin_publishing_state'"
  ).first());
}

export async function digest(value) {
  const bytes = await crypto.subtle.digest('SHA-256', typeof value === 'string' ? encoder.encode(value) : value);
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
}

export async function state(db) {
  return db.prepare('SELECT * FROM admin_publishing_state WHERE singleton = 1').first();
}

export async function revision(db, id) {
  if (!revisionId.test(id ?? '')) return null;
  return db.prepare('SELECT * FROM admin_draft_revisions WHERE id = ?').bind(id).first();
}

function normaliseLiveConfig(config) {
  if (config.version === 2) return normaliseConfig(config);
  const keys = Object.keys({ ...config.covers, ...config.links });
  return normaliseConfig({ ...config, overrides: Object.fromEntries(keys.map(id => [
    id, { cover: config.covers?.[id], link: config.links?.[id] },
  ])) });
}

export async function snapshot(env, base) {
  if (!gitSha.test(base ?? '')) throw problem('Invalid live revision.');
  const [config, catalogue] = await Promise.all([liveJson(env, CONFIG_PATH, base), liveJson(env, CATALOGUE_PATH, base)]);
  return { config: normaliseLiveConfig(config), catalogue: normaliseCatalogue(catalogue), artwork: [], removals: [], extras: [] };
}

export function coverReferences(content) {
  return new Set([
    ...Object.values(content.config.overrides), ...content.config.slides,
    ...content.catalogue.series, ...content.catalogue.titles, ...content.catalogue.upcoming,
  ].map(item => item.cover).filter(path => localCover.test(path ?? '')));
}

export async function draftStatus(env) {
  const db = env.VIEWERS;
  const live = await liveHead(env);
  const current = await state(db);
  const [row, job] = await Promise.all([
    revision(db, current.current_draft),
    current.active_publish ? db.prepare('SELECT id, revision, base, restore_source FROM admin_publications WHERE id = ?')
      .bind(current.active_publish).first() : null,
  ]);
  const content = row ? JSON.parse(row.content) : await snapshot(env, live);
  return {
    live, base: row?.base ?? live, revision: row?.id ?? null, approved: Boolean(row?.approved_at),
    recovery: current.previous_live, job, config: content.config, catalogue: content.catalogue,
    staged: content.artwork.map(image => image.path), archived: (content.archivedArt ?? []).map(image => image.path), removals: content.removals,
  };
}

async function requireArtwork(env, next, base) {
  const db = env.VIEWERS;
  const covers = coverReferences(next);
  const selected = [...new Set([...covers, ...next.extras])].filter(path => stagePath.test(path));
  const known = new Map(next.artwork.map(item => [item.path, item.digest]));
  const rows = selected.length ? (await db.prepare(
    'SELECT path, digest, expires_at FROM admin_staged_artwork WHERE path IN (SELECT value FROM json_each(?))'
  ).bind(JSON.stringify(selected)).all()).results : [];
  const clock = nowSeconds();
  const staged = new Map(rows.filter(row => row.expires_at > clock || known.get(row.path) === row.digest)
    .map(row => [row.path, row.digest]));
  const absent = [...covers].filter(path => !staged.has(path));
  next.archivedArt = [];
  if (absent.length || next.removals.length) {
    const published = new Map((await managedTree(env, base)).map(file => ['/' + file.path, file.sha]));
    const archived = next.historical ? new Map((await managedTree(env, next.historical)).map(file => ['/' + file.path, file.sha])) : new Map();
    for (const path of absent) {
      const historical = archived.get(path);
      if (historical && published.get(path) !== historical) next.archivedArt.push({ path, sha: historical });
      else if (!published.has(path)) throw problem('A cover is missing or has expired. Choose a new cover.', 409);
    }
    if (next.removals.some(path => !published.has(path))) throw problem('A cover marked for deletion is missing from the live version.', 409);
  }
  if (next.removals.some(path => covers.has(path))) {
    throw problem('Remove this cover from the draft settings and catalogue before deleting it.', 409);
  }
  if (next.extras.some(path => !staged.has(path))) throw problem('Staged artwork has expired. Upload it again.', 409);
  if (staged.size + next.archivedArt.length > maxRevisionArtwork || next.removals.length > maxRevisionArtwork) {
    throw problem('Save up to 12 staged additions and 12 removals in one draft.', 413);
  }
  next.artwork = [...staged].sort(([a], [b]) => a.localeCompare(b)).map(([path, digest]) => ({ path, digest }));
}

export async function saveDraft(env, actor, input, mutate, action = 'draft.save') {
  const db = env.VIEWERS;
  const current = await state(db);
  if (current.active_publish) throw problem('Finish the current publication before editing this draft.', 409);
  if (input.revision !== current.current_draft) throw problem('The working draft changed. Reload it and try again.', 409);
  const previous = await revision(db, current.current_draft);
  const live = await liveHead(env);
  const base = input.rebase === true || !previous ? live : previous.base;
  if (input.base !== (previous?.base ?? live)) throw problem('The live version changed. Reload it and try again.', 409);
  const next = previous ? JSON.parse(previous.content) : await snapshot(env, base);
  await mutate(next, base);
  try {
    next.config = normaliseConfig(next.config);
    next.catalogue = normaliseCatalogue(next.catalogue);
  } catch (error) { throw problem(error.message); }
  await requireArtwork(env, next, base);
  const id = crypto.randomUUID();
  const content = JSON.stringify(next);
  if (encoder.encode(content).length > maxDraftBytes) throw problem('Drafts must fit within 512 KB.', 413);
  const hash = await digest(content);
  const now = nowSeconds();
  const record = await auditEntry(env, actor, action, { kind: 'draft', value: id }, 'completed');

  // A queued revision keeps its approval and its artwork when editing continues.
  const preserveSchedule = await schedulerReady(db)
    ? ` AND NOT EXISTS (SELECT 1 FROM admin_scheduled_publications WHERE revision = admin_draft_revisions.id AND ${pendingSchedule})`
    : '';
  const statements = [
    db.prepare(`DELETE FROM admin_draft_revisions WHERE id = (
      SELECT id FROM admin_draft_revisions WHERE id IS NOT ? AND approved_at IS NULL
      ORDER BY created_at, id LIMIT 1
    ) AND (SELECT COUNT(*) FROM admin_draft_revisions) >= ?
      AND EXISTS (SELECT 1 FROM admin_publishing_state WHERE singleton = 1 AND current_draft IS ? AND active_publish IS NULL)`)
      .bind(current.current_draft, maxDrafts, current.current_draft),
    db.prepare(`INSERT INTO admin_draft_revisions (id, base, digest, content, created_at)
      SELECT ?, ?, ?, ?, ? WHERE EXISTS (
        SELECT 1 FROM admin_publishing_state WHERE singleton = 1 AND current_draft IS ? AND active_publish IS NULL
      ) AND (SELECT COUNT(*) FROM admin_draft_revisions) < ?
      AND NOT EXISTS (
        SELECT 1 FROM json_each(?) AS art
        WHERE NOT EXISTS (SELECT 1 FROM admin_staged_artwork WHERE path = json_extract(art.value, '$.path')
          AND digest = json_extract(art.value, '$.digest'))
      ) RETURNING id`)
      .bind(id, base, hash, content, now, current.current_draft, maxDrafts, JSON.stringify(next.artwork)),
    writeAudit(db, record, 'change'),
    db.prepare(`INSERT INTO admin_draft_artwork (revision, path) SELECT ?, value FROM json_each(?)
      WHERE EXISTS (SELECT 1 FROM admin_draft_revisions WHERE id = ?)`)
      .bind(id, JSON.stringify(next.artwork.map(art => art.path)), id),
    db.prepare(`UPDATE admin_draft_revisions SET approved_at = NULL WHERE id = ?
      AND EXISTS (SELECT 1 FROM admin_draft_revisions WHERE id = ?)${preserveSchedule}`)
      .bind(current.current_draft, id),
    db.prepare('UPDATE admin_publishing_state SET current_draft = ? WHERE singleton = 1 AND EXISTS (SELECT 1 FROM admin_draft_revisions WHERE id = ?)')
      .bind(id, id),
    pruneAudit(db),
  ];
  const result = await db.batch(statements);
  if (!result[1].results.length) throw problem('The draft changed or storage is full. Reload and try again.', 409);
  return { revision: id, base, live, approved: false, config: next.config, catalogue: next.catalogue,
    staged: next.artwork.map(art => art.path), archived: next.archivedArt.map(art => art.path), removals: next.removals };
}

export async function stageArtwork(env, actor, bytes) {
  const data = new Uint8Array(bytes);
  const header = String.fromCharCode(...data.slice(0, 12));
  if (data.byteLength > maxImage) throw problem('Artwork must fit within 1 MB.', 413);
  if (!header.startsWith('RIFF') || header.slice(8) !== 'WEBP') throw problem('Choose a valid WebP image.');
  const path = `/assets/covers/draft-${crypto.randomUUID()}.webp`;
  const hash = await digest(data);
  const db = env.VIEWERS;
  const record = await auditEntry(env, actor, 'artwork.stage', { kind: 'cover', value: path }, 'completed');
  const result = await db.batch([
    db.prepare(`INSERT INTO admin_staged_artwork (path, digest, data, expires_at)
      SELECT ?, ?, ?, ? WHERE (SELECT COALESCE(SUM(length(data)), 0) FROM admin_staged_artwork) + ? <= ?
      AND (SELECT COUNT(*) FROM admin_staged_artwork) < ? RETURNING path`)
      .bind(path, hash, bytes, nowSeconds() + 30 * day, data.byteLength, maxArtwork, maxArtworkFiles),
    writeAudit(db, record, 'change'),
  ]);
  if (!result[0].results.length) throw problem('Staged artwork storage is full. Remove unused staged covers.', 409);
  return { path };
}

export async function purgeDrafts(env, time) {
  if (!await publishingReady(env)) return;
  const db = env.VIEWERS;
  await db.batch([
    db.prepare('DELETE FROM admin_preview_receipts WHERE expires_at <= ?').bind(time),
    db.prepare(`UPDATE admin_publishing_state SET current_draft = NULL
      WHERE current_draft IN (SELECT id FROM admin_draft_revisions WHERE created_at <= ? AND approved_at IS NULL)
        AND active_publish IS NULL`).bind(time - 90 * day),
    db.prepare(`DELETE FROM admin_draft_revisions WHERE created_at <= ? AND approved_at IS NULL
      AND id IS NOT (SELECT current_draft FROM admin_publishing_state WHERE singleton = 1)`).bind(time - 90 * day),
    db.prepare(`DELETE FROM admin_staged_artwork WHERE expires_at <= ? AND NOT EXISTS (
      SELECT 1 FROM admin_draft_artwork AS ref JOIN admin_draft_revisions AS draft ON draft.id = ref.revision
      WHERE ref.path = admin_staged_artwork.path AND draft.approved_at IS NOT NULL
    )`).bind(time),
    db.prepare('DELETE FROM admin_publications WHERE completed_at <= ?').bind(time - 90 * day),
  ]);
}
