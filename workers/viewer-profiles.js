import { sign, open, codeFor, readCookie, json, fail, same, b64url, cleanText } from './admin.js';
import { validAgeRating } from '../assets/js/screen-age.js';
import { cleanProfileLibrary, mergeProfileLibrary } from '../assets/js/screen-profile-library.js';

const PROFILE_COOKIE = '__Host-varta_profile';
const defaultProfile = 'default';
const avatars = ['sun', 'moon', 'star', 'leaf', 'wave', 'spark'];
const pinPattern = /^\d{4,8}$/;
const lockoutSeconds = 15 * 60;
const pinIterations = 100_000;
const encoder = new TextEncoder();
const cookieOptions = 'Path=/; HttpOnly; Secure; SameSite=Strict';

const parseJson = data => { try { return JSON.parse(data ?? '{}'); } catch { return {}; } };
const profileKey = env => `${env.ADMIN_SECRET}:varta-profile`;
const resetKey = env => `${env.ADMIN_SECRET}:varta-pin-reset`;
const missingProfileTable = error => /no such table:\s*(?:main\.)?viewer_profiles\b/i.test(error?.message ?? '');

export async function hasProfileTables(env) {
  return Boolean(await env.VIEWERS.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'viewer_profiles'").first());
}

export function emptyProfileCookie() {
  return `${PROFILE_COOKIE}=; Max-Age=0; ${cookieOptions}`;
}

export function profileState(row) {
  return { id: row.id, nickname: row.nickname, avatar: row.avatar, ageLimit: row.age_limit, autoplay: Boolean(row.autoplay), locked: Boolean(row.pin_hash) };
}

async function createDefault(env, user) {
  const legacy = await env.VIEWERS.prepare('SELECT data, updated_at FROM viewer_data WHERE user_id = ?').bind(user).first();
  const library = cleanProfileLibrary(parseJson(legacy?.data), legacy?.updated_at ? legacy.updated_at * 1000 : Date.now());
  await env.VIEWERS.prepare(`INSERT OR IGNORE INTO viewer_profiles (user_id, id, slot, nickname, avatar, library)
    SELECT id, 'default', 0, 'My profile', 'sun', ? FROM users WHERE id = ?`).bind(JSON.stringify(library), user).run();
}

const lookup = (env, user, id) => env.VIEWERS.prepare('SELECT * FROM viewer_profiles WHERE user_id = ? AND id = ?').bind(user, id).first();

export async function activeProfile(request, env, user) {
  const selection = await open(profileKey(env), readCookie(request, PROFILE_COOKIE));
  const id = selection?.u === user && selection?.s === 'profile' ? selection.id : defaultProfile;
  return (await lookup(env, user, id)) ?? (id !== defaultProfile ? await lookup(env, user, defaultProfile) : null);
}

async function profileResponse(request, env, user, profile, headers) {
  profile ??= await activeProfile(request, env, user);
  if (!profile) return fail('Sign in required', 401);
  const result = await env.VIEWERS.prepare(`SELECT id, nickname, avatar, age_limit, autoplay, pin_hash
    FROM viewer_profiles WHERE user_id = ? ORDER BY slot`).bind(user).all();
  return json({
    available: true, active: profileState(profile), profiles: result.results.map(profileState),
    library: cleanProfileLibrary(parseJson(profile.library)), revision: profile.revision,
  }, 200, headers);
}

async function selectProfile(env, viewer, id) {
  const token = await sign(profileKey(env), { s: 'profile', u: viewer.u, id, x: viewer.x });
  return { 'Set-Cookie': `${PROFILE_COOKIE}=${token}; Max-Age=${Math.max(0, viewer.x - Math.floor(Date.now() / 1000))}; ${cookieOptions}` };
}

async function pinHash(env, pin, salt) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(`${env.ADMIN_SECRET}:varta-pin:${pin}`), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: encoder.encode(salt), iterations: pinIterations }, key, 256);
  return b64url(bits);
}

async function newPin(env, pin) {
  if (typeof pin !== 'string' || !pinPattern.test(pin)) return null;
  const salt = b64url(crypto.getRandomValues(new Uint8Array(16)));
  return { salt, hash: await pinHash(env, pin, salt) };
}

function lockedResponse(until, now) {
  return json({ error: 'Too many attempts. Try again in 15 minutes or reset the PIN by email.' }, 429, { 'Retry-After': String(Math.max(1, until - now)) });
}

