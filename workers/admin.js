import { adminAccess, auditedContent, authRateId, challengeId, countAdminAuth, normaliseEmail, pruneAdminAuth } from './admin-access.js';
import { handleAdminTools, ownerTools } from './admin-tools.js';
import { analyticsReport } from './analytics.js';
import { validAgeRating } from '../assets/js/screen-age.js';
import { catalogueTeasers } from '../assets/js/screen-schedule.js';

// Admin API for watch.squargraph.com. The configured Owner and listed Editors sign in by email code.
// Variable: ADMIN_EMAIL (Owner). Optional: MAIL_FROM.
// Secrets (set in Cloudflare, never in the repo): ADMIN_SECRET (32+ chars), GITHUB_TOKEN, RESEND_API_KEY.
// Optional binding: ADMIN_LIMIT (Workers rate limiting).
const REPO = 'singhsaurabhsohan/SQUARGRAPH-Screen';
const BRANCH = 'main';
const CONFIG_PATH = 'assets/data/covers.json';
const CATALOGUE_PATH = 'assets/data/catalogue.json';
const CODE_TTL = 10 * 60;
const REQUESTS_PER_ADDRESS = 30;
const FLOOD_REQUESTS_PER_MINUTE = 300;
const DELIVERIES_PER_ADDRESS = 10;
const CHECKS_PER_CHALLENGE = 10;
const SESSION_TTL = 12 * 60 * 60;
const COOKIE = '__Host-varta_admin';
const MAX_COVER_BYTES = 1_500_000;
const videoId = /^[\w-]{11}$/;
const localCover = /^\/assets\/covers\/[\w.-]+\.(?:webp|jpg|png)$/;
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
  const payload = secretReady(env) ? await open(env.ADMIN_SECRET, readCookie(request, COOKIE)) : null;
  const email = payload?.s === 'admin' ? normaliseEmail(payload.e) : '';
  const access = await adminAccess(env, email);
  const revoked = access.role === 'editor' && access.grant !== payload?.g;
  return { ...access, role: revoked ? null : access.role, email };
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

// ---- GitHub ----
async function gh(env, path, init = {}) {
  const response = await fetch(`https://api.github.com/repos/${REPO}/${path}`, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json', Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      'User-Agent': 'varta-admin', 'X-GitHub-Api-Version': '2022-11-28',
      ...(init.body ? { 'Content-Type': 'application/json' } : {})
    }
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw Object.assign(new Error(detail.message || `GitHub ${response.status}`), { status: response.status });
  }
  return response.status === 204 ? null : response.json();
}
const fromB64 = value => new TextDecoder().decode(Uint8Array.from(atob(value.replace(/\n/g, '')), c => c.charCodeAt(0)));
const toB64 = value => { let s = ''; encoder.encode(value).forEach(b => { s += String.fromCharCode(b); }); return btoa(s); };
async function currentSha(env, path) {
  try { return (await gh(env, `contents/${path}?ref=${BRANCH}`)).sha; } catch (e) { if (e.status === 404) return undefined; throw e; }
}
async function commit(env, path, content, message, previouslyReadSha) {
  const sha = previouslyReadSha === undefined ? await currentSha(env, path) : previouslyReadSha;
  return gh(env, `contents/${path}`, { method: 'PUT', body: JSON.stringify({ message, content, branch: BRANCH, ...(sha ? { sha } : {}) }) });
}

// ---- settings validation ----
const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
function link(value) {
  const v = text(value, 500);
  if (!v) return '';
  if (videoId.test(v)) return v;
  try { const url = new URL(v); if (url.protocol === 'https:' && !url.username && !url.password) return url.href; } catch {}
  throw new Error(`Invalid link: ${v.slice(0, 60)}`);
}
const cover = value => { const v = text(value, 200); if (v && !localCover.test(v)) throw new Error('Invalid cover path'); return v; };
const httpsUrl = value => {
  const v = text(value, 300);
  if (!v) return '';
  try { const url = new URL(v); if (url.protocol === 'https:' && !url.username && !url.password) return url.href; } catch {}
  throw new Error(`Invalid link: ${v.slice(0, 60)}`);
};
const focus = value => (['top', 'center', 'bottom'].includes(value) ? value : 'center');
const idList = (value, max) => [...new Set((Array.isArray(value) ? value : []).filter(id => typeof id === 'string' && videoId.test(id)))].slice(0, max);
const day = value => { const v = text(value, 10); if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error('Dates must be YYYY-MM-DD'); return v; };

