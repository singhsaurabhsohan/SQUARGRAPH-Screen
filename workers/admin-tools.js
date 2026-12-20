import { auditEntry, editorId, maskEmail, normaliseEmail, pruneAudit, writeAudit } from './admin-access.js';
import { hasProfileTables, viewerDeletionStatements } from './viewer-data.js';
import { cleanProfileLibrary } from '../assets/js/screen-profile-library.js';

const pageSize = 25;
const editorLimit = 10;

function json(body, status = 200, headers = {}) {
  return Response.json(body, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}
const fail = (error, status = 400) => json({ error }, status);
const readJson = request => request.json().catch(() => ({}));
const parseLibrary = value => {
  try { return cleanProfileLibrary(JSON.parse(value)); }
  catch { return cleanProfileLibrary({}); }
};

async function editors(request, env, active) {
  const db = env.VIEWERS;
  const owner = await editorId(env, normaliseEmail(env.ADMIN_EMAIL));
  if (request.method === 'GET') {
    const list = await db.prepare(`SELECT email_hash AS id, email_mask AS email, added_at AS addedAt
      FROM admin_editors WHERE email_hash <> ? ORDER BY added_at, email_hash LIMIT 10`).bind(owner).all();
    return json({ editors: list.results });
  }
  const body = await readJson(request);
  if (request.method === 'POST') {
    const email = normaliseEmail(body?.email);
    if (!email) return fail('Enter a valid Editor email.');
    const id = await editorId(env, email);
    if (id === owner) return fail('The configured Owner always retains the Owner role.', 409);
    const mask = maskEmail(email);
    const record = await auditEntry(env, active.email, 'editor.add', { kind: 'editor', value: id, mask }, 'completed');
    const [inserted] = await db.batch([
      db.prepare(`INSERT OR IGNORE INTO admin_editors (email_hash, email_mask, grant_id, added_at)
        SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM admin_editors WHERE email_hash <> ?) < ? RETURNING email_hash`)
        .bind(id, mask, crypto.randomUUID(), Math.floor(Date.now() / 1000), owner, editorLimit),
      writeAudit(db, record, 'change'),
      pruneAudit(db),
    ]);
    return inserted.results.length ? json({ ok: true }, 201) : fail('This Editor is already listed or all 10 Editor places are filled.', 409);
  }
  if (request.method === 'DELETE') {
    const id = body?.id;
    if (typeof id !== 'string' || !/^[a-f\d]{64}$/.test(id)) return fail('Select an Editor to revoke.');
    if (id === owner) return fail('The configured Owner always retains the Owner role.', 409);
    const row = await db.prepare('SELECT email_mask FROM admin_editors WHERE email_hash = ?').bind(id).first();
    if (!row) return fail('Editor not found.', 404);
    const record = await auditEntry(env, active.email, 'editor.revoke', { kind: 'editor', value: id, mask: row.email_mask }, 'completed');
    const [deleted] = await db.batch([
      db.prepare('DELETE FROM admin_editors WHERE email_hash = ? RETURNING email_hash').bind(id),
      writeAudit(db, record, 'change'),
      pruneAudit(db),
    ]);
    return deleted.results.length ? json({ ok: true }) : fail('Editor not found.', 404);
  }
  return fail('Not found.', 404);
}

async function viewerPage(url, db) {
  const after = url.searchParams.get('after') ?? '';
  if (!/^[\w-]{0,64}$/.test(after)) return fail('Invalid viewer page.');
  const { results } = await db.prepare(`SELECT id, email, created_at, last_login FROM users
    WHERE id > ? ORDER BY id LIMIT ?`).bind(after, pageSize + 1).all();
  const page = results.slice(0, pageSize);
  return json({
    viewers: page.map(row => ({ email: maskEmail(row.email), createdAt: row.created_at, lastLogin: row.last_login })),
    next: results.length > pageSize ? page.at(-1).id : null,
  });
}

async function viewerAction(request, env, active, action) {
  const body = await readJson(request);
  const email = normaliseEmail(body?.email);
  if (!email) return fail('Enter the exact viewer email.');
  if (action === 'delete' && normaliseEmail(body?.confirmation) !== email) {
    return fail('Type the full viewer email to confirm deletion.');
  }

  const db = env.VIEWERS;
  const account = await db.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  if (action === 'lookup') return json({ found: Boolean(account), ...(account ? { email: maskEmail(email) } : {}) });
  if (!account) return fail('Viewer not found.', 404);

  const withProfiles = await hasProfileTables(env);
  const record = await auditEntry(env, active.email, `viewer.${action}`, { kind: 'email', value: email }, 'completed');
  const audit = writeAudit(db, record, 'viewer', [account.id, email]);
  if (action === 'delete') {
    const [event] = await db.batch([audit, ...viewerDeletionStatements(db, account.id, withProfiles), pruneAudit(db)]);
    return event.results.length ? json({ ok: true }) : fail('Viewer not found.', 404);
  }

  const reads = [
    db.prepare('SELECT email, created_at AS createdAt, last_login AS lastLogin FROM users WHERE id = ?').bind(account.id),
    db.prepare('SELECT data FROM viewer_data WHERE user_id = ?').bind(account.id),
  ];
  if (withProfiles) {
    reads.push(
      db.prepare(`SELECT nickname, avatar, age_limit AS ageLimit, autoplay, library
        FROM viewer_profiles WHERE user_id = ? ORDER BY slot`).bind(account.id),
      db.prepare('SELECT title_key AS titleId, vote FROM viewer_votes WHERE user_id = ? ORDER BY title_key').bind(account.id),
    );
  }
  const [event, , user, legacy, profiles, votes] = await db.batch([audit, pruneAudit(db), ...reads]);
  if (!event.results.length || !user.results.length) return fail('Viewer not found.', 404);
  return json({
    account: user.results[0],
    legacyLibrary: parseLibrary(legacy.results[0]?.data),
    profiles: (profiles?.results ?? []).map(({ library, autoplay, ...profile }) => ({
      ...profile, autoplay: Boolean(autoplay), library: parseLibrary(library),
    })),
    ratings: votes?.results ?? [],
  }, 200, { 'Content-Disposition': 'attachment; filename="varta-viewer-data.json"' });
}

export const ownerTools = new Set(['editors', 'audit', 'viewers', 'viewers/lookup', 'viewers/export']);

export async function handleAdminTools(request, env, active, route, url) {
  if (!active.ready) return fail('Apply the admin migration to use this tool.', 503);
  if (route === 'editors') return editors(request, env, active);
  if (route === 'audit' && request.method === 'GET') {
    const { results } = await env.VIEWERS.prepare(`SELECT occurred_at AS occurredAt, action, outcome, actor_mask AS actor,
      actor_hash AS actorHash, target_mask AS target, target_hash AS targetHash FROM admin_audit
      WHERE expires_at > ? ORDER BY id DESC LIMIT 50`).bind(Math.floor(Date.now() / 1000)).all();
    return json({ events: results });
  }
  if (route === 'viewers' && request.method === 'GET') return viewerPage(url, env.VIEWERS);
  if (route === 'viewers' && request.method === 'DELETE') return viewerAction(request, env, active, 'delete');
  if (route === 'viewers/lookup' && request.method === 'POST') return viewerAction(request, env, active, 'lookup');
  if (route === 'viewers/export' && request.method === 'POST') return viewerAction(request, env, active, 'export');
  return fail('Not found.', 404);
}
