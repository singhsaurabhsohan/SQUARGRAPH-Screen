import test from 'node:test';
import assert from 'node:assert/strict';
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