export function normaliseConfig(input) {
  if (!input || typeof input !== 'object') throw new Error('Invalid settings');
  const interval = Number(input.interval);
  const overrides = {};
  const source = input.overrides && typeof input.overrides === 'object' ? input.overrides : {};
  for (const [id, item] of Object.entries(source).slice(0, 80)) {
    if (!videoId.test(id) || !item || typeof item !== 'object') continue;
    const entry = { cover: cover(item.cover), link: link(item.link), button: text(item.button, 20), hidden: item.hidden === true, focus: focus(item.focus) };
    if (entry.cover || entry.link || entry.button || entry.hidden || entry.focus !== 'center') overrides[id] = entry;
  }
  const slides = (Array.isArray(input.slides) ? input.slides : []).slice(0, 12).map(slide => {
    const title = text(slide?.title, 120);
    if (!title) throw new Error('Every manual slide needs a title');
    return { title, label: text(slide.label, 40), cover: cover(slide.cover), link: link(slide.link), button: text(slide.button, 20), focus: focus(slide.focus),
      enabled: slide.enabled !== false, from: day(slide.from), to: day(slide.to) };
  });
  const note = input.announcement && typeof input.announcement === 'object' ? input.announcement : {};
  const social = input.social && typeof input.social === 'object' ? input.social : {};
  const sections = input.sections && typeof input.sections === 'object' ? input.sections : {};
  const shade = Number(input.shade);
  return {
    version: 2,
    announcement: { enabled: note.enabled === true, text: text(note.text, 160), link: httpsUrl(note.link), from: day(note.from), to: day(note.to) },
    social: { instagram: httpsUrl(social.instagram), facebook: httpsUrl(social.facebook) },
    sections: Object.fromEntries(['latest', 'popular', 'playlists'].map(key => [key, { show: sections[key]?.show !== false, title: text(sections[key]?.title, 40) }])),
    hiddenVideos: idList(input.hiddenVideos, 200),
    pinnedVideos: idList(input.pinnedVideos, 6),
    shade: Number.isFinite(shade) && shade > 0 ? Math.min(100, Math.max(50, Math.round(shade))) : 100,
    mode: input.mode === 'manual' ? 'manual' : 'auto',
    autoplay: input.autoplay !== false,
    interval: Number.isFinite(interval) && interval > 0 ? Math.min(30, Math.max(3, interval)) : 6.5,
    overrides, slides
  };
}

const slugify = value => text(value, 80).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
function catalogueMetadata(item) {
  const year = Math.round(Number(item.year));
  const duration = item.duration;
  const trailer = typeof item.trailer === 'string' ? item.trailer.trim() : '';
  if ((item.trailer != null && typeof item.trailer !== 'string') || (trailer && !videoId.test(trailer))) throw new Error('Trailer must be a YouTube video ID');
  const rating = item.rating == null || item.rating === '' ? null : item.rating;
  if (rating !== null && !validAgeRating(rating)) throw new Error('Invalid age rating');
  const tags = [...new Set((Array.isArray(item.tags) ? item.tags.slice(0, 20) : [])
    .map(tag => text(tag, 40).toLowerCase()).filter(Boolean))];
  return {
    description: text(item.description, 400), genre: text(item.genre, 30),
    year: year >= 1900 && year <= 2100 ? year : 0,
    cover: cover(item.cover), published: item.published !== false,
    ...(Number.isInteger(duration) && duration > 0 && duration <= 86400 ? { duration } : {}),
    ...(tags.length ? { tags } : {}),
    ...(trailer ? { trailer } : {}),
    ...(rating ? { rating } : {}),
  };
}

export function normaliseCatalogue(input) {
  if (!input || typeof input !== 'object') throw new Error('Invalid catalogue');
  const used = new Set();
  const series = (Array.isArray(input.series) ? input.series : []).slice(0, 40).map(item => {
    const title = text(item?.title, 80);
    if (!title) throw new Error('Every series needs a title');
    let id = slugify(item.id) || slugify(title) || 'series';
    for (let n = 2; used.has(id); n++) id = `${slugify(item.id) || slugify(title) || 'series'}-${n}`;
    used.add(id);
    const seen = new Set();
    const episodes = (Array.isArray(item.episodes) ? item.episodes : []).slice(0, 200).flatMap(ep => {
      const video = typeof ep?.video === 'string' ? ep.video.trim() : '';
      if (!videoId.test(video) || seen.has(video)) return [];
      seen.add(video);
      const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v)) || lo));
      const rating = ep.rating == null || ep.rating === '' ? null : ep.rating;
      if (rating !== null && !validAgeRating(rating)) throw new Error('Invalid episode age rating');
      return [{ video, title: text(ep.title, 120), ...(rating ? { rating } : {}), season: clamp(ep.season, 1, 50), number: clamp(ep.number, 1, 999) }];
    });
    return { id, title, ...catalogueMetadata(item), episodes };
  });
  const titleIds = new Set();
  const titles = (Array.isArray(input.titles) ? input.titles : []).slice(0, 250).map(item => {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    const title = text(item?.title, 120);
    if (!videoId.test(id) || !title) throw new Error('Every catalogue title needs a YouTube ID and title');
    if (titleIds.has(id)) throw new Error('Duplicate catalogue title');
    titleIds.add(id);
    return { id, title, ...catalogueMetadata(item) };
  });
  return { version: 1, series, titles, upcoming: catalogueTeasers(input.upcoming) };
}

