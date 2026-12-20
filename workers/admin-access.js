const encoder = new TextEncoder();
const emailPattern = /^[^\s@]{1,64}@[^\s@.]+(?:\.[^\s@.]+)+$/;
const ninetyDays = 90 * 86400;

export function normaliseEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return email.length <= 254 && emailPattern.test(email) ? email : '';
}

export function maskEmail(email) {
  const [name, domain] = email.split('@');
  const top = domain?.split('.').at(-1);
  return name && domain ? `${name[0]}***@${domain[0]}***.${top}` : '***';
}

async function identifier(env, purpose, value) {
  const params = { name: 'HMAC', hash: 'SHA-256' };
  const root = await crypto.subtle.importKey('raw', encoder.encode(env.ADMIN_SECRET), params, false, ['sign']);
  const derived = await crypto.subtle.sign('HMAC', root, encoder.encode(`varta/admin/${purpose}/v1`));
  const key = await crypto.subtle.importKey('raw', derived, params, false, ['sign']);
  const tag = await crypto.subtle.sign('HMAC', key, encoder.encode(value));
  return Array.from(new Uint8Array(tag), byte => byte.toString(16).padStart(2, '0')).join('');
}

export const editorId = (env, email) => identifier(env, 'editor', email);
export const challengeId = (env, email, grant = '') => identifier(env, 'challenge', `${email}:${grant}`);
export const authRateId = (env, value) => identifier(env, 'rate-limit', value);

export async function adminAccess(env, email = '') {
  const owner = Boolean(email) && email === normaliseEmail(env.ADMIN_EMAIL);
  const db = env.VIEWERS;
  const tables = await db?.prepare(`SELECT COUNT(*) AS total FROM sqlite_master WHERE type = 'table'
    AND name IN ('admin_editors', 'admin_audit', 'admin_auth_limits')`).first();
  const ready = tables?.total === 3;
  if (owner) return { role: 'owner', ready, grant: 'owner' };
  if (!ready || !email) return { role: null, ready };
  const editor = await db.prepare('SELECT grant_id FROM admin_editors WHERE email_hash = ?').bind(await editorId(env, email)).first();
  return { role: editor ? 'editor' : null, ready, grant: editor?.grant_id };
}

export async function countAdminAuth(env, scope, expiresAt, cap) {
  const row = await env.VIEWERS.prepare(`INSERT INTO admin_auth_limits (scope, window, attempts) VALUES (?, ?, 1)
    ON CONFLICT(scope) DO UPDATE SET window = excluded.window,
      attempts = CASE WHEN window = excluded.window THEN attempts + 1 ELSE 1 END
    WHERE window < excluded.window OR (window = excluded.window AND attempts < ?)
    RETURNING attempts`).bind(scope, expiresAt, cap).first();
  return row?.attempts ?? 0;
}

export async function pruneAdminAuth(env, now) {
  await env.VIEWERS.prepare('DELETE FROM admin_auth_limits WHERE window <= ?').bind(now).run();
}

export function auditExpiry(action, now) {
  if (action !== 'viewer.export' && action !== 'viewer.delete') return now + ninetyDays;
  const date = new Date(now * 1000);
  const year = date.getUTCFullYear() + 1;
  const month = date.getUTCMonth();
  const day = Math.min(date.getUTCDate(), new Date(Date.UTC(year, month + 1, 0)).getUTCDate());
  date.setUTCFullYear(year, month, day);
  return date.getTime() / 1000;
}

export async function auditEntry(env, actor, action, target, outcome) {
  const now = Math.floor(Date.now() / 1000);
  const [actorHash, targetHash] = await Promise.all([
    identifier(env, 'audit', `email:${actor}`),
    target ? identifier(env, 'audit', `${target.kind}:${target.value}`) : null,
  ]);
  return [
    now, auditExpiry(action, now), action, outcome,
    maskEmail(actor), actorHash, target?.mask ?? (target?.kind === 'email' ? maskEmail(target.value) : null), targetHash,
  ];
}

export function writeAudit(db, record, guard = 'always', args = []) {
  const condition = guard === 'change' ? ' WHERE changes() > 0' :
    guard === 'viewer' ? ' WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND email = ?)' : '';
  return db.prepare(`INSERT INTO admin_audit
    (occurred_at, expires_at, action, outcome, actor_mask, actor_hash, target_mask, target_hash)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?${condition} RETURNING id`).bind(...record, ...args);
}

export function pruneAudit(db, now = Math.floor(Date.now() / 1000)) {
  return db.prepare('DELETE FROM admin_audit WHERE id IN (SELECT id FROM admin_audit WHERE expires_at <= ? ORDER BY expires_at LIMIT 100)').bind(now);
}

export async function auditedContent(env, active, label, target, execute) {
  if (!active.ready) return execute();
  const db = env.VIEWERS;
  const record = await auditEntry(env, active.email, label, { kind: 'content', value: target }, 'requested');
  const batch = await db.batch([writeAudit(db, record), pruneAudit(db)]);
  const id = batch[0].results[0].id;
  async function finish(outcome) {
    // GitHub writes cannot be rolled back by D1. Keep the request event
    // visible if D1 cannot record the result of the external operation.
    try { await db.prepare('UPDATE admin_audit SET outcome = ? WHERE id = ?').bind(outcome, id).run(); }
    catch {}
  }
  try {
    const result = await execute();
    await finish('completed');
    return result;
  } catch (error) {
    await finish('failed');
    throw error;
  }
}