async function authorisePin(env, row, pin, now) {
  if (!row.pin_hash) return null;
  if (row.pin_locked_until > now) return lockedResponse(row.pin_locked_until, now);
  const candidate = typeof pin === 'string' && pinPattern.test(pin) ? await pinHash(env, pin, row.pin_salt) : '';
  if (same(row.pin_hash, candidate)) {
    const result = await env.VIEWERS.prepare(`UPDATE viewer_profiles SET pin_failures = 0, pin_locked_until = 0
      WHERE user_id = ? AND id = ? AND pin_hash = ? AND pin_locked_until <= ? RETURNING id`).bind(row.user_id, row.id, row.pin_hash, now).first();
    return result ? null : fail('The PIN state changed. Try again shortly.', 409);
  }
  const result = await env.VIEWERS.prepare(`UPDATE viewer_profiles SET
      pin_locked_until = CASE WHEN (CASE WHEN pin_locked_until > 0 THEN 0 ELSE pin_failures END) >= 4 THEN ? ELSE 0 END,
      pin_failures = CASE WHEN pin_locked_until > 0 THEN 1 ELSE pin_failures + 1 END
    WHERE user_id = ? AND id = ? AND pin_hash = ? AND pin_locked_until <= ?
    RETURNING pin_locked_until`).bind(now + lockoutSeconds, row.user_id, row.id, row.pin_hash, now).first();
  if (!result) {
    const latest = await lookup(env, row.user_id, row.id);
    return latest?.pin_locked_until > now ? lockedResponse(latest.pin_locked_until, now) : fail('The PIN state changed. Try again shortly.', 409);
  }
  return result.pin_locked_until > now ? lockedResponse(result.pin_locked_until, now) : fail('The profile PIN is incorrect.', 403);
}

function profileFields(body) {
  const nickname = cleanText(body.nickname, 32);
  return nickname && avatars.includes(body.avatar) && (!body.ageLimit || validAgeRating(body.ageLimit))
    ? { nickname, avatar: body.avatar, ageLimit: body.ageLimit || null, autoplay: body.autoplay !== false ? 1 : 0 } : null;
}

async function requestReset(env, viewer, profile, now, sendCode) {
  if (!env.RESEND_API_KEY) return fail('Email is not available. Try again shortly.', 503);
  if (!profile.pin_hash) return fail('This profile has no PIN.');
  const user = await env.VIEWERS.prepare('SELECT email FROM users WHERE id = ?').bind(viewer.u).first();
  if (!user) return fail('Sign in required', 401);
  const result = await env.VIEWERS.prepare(`INSERT INTO login_codes (email, requested_at)
    SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM login_codes WHERE email = ? AND requested_at > ?)
      AND (SELECT COUNT(*) FROM login_codes WHERE requested_at > ?) < 80
    RETURNING requested_at`).bind(user.email, now, user.email, now - 60, now - 86400).first();
  if (!result) return fail('Email codes are temporarily limited. Try again shortly.', 429);
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(16)));
  await env.VIEWERS.prepare('UPDATE viewer_profiles SET reset_nonce = ?, reset_failures = 0 WHERE user_id = ? AND id = ?')
    .bind(nonce, viewer.u, profile.id).run();
  const challenge = await sign(resetKey(env), { s: 'pin-reset', u: viewer.u, id: profile.id, n: nonce, x: now + 600 });
  const sent = await sendCode(env, user.email, await codeFor(resetKey(env), challenge), 'reset your profile PIN');
  return sent ? json({ challenge }) : fail('The code could not be sent. Try again shortly.', 503);
}

async function verifyReset(env, viewer, profile, body) {
  const payload = await open(resetKey(env), body.challenge);
  const code = cleanText(body.code, 12).replace(/\s/g, '');
  if (payload?.s !== 'pin-reset' || payload.u !== viewer.u || payload.id !== profile.id ||
      !profile.reset_nonce || payload.n !== profile.reset_nonce || profile.reset_failures >= 5) {
    return fail('This reset has expired. Request a new code.', 400);
  }
  if (!same(await codeFor(resetKey(env), body.challenge), code)) {
    await env.VIEWERS.prepare('UPDATE viewer_profiles SET reset_failures = reset_failures + 1 WHERE user_id = ? AND id = ? AND reset_nonce = ? AND reset_failures < 5')
      .bind(viewer.u, profile.id, payload.n).run();
    return fail('That code is wrong or has expired.', 401);
  }
  const pin = await newPin(env, body.newPin);
  if (!pin) return fail('Enter a new PIN with 4 to 8 digits.');
  const updated = await env.VIEWERS.prepare(`UPDATE viewer_profiles SET pin_hash = ?, pin_salt = ?, pin_failures = 0, pin_locked_until = 0,
    reset_nonce = NULL, reset_failures = 0
    WHERE user_id = ? AND id = ? AND reset_nonce = ? AND reset_failures < 5 RETURNING id`)
    .bind(pin.hash, pin.salt, viewer.u, profile.id, payload.n).first();
  return updated ? json({ ok: true }) : fail('This reset has expired. Request a new code.', 400);
}