function isWebp(bytes) {
  const head = String.fromCharCode(...bytes.slice(0, 12));
  return head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP';
}

const editorReads = new Set(['config', 'catalogue', 'history', 'covers']);

async function handleApi(request, env, route, url, ctx) {
  if (route === 'session' && request.method === 'GET') {
    const active = await session(request, env);
    return json({ signedIn: Boolean(active.role), role: active.role, adminToolsReady: active.ready,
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
    const token = await sign(env.ADMIN_SECRET, { s: 'admin', e: email, g: access.grant, x: now + SESSION_TTL });
    return json({ ok: true, role: access.role, adminToolsReady: access.ready }, 200,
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
  if (route === 'analytics' || route === 'analytics.csv') return analyticsReport(request, env, url, route.endsWith('.csv'));
  if (ownerTools.has(route)) return handleAdminTools(request, env, active, route, url);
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
    if (route === 'config' && request.method === 'PUT') {
      let config;
      try { config = normaliseConfig(await request.json()); } catch (e) { return fail(e.message); }
      await auditedContent(env, active, 'config.update', CONFIG_PATH,
        () => commit(env, CONFIG_PATH, toB64(JSON.stringify(config, null, 2) + '\n'), 'Admin: update hero and settings'));
      return json({ ok: true, config });
    }
    if (route === 'catalogue' && request.method === 'GET') {
      let file;
      try { file = await gh(env, `contents/${CATALOGUE_PATH}?ref=${BRANCH}`); } catch (e) { if (e.status === 404) return json({ catalogue: normaliseCatalogue({}) }); throw e; }
      let stored = {};
      try { stored = JSON.parse(fromB64(file.content)); } catch {}
      return json({ catalogue: normaliseCatalogue(stored) });
    }
    if (route === 'catalogue' && request.method === 'PUT') {
      let input;
      try { input = await request.json(); } catch { return fail('Invalid catalogue'); }
      let previousSha;
      const optional = ['titles', 'upcoming'].filter(key => input && typeof input === 'object' && !Object.hasOwn(input, key));
      if (optional.length) {
        const stored = await gh(env, `contents/${CATALOGUE_PATH}?ref=${BRANCH}`).catch(error => {
          if (error.status !== 404) throw error;
          return null;
        });
        previousSha = stored?.sha ?? null;
        if (stored?.content) {
          const current = JSON.parse(fromB64(stored.content));
          for (const key of optional) input[key] = current[key];
        }
      }
      let catalogue;
      try { catalogue = normaliseCatalogue(input); } catch (e) { return fail(e.message); }
      await auditedContent(env, active, 'catalogue.update', CATALOGUE_PATH,
        () => commit(env, CATALOGUE_PATH, toB64(JSON.stringify(catalogue, null, 2) + '\n'), 'Admin: update series catalogue', previousSha));
      return json({ ok: true, catalogue });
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
    if (route === 'covers' && request.method === 'POST') {
      const body = await request.json().catch(() => ({}));
      let bytes;
      try { bytes = Uint8Array.from(atob(String(body.data || '')), c => c.charCodeAt(0)); } catch { return fail('Bad image'); }
      if (!bytes.length || bytes.length > MAX_COVER_BYTES) return fail('Image must be under 1.5 MB');
      if (!isWebp(bytes)) return fail('Cover must be a WebP image');
      const slug = text(body.name, 60).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'cover';
      const path = `assets/covers/${slug}-${Date.now().toString(36)}.webp`;
      await auditedContent(env, active, 'cover.upload', path, () => commit(env, path, String(body.data), `Admin: add cover ${slug}`));
      return json({ ok: true, path: '/' + path });
    }
    if (route === 'covers' && request.method === 'DELETE') {
      const body = await request.json().catch(() => ({}));
      if (!localCover.test(String(body.path || ''))) return fail('Bad path');
      const path = body.path.slice(1);
      const sha = await currentSha(env, path);
      if (!sha) return fail('Not found', 404);
      await auditedContent(env, active, 'cover.delete', path, () => gh(env, `contents/${path}`,
        { method: 'DELETE', body: JSON.stringify({ message: `Admin: remove cover ${path.split('/').pop()}`, sha, branch: BRANCH }) }));
      return json({ ok: true });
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

export { sign, open, codeFor, readCookie, json, fail, same, b64url, text as cleanText };
