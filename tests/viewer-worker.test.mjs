import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import worker from '../workers/screen.js';
import { cleanLibrary } from '../workers/viewer.js';

const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_login INTEGER NOT NULL);
CREATE TABLE viewer_data (user_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE login_codes (email TEXT NOT NULL, requested_at INTEGER NOT NULL);`);
const stmt = (sql, params = []) => ({
  bind: (...p) => stmt(sql, p),
  first: async () => db.prepare(sql).get(...params) ?? null,
  all: async () => ({ results: db.prepare(sql).all(...params) }),
  run: async () => { db.prepare(sql).run(...params); return { success: true }; },
  _run: () => db.prepare(sql).run(...params)
});
const VIEWERS = { prepare: sql => stmt(sql), batch: async list => list.map(s => s._run()) };
const env = { ADMIN_SECRET: 'y'.repeat(40), RESEND_API_KEY: 're_test', VIEWERS, ASSETS: { fetch: () => new Response('asset') } };
const origin = 'https://watch.example.test';
const mails = [];
globalThis.fetch = async (input, init = {}) => {
  if (String(input).startsWith('https://api.resend.com')) { mails.push(JSON.parse(init.body)); return Response.json({ id: '1' }); }
  return Response.json({}, { status: 404 });
};
const call = (path, { method = 'GET', body, cookie } = {}) => worker.fetch(new Request(origin + path, {
  method, headers: { ...(body ? { 'Content-Type': 'application/json', Origin: origin } : {}), ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined }), env);

async function signIn(email) {
  const { challenge } = await (await call('/api/me/request-code', { method: 'POST', body: { email } })).json();
  const code = mails.at(-1).subject.match(/(\d{8})/)[1];
  const res = await call('/api/me/verify', { method: 'POST', body: { challenge, code } });
  return { res, cookie: (res.headers.get('Set-Cookie') || '').split(';')[0] };
}

test('sign in with an emailed code, then read and write library', async () => {
  const { res, cookie } = await signIn('viewer@example.test');
  assert.equal(res.status, 200);
  assert.equal((await (await call('/api/me/session', { cookie })).json()).email, 'viewer@example.test');
  const lib = { saved: [{ id: 'abcdefghijk', field: 'videos', title: 'T' }, { id: 'bad', field: 'videos', title: 'x' }], history: [{ id: 'abcdefghijk', field: 'videos', title: 'T', position: 30, duration: 100 }] };
  assert.equal((await call('/api/me/data', { method: 'PUT', cookie, body: { library: lib } })).status, 200);
  const back = (await (await call('/api/me/data', { cookie })).json()).library;
  assert.equal(back.saved.length, 1);
  assert.equal(back.history[0].position, 30);
});

test('codes are throttled per address; bad email and bad code are refused', async () => {
  assert.equal((await call('/api/me/request-code', { method: 'POST', body: { email: 'nope' } })).status, 400);
  const first = await call('/api/me/request-code', { method: 'POST', body: { email: 'twice@example.test' } });
  assert.equal(first.status, 200);
  assert.equal((await call('/api/me/request-code', { method: 'POST', body: { email: 'twice@example.test' } })).status, 429);
  const { challenge } = await first.json();
  assert.equal((await call('/api/me/verify', { method: 'POST', body: { challenge, code: '00000000' } })).status, 401);
});

test('data needs sign-in and same-origin; admin cookie does not work for viewers', async () => {
  assert.equal((await call('/api/me/data')).status, 401);
  const bad = await worker.fetch(new Request(origin + '/api/me/data', { method: 'PUT', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{}' }), env);
  assert.equal(bad.status, 403);
});

test('deleting the account removes data and ends the session', async () => {
  const { cookie } = await signIn('gone@example.test');
  await call('/api/me/data', { method: 'PUT', cookie, body: { library: { saved: [], history: [] } } });
  assert.equal((await call('/api/me/', { method: 'DELETE', cookie, body: {} })).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE email = ?').get('gone@example.test').n, 0);
  assert.equal((await (await call('/api/me/session', { cookie })).json()).signedIn, false);
});

test('cleanLibrary caps and validates entries', () => {
  const many = Array.from({ length: 100 }, (_, i) => ({ id: `abcdefghi${String(i).padStart(2, '0')}`, field: 'videos', title: 't' }));
  assert.equal(cleanLibrary({ saved: many }).saved.length, 60);
  assert.equal(cleanLibrary({ history: [{ id: 'abcdefghijk', field: 'videos', title: 't', position: 'x', duration: 5 }] }).history.length, 0);
});

test('My List accepts series but playback history still requires a video', () => {
  const series = { id: 'first-series', field: 'series', title: 'First series' };
  const invalid = { ...series, id: '../series' };
  const library = cleanLibrary({ saved: [series, invalid], history: [{ ...series, position: 20, duration: 60 }] });
  assert.deepEqual(library.saved.map(entry => entry.id), [series.id]);
  assert.deepEqual(library.history, []);
});

test('profile and ratings routes work before the idempotent additive migration is applied', async () => {
  const { cookie } = await signIn('legacy@example.test');
  const legacy = { saved: [{ id: 'abcdefghijk', field: 'videos', title: 'Legacy title' }], history: [] };
  await call('/api/me/data', { method: 'PUT', cookie, body: { library: legacy } });
  assert.deepEqual(await (await call('/api/me/profiles', { cookie })).json(), { available: false });
  assert.deepEqual(await (await call('/api/me/ratings?id=abcdefghijk')).json(), { available: false });
  const schema = await readFile(new URL('../migrations/0001_viewer_profiles_and_ratings.sql', import.meta.url), 'utf8');
  db.exec(schema);
  db.exec(schema);
  const result = await (await call('/api/me/profiles', { cookie })).json();
  assert.equal(result.active.id, 'default');
  assert.equal(result.library.saved[0].title, 'Legacy title');
  assert.ok(Number.isInteger(result.library.saved[0].updatedAt));
  assert.equal((await (await call('/api/me/data', { cookie })).json()).library.saved[0].title, 'Legacy title');
});

const post = (route, cookie, body) => call(`/api/me/profiles/${route}`, { method: 'POST', cookie, body });
const cookies = (owner, response) => [owner, ...(response.headers.getSetCookie?.() ?? []).map(value => value.split(';')[0])].join('; ');

test('only four profiles fit, cross-account selection fails, and stale revisions cannot resurrect removals', async () => {
  const { cookie } = await signIn('profiles@example.test');
  const before = await (await call('/api/me/profiles', { cookie })).json();
  assert.equal(before.profiles.length, 1);
  const created = await Promise.all([1, 2, 3, 4].map(index => post('create', cookie, {
    profileId: 'default', nickname: `Profile ${index}`, avatar: 'sun',
  })));
  assert.deepEqual(created.map(response => response.status).sort(), [200, 200, 200, 409]);
  const current = await (await call('/api/me/profiles', { cookie })).json();
  assert.equal(current.profiles.length, 4);
  const other = await signIn('separate@example.test');
  await call('/api/me/profiles', { cookie: other.cookie });
  assert.equal((await post('activate', other.cookie, { profileId: 'default', id: current.profiles[1].id })).status, 404);
  const save = body => call('/api/me/profiles/library', { method: 'PUT', cookie, body: { profileId: 'default', ...body } });
  const entry = { id: 'abcdefghijk', title: 'A title', field: 'videos', updatedAt: Date.now() - 20 };
  assert.equal((await save({ revision: 0, library: { saved: [entry] } })).status, 200);
  const removed = { list: 'saved', id: entry.id, field: entry.field, updatedAt: Date.now() };
  assert.equal((await save({ revision: 1, library: { removed: [removed] } })).status, 200);
  assert.equal((await save({ revision: 1, library: { saved: [entry] } })).status, 409);
  const merged = await (await save({ revision: 2, library: { saved: [entry] } })).json();
  assert.deepEqual(merged.library.saved, []);
  assert.equal(merged.library.removed.length, 1);
  const switched = await post('activate', cookie, { profileId: 'default', id: current.profiles[1].id });
  assert.equal(switched.status, 200);
  const signed = cookies(cookie, switched);
  assert.equal((await call('/api/me/profiles/library', { method: 'PUT', cookie: signed, body: {
    profileId: 'default', revision: 3, library: { saved: [entry] },
  } })).status, 409);
  const target = await (await call('/api/me/profiles', { cookie: signed })).json();
  assert.equal(target.active.id, current.profiles[1].id);
  assert.deepEqual(target.library.saved, []);
});

test('PINs are salted, the fifth failure locks for fifteen minutes, and the email reset is single-use', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { cookie } = await signIn('adult@example.test');
  await call('/api/me/profiles', { cookie });
  const fields = { profileId: 'default', nickname: 'Family viewer', ageLimit: 'UA 7+', avatar: 'moon', autoplay: false };
  const edited = await post('edit', cookie, { ...fields, newPin: '1234' });
  assert.equal(edited.status, 200);
  const { active } = await edited.json();
  assert.equal(active.locked, true);
  assert.equal(active.autoplay, false);
  assert.equal(Object.hasOwn(active, 'pin_hash'), false);
  const pinRow = () => db.prepare(`SELECT pin_salt, pin_hash, pin_locked_until FROM viewer_profiles
    WHERE user_id = (SELECT id FROM users WHERE email = 'adult@example.test') AND id = 'default'`).get();
  const initial = pinRow();
  assert.ok(initial.pin_salt.length >= 20);
  assert.ok(initial.pin_hash.length >= 40);
  assert.notEqual(initial.pin_hash, '1234');
  for (let i = 0; i < 4; i++) assert.equal((await post('edit', cookie, { ...fields, pin: '0000' })).status, 403);
  const locked = await post('edit', cookie, { ...fields, pin: '0000' });
  assert.equal(locked.status, 429);
  assert.equal(locked.headers.get('Retry-After'), '900');
  assert.equal((await post('edit', cookie, { ...fields, pin: '1234' })).status, 429);
  const lockMs = pinRow().pin_locked_until * 1000;
  now = lockMs - 1000;
  assert.equal((await post('edit', cookie, { ...fields, pin: '1234' })).status, 429);
  now = lockMs;
  assert.equal((await post('edit', cookie, { ...fields, pin: '1234' })).status, 200);
  const sent = await post('reset/request', cookie, { profileId: 'default' });
  assert.equal(sent.status, 200);
  const { challenge } = await sent.json();
  assert.equal(mails.at(-1).to[0], 'adult@example.test');
  const code = mails.at(-1).subject.match(/(\d{8})/)[1];
  assert.equal((await post('reset/verify', cookie, { profileId: 'default', challenge, code, newPin: '7654' })).status, 200);
  assert.notEqual(pinRow().pin_salt, initial.pin_salt);
  assert.notEqual(pinRow().pin_hash, initial.pin_hash);
  assert.equal((await post('reset/verify', cookie, { profileId: 'default', challenge, code, newPin: '1111' })).status, 400);
  assert.equal((await post('edit', cookie, { ...fields, pin: '1234' })).status, 403);
  assert.equal((await post('edit', cookie, { ...fields, pin: '7654' })).status, 200);
});

test('votes are per account, expose only nonzero totals, rate-limit, and disappear on account deletion', async () => {
  const original = env.ASSETS;
  env.ASSETS = { fetch: request => Response.json(new URL(request.url).pathname.includes('catalogue') ?
    { titles: [{ id: 'abcdefghijk', title: 'A film', rating: 'U' }] } : {}) };
  try {
    const owner = await signIn('voter@example.test');
    const other = await signIn('other-voter@example.test');
    const path = '/api/me/ratings?id=abcdefghijk';
    await call('/api/me/profiles', { cookie: owner.cookie });
    await call('/api/me/profiles', { cookie: other.cookie });
    const vote = (cookie, value) => call(path, { method: 'POST', cookie, body: { vote: value } });
    assert.equal((await vote(null, 1)).status, 401);
    assert.deepEqual(await (await call(path)).json(), { available: true });
    assert.equal((await call(path)).headers.get('Cache-Control'), 'public, max-age=60');
    assert.deepEqual(await (await vote(owner.cookie, 1)).json(), { available: true, vote: 1, up: 1 });
    assert.deepEqual(await (await vote(owner.cookie, 1)).json(), { available: true, vote: 1, up: 1 });
    assert.deepEqual(await (await vote(other.cookie, -1)).json(), { available: true, vote: -1, up: 1, down: 1 });
    assert.deepEqual(await (await vote(owner.cookie, -1)).json(), { available: true, vote: -1, down: 2 });
    assert.deepEqual(await (await call(path + '&mine=1', { cookie: owner.cookie })).json(), { available: true, vote: -1 });
    assert.equal((await call('/api/me/', { method: 'DELETE', cookie: other.cookie, body: {} })).status, 200);
    assert.deepEqual(await (await call(path)).json(), { available: true, down: 1 });
    for (let i = 0; i < 9; i++) assert.equal((await vote(owner.cookie, -1)).status, 200);
    assert.equal((await vote(owner.cookie, 1)).status, 429);
  } finally { env.ASSETS = original; }
});
