import { activeProfile, emptyProfileCookie, handleProfiles, hasProfileTables } from './viewer-profiles.js';
import { handleRatings } from './viewer-ratings.js';
// Viewer accounts for watch.squargraph.com: email one-time code sign-in, library sync in D1 (binding VIEWERS).
// Uses ADMIN_SECRET (with a different key suffix), RESEND_API_KEY and MAIL_FROM. Resend only delivers to arbitrary
// addresses once a sending domain is verified and MAIL_FROM uses it.
import { sign, open, codeFor, readCookie, json, fail, same, b64url, cleanText } from './admin.js';

const COOKIE = '__Host-varta_viewer';
const SESSION_TTL = 30 * 24 * 60 * 60;
const CODE_TTL = 10 * 60;
const MAX_DATA_BYTES = 40_000;
const videoId = /^[\w-]{11}$/;
const playlistId = /^[\w-]{10,100}$/;
const seriesId = /^[a-z0-9-]{1,80}$/;
const emailPattern = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

const keyFor = env => `${env.ADMIN_SECRET}:viewer`;
const ready = env => Boolean(env.VIEWERS) && typeof env.ADMIN_SECRET === 'string' && env.ADMIN_SECRET.length >= 32;

async function viewerFrom(request, env) {
  if (!ready(env)) return null;
  const payload = await open(keyFor(env), readCookie(request, COOKIE));
  return payload?.s === 'viewer' && typeof payload.u === 'string' ? payload : null;
}

function cleanEntry(entry, history) {
  if (!entry || typeof entry.id !== 'string' || typeof entry.title !== 'string') return null;
  const field = entry.field;
  const okId = (field === 'videos' && videoId.test(entry.id)) || (!history && ((field === 'playlists' && playlistId.test(entry.id)) || (field === 'series' && seriesId.test(entry.id))));
  if (!okId) return null;
  const out = { id: entry.id, field, title: entry.title.slice(0, 220), channel: String(entry.channel || '').slice(0, 100), embeddable: entry.embeddable !== false };
  if (history) {
    if (!Number.isFinite(entry.position) || !Number.isFinite(entry.duration) || entry.duration <= 0) return null;
    out.position = Math.floor(entry.position);
    out.duration = Math.floor(entry.duration);
  }
  return out;
}
export function cleanLibrary(input) {
  const saved = (Array.isArray(input?.saved) ? input.saved : []).map(e => cleanEntry(e, false)).filter(Boolean).slice(0, 60);
  const history = (Array.isArray(input?.history) ? input.history : []).map(e => cleanEntry(e, true)).filter(Boolean).slice(0, 24);
  return { saved, history };
}

async function sendCode(env, email, code, purpose) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: env.MAIL_FROM || 'VARTA <onboarding@resend.dev>', to: [email],
      reply_to: env.MAIL_REPLY_TO || 'squargraph@gmail.com',
      subject: `Your VARTA ${purpose ? 'profile PIN reset' : 'sign-in'} code: ${code}`,
      text: `Your VARTA code${purpose ? ` to ${purpose}` : ''} is ${code}\n\nIt works for 10 minutes. If you did not ask for it, ignore this email.\n\nVARTA by SQUARGRAPH™`
    })
  });
  return response.ok;
}

function endSession() {
  const headers = new Headers();
  headers.append('Set-Cookie', `${COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`);
  headers.append('Set-Cookie', emptyProfileCookie());
  return json({ ok: true }, 200, headers);
}