export async function handleProfiles(request, env, viewer, route, now, sendCode) {
  if (!viewer) return fail('Sign in required', 401);
  const method = request.method;
  let active;
  try {
    active = await activeProfile(request, env, viewer.u);
    if (!active) {
      await createDefault(env, viewer.u);
      active = await activeProfile(request, env, viewer.u);
    }
  } catch (error) {
    if (!missingProfileTable(error)) throw error;
    return route === 'profiles' && method === 'GET' ? json({ available: false }) : fail('Profiles are temporarily unavailable. Try again shortly.', 503);
  }
  if (!active) return fail('Sign in required', 401);
  if (route === 'profiles' && method === 'GET') return profileResponse(request, env, viewer.u, active);
  if (method !== 'POST' && method !== 'PUT') return fail('Not found', 404);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') return fail('Invalid request.');
  if (body.profileId !== active.id) return fail('The active profile changed. Refresh and try again.', 409);

  if (route === 'profiles/library' && method === 'PUT') {
    if (!Number.isInteger(body.revision) || typeof body.library !== 'object' || !body.library) return fail('Invalid library.');
    if (JSON.stringify(body.library).length > 140_000) return fail('The library is too large.', 413);
    if (body.revision !== active.revision) return json({ error: 'The library changed.', library: cleanProfileLibrary(parseJson(active.library)), revision: active.revision }, 409);
    let library;
    try { library = mergeProfileLibrary(parseJson(active.library), body.library); }
    catch (error) { return fail(error.message, 429); }
    const saved = await env.VIEWERS.prepare(`UPDATE viewer_profiles SET library = ?, revision = revision + 1
      WHERE user_id = ? AND id = ? AND revision = ? RETURNING revision`)
      .bind(JSON.stringify(library), viewer.u, active.id, body.revision).first();
    if (saved) return json({ library, revision: saved.revision });
    const current = await lookup(env, viewer.u, active.id);
    return json({ error: 'The library changed.', library: cleanProfileLibrary(parseJson(current?.library)), revision: current?.revision }, 409);
  }

  if (method !== 'POST') return fail('Not found', 404);
  if (route === 'profiles/reset/request') return requestReset(env, viewer, active, now, sendCode);
  if (route === 'profiles/reset/verify') return verifyReset(env, viewer, active, body);
  if (!['profiles/activate', 'profiles/create', 'profiles/edit', 'profiles/delete'].includes(route)) return fail('Not found', 404);
  const refused = await authorisePin(env, active, body.pin, now);
  if (refused) return refused;

  if (route === 'profiles/activate') {
    const next = typeof body.id === 'string' ? await lookup(env, viewer.u, body.id) : null;
    if (!next) return fail('Profile not found.', 404);
    return profileResponse(request, env, viewer.u, next, await selectProfile(env, viewer, next.id));
  }
  if (route === 'profiles/delete') {
    if (active.slot === 0) return fail('The default profile can be edited. Delete the account to remove it.');
    await env.VIEWERS.prepare('DELETE FROM viewer_profiles WHERE user_id = ? AND id = ?').bind(viewer.u, active.id).run();
    return profileResponse(request, env, viewer.u, await lookup(env, viewer.u, defaultProfile), { 'Set-Cookie': emptyProfileCookie() });
  }
  const fields = profileFields(body);
  if (!fields) return fail('Enter a nickname and select a valid avatar and age limit.');
  const replacement = body.newPin ? await newPin(env, body.newPin) : null;
  if (body.newPin && !replacement) return fail('Enter a PIN with 4 to 8 digits.');
  if (route === 'profiles/create') {
    if (fields.ageLimit && !replacement) return fail('Set a PIN for a restricted profile.');
    const created = await env.VIEWERS.prepare(`INSERT INTO viewer_profiles (user_id, id, slot, nickname, avatar, age_limit, autoplay, pin_hash, pin_salt)
      SELECT ?, ?, slot, ?, ?, ?, ?, ?, ? FROM (SELECT 1 AS slot UNION ALL SELECT 2 UNION ALL SELECT 3)
      WHERE slot NOT IN (SELECT slot FROM viewer_profiles WHERE user_id = ?) ORDER BY slot LIMIT 1 RETURNING id`)
      .bind(viewer.u, crypto.randomUUID(), fields.nickname, fields.avatar, fields.ageLimit, fields.autoplay, replacement?.hash ?? null, replacement?.salt ?? null, viewer.u).first();
    return created ? profileResponse(request, env, viewer.u, active) : fail('Each account can have up to four profiles.', 409);
  }
  if (fields.ageLimit && !replacement && !active.pin_hash) return fail('Set a PIN for a restricted profile.');
  const edited = await env.VIEWERS.prepare(`UPDATE viewer_profiles SET nickname = ?, avatar = ?, age_limit = ?, autoplay = ?, pin_hash = ?, pin_salt = ?,
      reset_nonce = NULL, reset_failures = 0
    WHERE user_id = ? AND id = ? AND pin_hash IS ? RETURNING *`)
    .bind(fields.nickname, fields.avatar, fields.ageLimit, fields.autoplay,
      fields.ageLimit ? replacement?.hash ?? active.pin_hash : null,
      fields.ageLimit ? replacement?.salt ?? active.pin_salt : null, viewer.u, active.id, active.pin_hash).first();
  return edited ? profileResponse(request, env, viewer.u, edited) : fail('The profile changed. Try again shortly.', 409);
}
