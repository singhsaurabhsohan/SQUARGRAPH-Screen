import { adminAccess, authRateId, challengeId, countAdminAuth, normaliseEmail, pruneAdminAuth } from './admin-access.js';
import { handleAdminTools, ownerTools } from './admin-tools.js';
import { analyticsReport } from './analytics.js';
import { handleSocialPublishing } from './admin-social.js';
import { BRANCH, CATALOGUE_PATH, CONFIG_PATH, fromB64, gh } from './admin-github.js';
import { localCover, normaliseCatalogue, normaliseConfig, text } from './admin-content.js';
import { handlePublishing, handleDraftPreview, publishingReady } from './admin-publishing.js';

// Admin API for watch.squargraph.com. The configured Owner and listed Editors sign in by email code.
// Variable: ADMIN_EMAIL (Owner). Optional: MAIL_FROM.
// Secrets (set in Cloudflare, never in the repo): ADMIN_SECRET (32+ chars), GITHUB_TOKEN, RESEND_API_KEY.
// Optional binding: ADMIN_LIMIT (Workers rate limiting).
const CODE_TTL = 10 * 60;
const REQUESTS_PER_ADDRESS = 30;
const FLOOD_REQUESTS_PER_MINUTE = 300;
const DELIVERIES_PER_ADDRESS = 10;
const CHECKS_PER_CHALLENGE = 10;
const SESSION_TTL = 12 * 60 * 60;
const COOKIE = '__Host-varta_admin';
const encoder = new TextEncoder();

const json = (body, status = 200, init = {}) => {
  const headers = new Headers(init);
  if (!headers.has('Content-Type')) headers.set('Content-Type', 'application/json; charset=utf-8');
  if (!headers.has('Cache-Control')) headers.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(body), { status, headers });
};
const fail = (message, status = 400) => json({ error: message }, status);

const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = value => Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(message)));
}
function same(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
async function sign(secret, payload) {
  const body = b64url(encoder.encode(JSON.stringify(payload)));
  return `${body}.${b64url(await hmac(secret, body))}`;
}
async function open(secret, token) {
  if (typeof token !== 'string') return null;
  const [body, signature, extra] = token.split('.');
  if (!body || !signature || extra !== undefined) return null;
  if (!same(b64url(await hmac(secret, body)), signature)) return null;
  try {
    const payload = JSON.parse(new TextDecoder().decode(unb64url(body)));
    return payload.x > Date.now() / 1000 ? payload : null;
  } catch { return null; }
}
async function codeFor(secret, challenge) {
  const bytes = await hmac(secret, `code:${challenge}`);
  const value = ((bytes[0] << 24 | bytes[1] << 16 | bytes[2] << 8 | bytes[3]) >>> 0) % 100_000_000;
  return String(value).padStart(8, '0');
}
function readCookie(request, name) {
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return '';
}
const adminEmail = env => (typeof env.ADMIN_EMAIL === 'string' ? env.ADMIN_EMAIL.trim().toLowerCase() : '');
const secretReady = env => typeof env.ADMIN_SECRET === 'string' && env.ADMIN_SECRET.length >= 32 && Boolean(adminEmail(env));

async function session(request, env) {
  const token = readCookie(request, COOKIE);
  const payload = secretReady(env) ? await open(env.ADMIN_SECRET, token) : null;
  const email = payload?.s === 'admin' ? normaliseEmail(payload.e) : '';
  const access = await adminAccess(env, email);
  const revoked = access.role === 'editor' && access.grant !== payload?.g;
  return { ...access, role: revoked ? null : access.role, email, token };
}

async function limited(request, env, scope) {
  if (!env.ADMIN_LIMIT) return false;
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  const { success } = await env.ADMIN_LIMIT.limit({ key: `${scope}:${ip}` });
  return !success;
}

async function sendCode(env, recipient, code) {
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: env.MAIL_FROM || 'VARTA Admin <onboarding@resend.dev>',
      reply_to: env.MAIL_REPLY_TO || 'squargraph@gmail.com',
      to: [recipient],
      subject: `Your VARTA admin code: ${code}`,
      text: `Your sign-in code is ${code}\n\nIt works for 10 minutes. If you did not ask for it, ignore this email.\n\nVARTA by SQUARGRAPH™`
    })
  });
  return response.ok;
}