export async function handleViewer(request, env) {
  const url = new URL(request.url);
  const route = url.pathname.replace(/^\/api\/me\/?/, '').replace(/\/$/, '');
  if (!ready(env)) return route === 'session' ? json({ available: false, signedIn: false }) : fail('Accounts are not available yet', 503);
  const viewer = await viewerFrom(request, env);
  if (route === 'session' && request.method === 'GET') {
    if (!viewer) return json({ available: true, signedIn: false });
    const user = await env.VIEWERS.prepare('SELECT email FROM users WHERE id = ?').bind(viewer.u).first();
    return user ? json({ available: true, signedIn: true, email: user.email }) : json({ available: true, signedIn: false });
  }
  if (request.method !== 'GET' && request.headers.get('Origin') !== url.origin) return fail('Blocked', 403);
  const now = Math.floor(Date.now() / 1000);
  if (route === 'ratings' || route === 'profiles' || route.startsWith('profiles/')) {
    try {
      return await (route === 'ratings' ? handleRatings(request, env, viewer, now) :
        handleProfiles(request, env, viewer, route, now, sendCode));
    } catch {
      return fail('Viewer features are temporarily unavailable. Try again shortly.', 503);
    }
  }

  if (route === 'request-code' && request.method === 'POST') {
    if (!env.RESEND_API_KEY) return fail('Email sign-in is not available yet', 503);
    const body = await request.json().catch(() => ({}));
    const email = cleanText(body.email, 254).toLowerCase();
    if (!emailPattern.test(email)) return fail('Enter a valid email address.');
    const recent = await env.VIEWERS.prepare('SELECT COUNT(*) AS n FROM login_codes WHERE email = ? AND requested_at > ?').bind(email, now - 60).first();
    const hourly = await env.VIEWERS.prepare('SELECT COUNT(*) AS n FROM login_codes WHERE requested_at > ?').bind(now - 3600).first();
    if (recent.n > 0) return fail('A code was just sent. Wait a minute before asking again.', 429);
    if (hourly.n >= 300) return fail('Sign-in is busy right now. Try again later.', 429);
    const daily = await env.VIEWERS.prepare('SELECT COUNT(*) AS n FROM login_codes WHERE requested_at > ?').bind(now - 86400).first();
    if (daily.n >= 90) return fail('Sign-in is busy right now. Try again shortly.', 429);
    await env.VIEWERS.prepare('INSERT INTO login_codes (email, requested_at) VALUES (?, ?)').bind(email, now).run();
    await env.VIEWERS.prepare('DELETE FROM login_codes WHERE requested_at < ?').bind(now - 86400).run();
    const challenge = await sign(keyFor(env), { s: 'viewer-code', e: email, x: now + CODE_TTL, n: b64url(crypto.getRandomValues(new Uint8Array(12))) });
    if (!(await sendCode(env, email, await codeFor(keyFor(env), challenge)))) return fail('The email could not be sent. Email sign-in is not fully set up yet.', 502);
    return json({ challenge });
  }
  if (route === 'verify' && request.method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const payload = await open(keyFor(env), body.challenge);
    const entered = cleanText(body.code, 12).replace(/\s/g, '');
    if (!payload || payload.s !== 'viewer-code' || !same(await codeFor(keyFor(env), body.challenge), entered)) return fail('That code is wrong or has expired.', 401);
    let user = await env.VIEWERS.prepare('SELECT id FROM users WHERE email = ?').bind(payload.e).first();
    if (!user) {
      const id = b64url(crypto.getRandomValues(new Uint8Array(18)));
      await env.VIEWERS.prepare('INSERT INTO users (id, email, created_at, last_login) VALUES (?, ?, ?, ?)').bind(id, payload.e, now, now).run();
      user = { id };
    } else await env.VIEWERS.prepare('UPDATE users SET last_login = ? WHERE id = ?').bind(now, user.id).run();
    const token = await sign(keyFor(env), { s: 'viewer', u: user.id, x: now + SESSION_TTL });
    return json({ ok: true, email: payload.e }, 200, { 'Set-Cookie': `${COOKIE}=${token}; Max-Age=${SESSION_TTL}; Path=/; HttpOnly; Secure; SameSite=Strict` });
  }
  if (route === 'logout' && request.method === 'POST') {
    return endSession();
  }

  if (!viewer) return fail('Sign in required', 401);
  if (route === 'data' && request.method === 'GET') {
    const row = await env.VIEWERS.prepare('SELECT data FROM viewer_data WHERE user_id = ?').bind(viewer.u).first();
    let stored = {};
    try { stored = JSON.parse(row?.data || '{}'); } catch {}
    return json({ library: cleanLibrary(stored) });
  }
  if (route === 'data' && request.method === 'PUT') {
    const body = await request.json().catch(() => ({}));
    const library = cleanLibrary(body.library);
    const data = JSON.stringify(library);
    if (data.length > MAX_DATA_BYTES) return fail('Too much data', 413);
    const saved = await env.VIEWERS.prepare(`INSERT INTO viewer_data (user_id, data, updated_at)
      SELECT id, ?, ? FROM users WHERE id = ?
      ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at RETURNING user_id`).bind(data, now, viewer.u).first();
    return saved ? json({ ok: true }) : fail('Sign in required', 401);
  }
  if (route === '' && request.method === 'DELETE') {
    const remove = [];
    if (await hasProfileTables(env)) {
      const active = await activeProfile(request, env, viewer.u);
      if (active?.pin_hash) return fail('Switch to an unrestricted profile or remove the age limit before deleting the account.', 403);
      for (const table of ['viewer_votes', 'viewer_vote_limits', 'viewer_profiles']) {
        remove.push(env.VIEWERS.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(viewer.u));
      }
    }
    await env.VIEWERS.batch([
      ...remove,
      env.VIEWERS.prepare('DELETE FROM login_codes WHERE email = (SELECT email FROM users WHERE id = ?)').bind(viewer.u),
      env.VIEWERS.prepare('DELETE FROM viewer_data WHERE user_id = ?').bind(viewer.u),
      env.VIEWERS.prepare('DELETE FROM users WHERE id = ?').bind(viewer.u)
    ]);
    return endSession();
  }
  return fail('Not found', 404);
}