const editorReads = new Set(['config', 'catalogue', 'history', 'covers']);

async function handleApi(request, env, route, url, ctx) {
  if (route === 'session' && request.method === 'GET') {
    const active = await session(request, env);
    return json({ signedIn: Boolean(active.role), role: active.role, adminToolsReady: active.ready,
      publishingReady: active.role === 'owner' && await publishingReady(env),
      ready: secretReady(env) && Boolean(env.GITHUB_TOKEN) && Boolean(env.RESEND_API_KEY) });
  }
  if (request.method !== 'GET' && request.headers.get('Origin') !== url.origin) return fail('Blocked', 403);

  const now = Math.floor(Date.now() / 1000);
  if (route === 'request-code' && request.method === 'POST') {
    if (!secretReady(env) || !env.RESEND_API_KEY) return fail('Admin sign-in is not set up yet', 503);
    const body = await request.json().catch(() => ({}));
    const email = normaliseEmail(body?.email);
    const emailHash = await authRateId(env, `email:${email}`);
    if (await limited(request, env, `code:${emailHash}`)) return fail('Too many attempts. Wait a minute.', 429);
    const access = await adminAccess(env, email);
    const challenge = await sign(env.ADMIN_SECRET, {
      s: 'admin-code', a: await challengeId(env, email, access.grant), x: now + CODE_TTL, n: b64url(crypto.getRandomValues(new Uint8Array(12))),
    });
    if (access.ready) {
      const minuteEnd = now - now % 60 + 60;
      const floodCount = await countAdminAuth(env, 'request:global', minuteEnd, FLOOD_REQUESTS_PER_MINUTE);
      if (floodCount === 1) await pruneAdminAuth(env, now);
      // Bound new counter rows during a flood and preserve the generic response.
      // The Owner and listed Editors still use their own address budgets.
      if (!floodCount && !access.role) return json({ challenge });
      if (!await countAdminAuth(env, `request:${emailHash}`, minuteEnd, REQUESTS_PER_ADDRESS)) return json({ challenge });
    }
    if (access.role) {
      async function deliver() {
        const hourEnd = now - now % 3600 + 3600;
        if (!access.ready || await countAdminAuth(env, `delivery:${emailHash}`, hourEnd, DELIVERIES_PER_ADDRESS)) {
          await sendCode(env, email, await codeFor(env.ADMIN_SECRET, challenge));
        }
      }
      const delivery = deliver().catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(delivery);
      else await delivery;
    }
    return json({ challenge });
  }
  if (route === 'verify' && request.method === 'POST') {
    if (!secretReady(env)) return fail('Admin sign-in is not set up yet', 503);
    const body = await request.json().catch(() => ({}));
    const email = normaliseEmail(body?.email ?? adminEmail(env));
    const payload = await open(env.ADMIN_SECRET, body?.challenge);
    const incorrect = () => fail('That code is wrong or has expired.', 401);
    if (!payload) return incorrect();
    const access = await adminAccess(env, email);
    const matches = payload.s === 'admin-code' ? same(payload.a ?? '', await challengeId(env, email, access.grant)) :
      access.role === 'owner' && payload.s === undefined && payload.e === email;
    if (!access.role || !matches) return incorrect();
    const checkHash = await authRateId(env, `challenge:${body.challenge}`);
    if (await limited(request, env, `verify:${checkHash}`) ||
        (access.ready && !await countAdminAuth(env, `verify:${checkHash}`, payload.x, CHECKS_PER_CHALLENGE))) {
      return fail('Too many attempts. Request a new code.', 429);
    }
    const entered = text(body?.code, 12).replace(/\s/g, '');
    if (!same(await codeFor(env.ADMIN_SECRET, body.challenge), entered)) return incorrect();
    const token = await sign(env.ADMIN_SECRET, { s: 'admin', e: email, g: access.grant, n: crypto.randomUUID(), x: now + SESSION_TTL });
    return json({ ok: true, role: access.role, adminToolsReady: access.ready,
      publishingReady: access.role === 'owner' && await publishingReady(env) }, 200,
      { 'Set-Cookie': `${COOKIE}=${token}; Max-Age=${SESSION_TTL}; Path=/; HttpOnly; Secure; SameSite=Strict` });
  }
  if (route === 'logout' && request.method === 'POST') {
    return json({ ok: true }, 200, { 'Set-Cookie': `${COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict` });
  }

  const active = await session(request, env);
  if (!active.role) return fail('Sign in required', 401);
  if (active.role === 'editor' && (request.method !== 'GET' || !editorReads.has(route))) {
    return fail('Editors have read-only access to content.', 403);
  }
  if (route === 'social-publications' || route.startsWith('social-publications/')) {
    return handleSocialPublishing(request, env, route);
  }
  if (route === 'analytics' || route === 'analytics.csv') return analyticsReport(request, env, url, route.endsWith('.csv'));
  if (ownerTools.has(route)) return handleAdminTools(request, env, active, route, url);
  if (route.startsWith('drafts') || route.startsWith('staged-artwork/') || route.startsWith('archived-artwork/') ||
      ((route === 'config' || route === 'catalogue' || route === 'covers') && request.method !== 'GET') ||
      (route === 'covers' && url.searchParams.has('staged'))) {
    if (active.role !== 'owner') return fail('Owner access required.', 403);
    return handlePublishing(request, env, active, route, url);
  }
  if (!env.GITHUB_TOKEN) return fail('GitHub access is not set up yet', 503);

  try {
    if (route === 'config' && request.method === 'GET') {
      const ref = url.searchParams.get('ref');
      if (ref && !/^[0-9a-f]{7,40}$/.test(ref)) return fail('Bad version');
      let file;
      try { file = await gh(env, `contents/${CONFIG_PATH}?ref=${ref || BRANCH}`); } catch (e) { if (e.status === 404) return json({ config: normaliseConfig({}) }); throw e; }
      let stored = {};
      try { stored = JSON.parse(fromB64(file.content)); } catch {}
      if (stored.version !== 2) {
        const ids = Object.keys({ ...stored.covers, ...stored.links });
        stored = { ...stored, overrides: Object.fromEntries(ids.map(id => [id, { cover: stored.covers?.[id], link: stored.links?.[id] }])) };
      }
      return json({ config: normaliseConfig(stored) });
    }
    if (route === 'catalogue' && request.method === 'GET') {
      let file;
      try { file = await gh(env, `contents/${CATALOGUE_PATH}?ref=${BRANCH}`); } catch (e) { if (e.status === 404) return json({ catalogue: normaliseCatalogue({}) }); throw e; }
      let stored = {};
      try { stored = JSON.parse(fromB64(file.content)); } catch {}
      return json({ catalogue: normaliseCatalogue(stored) });
    }
    if (route === 'history' && request.method === 'GET') {
      const list = await gh(env, `commits?path=${CONFIG_PATH}&sha=${BRANCH}&per_page=15`);
      return json({ commits: list.map(c => ({ sha: c.sha, date: c.commit.committer.date, message: c.commit.message.split('\n')[0], url: c.html_url })) });
    }
    if (route === 'covers' && request.method === 'GET') {
      let list = [];
      try { list = await gh(env, `contents/assets/covers?ref=${BRANCH}`); } catch (e) { if (e.status !== 404) throw e; }
      return json({ covers: list.filter(f => f.type === 'file' && localCover.test('/' + f.path)).map(f => ({ path: '/' + f.path, size: f.size })) });
    }
  } catch (error) {
    return fail(error.status === 401 || error.status === 403 ? 'GitHub refused access. The token may have expired.' : `Could not complete: ${error.message}`, 502);
  }
  return fail('Not found', 404);
}

export async function handleAdmin(request, env, ctx) {
  const url = new URL(request.url);
  const route = url.pathname.replace(/^\/api\/admin\/?/, '').replace(/\/$/, '');
  try { return await handleApi(request, env, route, url, ctx); }
  catch { return fail('Admin is temporarily unavailable. Try again shortly.', 503); }
}

export async function handleAdminPreview(request, env) {
  try {
    const active = await session(request, env);
    return await handleDraftPreview(request, env, active);
  } catch {
    return new Response('Preview temporarily unavailable.', {
      status: 503, headers: { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' },
    });
  }
}

export { sign, open, codeFor, readCookie, json, fail, same, b64url, text as cleanText, normaliseConfig, normaliseCatalogue };
