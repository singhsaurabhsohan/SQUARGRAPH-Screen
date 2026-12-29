import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import worker from '../workers/screen.js';
import { auditExpiry, authRateId, editorId } from '../workers/admin-access.js';
import { runSocialPublishing } from '../workers/admin-social.js';
import { directVideoLimit, largeVideoChunk, largeVideoLimit } from '../assets/js/screen-social-limits.js';

const owner = 'owner@example.test';
const editor = 'editor@example.test';
const viewer = 'viewer@example.test';
const url = 'https://watch.example.test';
const oldSchema = `CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE, created_at INTEGER, last_login INTEGER);
CREATE TABLE viewer_data (user_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER);
CREATE TABLE login_codes (email TEXT, requested_at INTEGER);`;
const phase3 = await readFile(new URL('../migrations/0001_viewer_profiles_and_ratings.sql', import.meta.url), 'utf8');
const publishing = await readFile(new URL('../migrations/0004_drafts_and_publishing.sql', import.meta.url), 'utf8');
const migration = await readFile(new URL('../migrations/0002_admin_roles_and_audit.sql', import.meta.url), 'utf8');

function fixture(t, migrated = true, external) {
  const db = new DatabaseSync(':memory:');
  db.exec(oldSchema);
  db.exec(phase3);
  if (migrated) {
    db.exec(migration);
    db.exec(migration);
    db.exec(publishing);
  }
  t.after(() => db.close());
  function statement(sql, args = []) {
    return {
      bind: (...values) => statement(sql, values),
      async first() { return db.prepare(sql).get(...args) ?? null; },
      async run() { return db.prepare(sql).run(...args); },
      async all() { return { results: db.prepare(sql).all(...args) }; },
      execute() {
        const stmt = db.prepare(sql);
        return stmt.columns().length ? { results: stmt.all(...args) } : { results: [], meta: stmt.run(...args) };
      },
    };
  }
  const VIEWERS = {
    prepare: sql => statement(sql),
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = statements.map(item => item.execute());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  const env = { ADMIN_EMAIL: owner, ADMIN_SECRET: 't'.repeat(48), RESEND_API_KEY: 'resend-test', GITHUB_TOKEN: 'github-test', VIEWERS };
  const mail = [];
  const github = [];
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const address = String(input);
    if (address.startsWith('https://api.resend.com/')) {
      mail.push(JSON.parse(init.body));
      return Response.json({}, { status: 202 });
    }
    if (external) return external(address, init);
    const parsed = new URL(address);
    github.push([parsed.pathname, init.method ?? 'GET']);
    if (parsed.pathname.endsWith('/git/ref/heads/main')) return Response.json({ object: { sha: 'a'.repeat(40) } });
    if (parsed.pathname.endsWith('/commits')) return Response.json([]);
    if (parsed.pathname.endsWith('/contents/assets/covers')) return Response.json([]);
    if (init.method === 'PUT' || init.method === 'DELETE') return Response.json({});
    return Response.json({ content: btoa('{}'), sha: 'test-file-sha' });
  });
  const call = (route, { method = 'GET', body, cookie } = {}) => worker.fetch(new Request(`${url}/api/admin/${route}`, {
    method, headers: { Origin: url, ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }), env);
  const post = (route, body, cookie, method = 'POST') => call(route, { method, body, cookie });
  async function signIn(email) {
    const start = await post('request-code', { email });
    const { challenge } = await start.json();
    const code = mail.at(-1)?.subject.match(/(\d{8})/)?.[1];
    const response = await post('verify', { email, challenge, code });
    assert.equal(response.status, 200);
    return response.headers.get('Set-Cookie').split(';')[0];
  }
  return { db, env, mail, github, call, post, signIn };
}

test('Owner sign-in and settings reads work before migration 0002', async t => {
  const { signIn, call, post } = fixture(t, false);
  const cookie = await signIn(owner);
  assert.deepEqual(await (await call('session', { cookie })).json(), {
    ready: true, signedIn: true, adminToolsReady: false, publishingReady: false, role: 'owner',
  });
  assert.equal((await call('config', { cookie })).status, 200);
  assert.equal((await post('config', { mode: 'auto' }, cookie, 'PUT')).status, 503);
  assert.equal((await call('editors', { cookie })).status, 503);
});

test('the Owner cannot be added as an Editor or revoked, and the Editor cap is atomic', async t => {
  const { env, call, post, signIn } = fixture(t);
  const cookie = await signIn(owner);
  assert.equal((await post('editors', { email: owner.toUpperCase() }, cookie)).status, 409);
  assert.equal((await post('editors', { id: await editorId(env, owner) }, cookie, 'DELETE')).status, 409);
  const attempts = await Promise.all(Array.from({ length: 12 }, (_, index) =>
    post('editors', { email: `editor-${index}@example.test` }, cookie)));
  assert.equal(attempts.filter(response => response.status === 201).length, 10);
  assert.equal(attempts.filter(response => response.status === 409).length, 2);
  const { editors } = await (await call('editors', { cookie })).json();
  assert.equal(editors.length, 10);
  assert.ok(editors.every(row => row.email === 'e***@e***.test'));
  const result = await (await call('audit', { cookie })).json();
  assert.equal(result.events.filter(event => event.action === 'editor.add').length, 10);
  assert.ok(result.events.every(event => event.targetHash && event.target === 'e***@e***.test'));
});

test('every application write route blocks an Editor and protected reads expose no viewer data', async t => {
  const f = fixture(t);
  const ownerCookie = await f.signIn(owner);
  assert.equal((await f.post('editors', { email: editor }, ownerCookie)).status, 201);
  const editorCookie = await f.signIn(editor);
  assert.equal((await (await f.call('session', { cookie: editorCookie })).json()).role, 'editor');
  for (const route of ['config', 'catalogue', 'history', 'covers']) {
    assert.equal((await f.call(route, { cookie: editorCookie })).status, 200, route);
  }

  const routes = [
    ['PUT', 'config'], ['PUT', 'catalogue'], ['POST', 'covers'], ['DELETE', 'covers'],
    ['POST', 'editors'], ['DELETE', 'editors'], ['POST', 'viewers/lookup'],
    ['POST', 'viewers/export'], ['DELETE', 'viewers'],
    ['POST', 'social-publications'], ['PUT', 'social-publications/24d8ad3d-0cde-43ce-89d7-9c97e1d9604f'],
    ['POST', 'social-publications/24d8ad3d-0cde-43ce-89d7-9c97e1d9604f/youtube'],
    ['PUT', 'social-publications/24d8ad3d-0cde-43ce-89d7-9c97e1d9604f/youtube'],
    ['POST', 'unrecognized'],
  ];
  const externalCalls = f.github.length;
  for (const [method, route] of routes) {
    const response = await f.post(route, {}, editorCookie, method);
    assert.equal(response.status, 403, `${method} ${route}`);
  }
  for (const route of ['editors', 'viewers', 'audit', 'viewers/export', 'social-publications']) {
    assert.equal((await f.call(route, { cookie: editorCookie })).status, 403, route);
  }
  assert.equal(f.github.length, externalCalls);
  const id = await editorId(f.env, editor);
  assert.equal((await f.post('editors', { id }, ownerCookie, 'DELETE')).status, 200);
  assert.equal((await f.call('config', { cookie: editorCookie })).status, 401);
  assert.equal((await f.post('editors', { email: editor }, ownerCookie)).status, 201);
  assert.equal((await f.call('config', { cookie: editorCookie })).status, 401);
});

test('known and unknown addresses get the same challenge shape and throttle, including after a delivery failure', async t => {
  const f = fixture(t);
  const cookie = await f.signIn(owner);
  await f.post('editors', { email: editor }, cookie);
  const attempt = email => f.post('request-code', { email });
  const responses = [];
  for (const email of [owner, editor, 'outsider@example.test', 'invalid']) {
    const response = await attempt(email);
    assert.equal(response.status, 200);
    responses.push(await response.json());
  }
  assert.equal(new Set(responses.map(result => result.challenge.length)).size, 1);
  assert.ok(responses.every(result => Object.keys(result).join() === 'challenge'));
  assert.deepEqual(f.mail.map(item => item.to[0]), [owner, owner, editor]);
  f.env.ADMIN_LIMIT = { limit: async () => ({ success: false }) };
  for (const email of [owner, editor, 'outsider@example.test', 'invalid']) {
    assert.equal((await attempt(email)).status, 429);
  }
  delete f.env.ADMIN_LIMIT;
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }));
  const failed = await attempt(owner);
  assert.equal(failed.status, 200);
  assert.equal(Object.keys(await failed.json()).join(), 'challenge');
});

test('one address can exhaust its request and hourly delivery limits while the Owner signs in', async t => {
  let now = Date.parse('2026-12-20T10:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const f = fixture(t);
  const ownerCookie = await f.signIn(owner);
  assert.equal((await f.post('editors', { email: editor }, ownerCookie)).status, 201);
  const attempt = email => f.post('request-code', { email });
  const requestCount = emailHash => f.db.prepare('SELECT attempts FROM admin_auth_limits WHERE scope = ?')
    .get(`request:${emailHash}`)?.attempts;

  for (let i = 0; i < 31; i++) {
    const response = await attempt(i % 2 ? editor : editor.toUpperCase());
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(await response.json()), ['challenge']);
  }
  assert.equal(requestCount(await authRateId(f.env, `email:${editor}`)), 30);
  const editorEmails = () => f.mail.filter(message => message.to[0] === editor).length;
  assert.equal(editorEmails(), 10);
  await f.signIn(owner);

  now += 59 * 60_000;
  assert.equal((await attempt(editor)).status, 200);
  assert.equal(editorEmails(), 10);
  now += 60_000;
  assert.equal((await attempt(editor)).status, 200);
  assert.equal(editorEmails(), 11);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM admin_auth_limits WHERE window <= ?')
    .get(now / 1000).count, 0);
});

test('an address flood reaches the global ceiling without consuming the Owner request or verification budgets', async t => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-20T10:01:00Z'));
  const f = fixture(t);
  for (let i = 0; i < 325; i++) {
    const email = `outsider-${i}@example.test`;
    const response = await f.post('request-code', { email });
    assert.equal(response.status, 200);
    const { challenge } = await response.json();
    assert.equal((await f.post('verify', { email, challenge, code: '00000000' })).status, 401);
  }
  const counters = f.db.prepare('SELECT scope, attempts FROM admin_auth_limits').all();
  assert.equal(counters.find(row => row.scope === 'request:global').attempts, 300);
  assert.equal(counters.filter(row => row.scope.startsWith('request:') && row.scope !== 'request:global').length, 300);
  assert.equal(counters.filter(row => row.scope.startsWith('verify:')).length, 0);
  assert.equal(f.mail.length, 0);
  const cookie = await f.signIn(owner);
  assert.equal((await (await f.call('session', { cookie })).json()).role, 'owner');
  assert.deepEqual(f.mail.map(message => message.to[0]), [owner]);
});

test('code checks are capped per signed challenge and strangers cannot consume an Owner challenge using another address', async t => {
  let now = Date.parse('2026-12-20T10:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const f = fixture(t);
  const ownerCookie = await f.signIn(owner);
  assert.equal((await f.post('editors', { email: editor }, ownerCookie)).status, 201);
  const request = async email => {
    const response = await f.post('request-code', { email });
    const { challenge } = await response.json();
    const code = f.mail.at(-1).subject.match(/\d{8}/)[0];
    return { email, challenge, code };
  };
  const ownerRequest = await request(owner);
  const editorRequest = await request(editor);
  const wrongCode = editorRequest.code === '00000000' ? '11111111' : '00000000';
  for (let i = 0; i < 10; i++) {
    assert.equal((await f.post('verify', { ...editorRequest, code: wrongCode })).status, 401);
    assert.equal((await f.post('verify', { ...ownerRequest, email: editor })).status, 401);
    assert.equal((await f.post('verify', { email: owner, challenge: 'invalid', code: wrongCode })).status, 401);
  }
  now += 60_000;
  assert.equal((await f.post('verify', editorRequest)).status, 429);
  assert.equal((await f.post('verify', ownerRequest)).status, 200);
  await f.signIn(editor);
});

test('viewer pages return at most 25 masked accounts and exact lookup returns only its match', async t => {
  const f = fixture(t);
  const cookie = await f.signIn(owner);
  for (let index = 1; index <= 53; index++) {
    const id = String(index).padStart(3, '0');
    f.db.prepare('INSERT INTO users VALUES (?, ?, ?, ?)').run(id, `a${id}@example.test`, index, index);
  }
  const seen = [];
  let after = '';
  for (const length of [25, 25, 3]) {
    const data = await (await f.call(`viewers?after=${after}`, { cookie })).json();
    assert.equal(data.viewers.length, length);
    assert.ok(data.viewers.every(row => row.email === 'a***@e***.test'));
    seen.push(...data.viewers.map(row => row.createdAt));
    after = data.next;
  }
  assert.equal(after, null);
  assert.deepEqual(seen, Array.from({ length: 53 }, (_, index) => index + 1));
  const match = await f.post('viewers/lookup', { email: 'a025@example.test' }, cookie);
  assert.deepEqual(await match.json(), { found: true, email: 'a***@e***.test' });
  const partial = await f.post('viewers/lookup', { email: 'a02@example.test' }, cookie);
  assert.deepEqual(await partial.json(), { found: false });
});

test('Owner export is private and confirmed deletion rolls back together with its audit entry', async t => {
  const f = fixture(t);
  const cookie = await f.signIn(owner);
  const db = f.db;
  db.prepare('INSERT INTO users VALUES (?, ?, 1, 2)').run('viewer-id', viewer);
  db.prepare('INSERT INTO login_codes VALUES (?, 0)').run(viewer);
  db.prepare('INSERT INTO viewer_data VALUES (?, ?, 0)').run('viewer-id', '{}');
  db.prepare(`INSERT INTO viewer_profiles (user_id, id, slot, nickname, avatar, pin_hash, pin_salt) VALUES
    ('viewer-id', 'default', 0, 'private-nickname', 'sun', 'secret-test-hash', 'secret-test-salt')`).run();
  db.exec("INSERT INTO viewer_votes VALUES ('viewer-id', 'abcdefghijk', 1)");
  const exported = await f.post('viewers/export', { email: viewer }, cookie);
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get('Cache-Control'), 'no-store');
  assert.match(exported.headers.get('Content-Disposition'), /attachment/);
  const data = await exported.json();
  assert.equal(data.account.email, viewer);
  assert.equal(data.profiles[0].nickname, 'private-nickname');
  assert.equal(data.ratings[0].vote, 1);
  assert.doesNotMatch(JSON.stringify(data), /secret-test|pin_hash|pin_salt/);
  assert.equal((await f.post('viewers', { email: viewer, confirmation: 'v***@e***.test' }, cookie, 'DELETE')).status, 400);
  assert.equal((await f.post('viewers', { email: [viewer], confirmation: viewer }, cookie, 'DELETE')).status, 400);
  db.exec("CREATE TRIGGER refuse_viewer_delete BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
  assert.equal((await f.post('viewers', { email: viewer, confirmation: viewer }, cookie, 'DELETE')).status, 503);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM admin_audit WHERE action = ?').get('viewer.delete').count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM users').get().count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM viewer_votes').get().count, 1);
  db.exec('DROP TRIGGER refuse_viewer_delete');
  assert.equal((await f.post('viewers', { email: viewer, confirmation: viewer }, cookie, 'DELETE')).status, 200);
  for (const table of ['users', 'login_codes', 'viewer_data', 'viewer_profiles', 'viewer_votes', 'viewer_vote_totals']) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, 0, table);
  }
  const { events } = await (await f.call('audit', { cookie })).json();
  assert.deepEqual(events.map(event => event.action), ['viewer.delete', 'viewer.export']);
  assert.equal(events[0].targetHash, events[1].targetHash);
  assert.match(events[0].targetHash, /^[a-f\d]{64}$/);
  assert.equal(events[0].target, 'v***@e***.test');
  assert.doesNotMatch(JSON.stringify(events), /viewer@example|private-nickname|viewer-id|secret-test|abcdefghijk/);
});

test('ordinary activity expires after 90 days, viewer audits after 12 months, and later activity prunes expired rows', async t => {
  const now = Date.UTC(2028, 1, 29, 12) / 1000;
  const day = 86400;
  assert.equal(auditExpiry('config.update', now) - now, 90 * day);
  assert.equal(new Date(auditExpiry('viewer.export', now) * 1000).toISOString(), '2029-02-28T12:00:00.000Z');
  assert.equal(auditExpiry('viewer.delete', now), auditExpiry('viewer.export', now));
  const f = fixture(t);
  const cookie = await f.signIn(owner);
  f.db.prepare(`INSERT INTO admin_audit (occurred_at, expires_at, action, outcome, actor_mask, actor_hash)
    VALUES (0, 1, 'expired', 'completed', 'o***', 'test-fixture')`).run();
  assert.deepEqual((await (await f.call('audit', { cookie })).json()).events, []);
  assert.equal((await f.post('config', { revision: null, base: 'a'.repeat(40), content: { mode: 'auto' } }, cookie, 'PUT')).status, 200);
  const { events } = await (await f.call('audit', { cookie })).json();
  assert.equal(events[0].action, 'draft.save');
  assert.equal(events[0].outcome, 'completed');
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM admin_audit WHERE action = 'expired'").get().count, 0);
});


const socialSchema = await readFile(new URL('../migrations/0006_social_publications.sql', import.meta.url), 'utf8');
const video = Uint8Array.of(0, 0, 0, 12, 102, 116, 121, 112, 109, 112, 52, 50);

function socialPost(targets) {
  return { id: crypto.randomUUID(), bytes: video.length, title: 'VARTA test',
    captions: { youtube: 'YouTube caption', instagram: 'Instagram caption', facebook: 'Facebook caption' },
    targets, visibility: 'private', madeForKids: false };
}

function socialEnvironment(env) {
  return Object.assign(env, {
    VARTA_UPLOAD_CLIENT_ID: 'fake-client', VARTA_UPLOAD_CLIENT_SECRET: 'fake-secret',
    VARTA_UPLOAD_REFRESH_TOKEN: 'fake-refresh', VARTA_SOCIAL_META_PAGE_TOKEN: 'fake-meta',
    VARTA_SOCIAL_INSTAGRAM_ID: '12345', VARTA_SOCIAL_FACEBOOK_PAGE_ID: '23456',
  });
}

function socialVideo(env, cookie, id, content = video) {
  return worker.fetch(new Request(url + '/api/admin/social-publications/' + id, {
    method: 'PUT', headers: { Origin: url, Cookie: cookie, 'Content-Type': 'video/mp4', 'Content-Length': String(content.length) },
    body: content,
  }), env);
}

test('one authenticated MP4 request fans out to three providers and Instagram completes on the cron', async t => {
  const bytesSent = [];
  const finished = [];
  let youtubeDescription;
  const f = fixture(t, true, async (address, init) => {
    const path = new URL(address).pathname;
    if (address === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fake-access' });
    if (path === '/upload/youtube/v3/videos' && init.method === 'POST') {
      youtubeDescription = JSON.parse(init.body);
      return new Response(null, { headers: { Location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=test' } });
    }
    if (path === '/v24.0/12345/media') return Response.json({ id: '34567' });
    if (path === '/v24.0/34567') return Response.json({ status_code: 'FINISHED' });
    if (path === '/v24.0/12345/media_publish') {
      finished.push('instagram');
      return Response.json({ id: '45678' });
    }
    if (path === '/v24.0/23456/video_reels') {
      if (init.body.get('upload_phase') === 'start') return Response.json({ video_id: '56789' });
      assert.equal(init.body.get('video_state'), 'PUBLISHED');
      finished.push('facebook');
      return Response.json({ success: true });
    }
    if (init.body instanceof ReadableStream) {
      assert.deepEqual(new Uint8Array(await new Response(init.body).arrayBuffer()), video);
      bytesSent.push(path);
      if (init.method === 'PUT') return Response.json({ id: '9ZrfXHgT55M', status: { privacyStatus: 'private' } });
      return Response.json({ success: true });
    }
    assert.fail('Unexpected upstream path: ' + path);
  });
  const cookie = await f.signIn(owner);
  assert.equal((await (await f.call('social-publications', { cookie })).json()).ready, false);
  socialEnvironment(f.env);
  f.db.exec(socialSchema);
  f.db.exec(socialSchema);
  const post = socialPost(['youtube', 'instagram', 'facebook']);
  assert.equal((await f.post('social-publications', post, cookie)).status, 201);
  assert.equal((await f.post('social-publications', post, cookie)).status, 200);
  assert.equal((await socialVideo(f.env, cookie, post.id, new Uint8Array(12))).status, 400);
  const response = await socialVideo(f.env, cookie, post.id);
  assert.equal(response.status, 200);
  assert.equal(bytesSent.length, 3);
  const sent = await response.json();
  assert.deepEqual(Object.fromEntries(sent.targets.map(row => [row.platform, row.status])), {
    facebook: 'submitted', instagram: 'processing', youtube: 'submitted',
  });
  assert.equal(youtubeDescription.snippet.description, 'YouTube caption');
  assert.equal(youtubeDescription.status.privacyStatus, 'private');
  await Promise.all([runSocialPublishing(f.env), runSocialPublishing(f.env)]);
  assert.deepEqual(finished, ['facebook', 'instagram']);
  const history = await (await f.call('social-publications', { cookie })).json();
  assert.ok(history.jobs[0].targets.every(item => item.status === 'submitted'));
  assert.equal((await socialVideo(f.env, cookie, post.id)).status, 409);
  assert.equal(bytesSent.length, 3);
  assert.doesNotMatch(JSON.stringify(history), /fake-(meta|refresh|secret|access)/);
});

test('a provider setup error does not block the other upload, and an uncertain submission cannot be retried', async t => {
  const f = fixture(t, true, async (address, init) => {
    if (address === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fake-access' });
    const path = new URL(address).pathname;
    if (path === '/v24.0/12345/media') return Response.json({ error: { message: 'sensitive fake-secret' } }, { status: 403 });
    if (init.method === 'POST') return new Response(null, {
      headers: { Location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=test' },
    });
    assert.deepEqual(new Uint8Array(await new Response(init.body).arrayBuffer()), video);
    throw new Error('timeout with sensitive fake-secret');
  });
  socialEnvironment(f.env);
  f.db.exec(socialSchema);
  const cookie = await f.signIn(owner);
  const post = socialPost(['youtube', 'instagram']);
  assert.equal((await f.post('social-publications', post, cookie)).status, 201);
  const result = await (await socialVideo(f.env, cookie, post.id)).json();
  assert.deepEqual(Object.fromEntries(result.targets.map(row => [row.platform, row.status])), {
    youtube: 'review', instagram: 'failed',
  });
  assert.doesNotMatch(JSON.stringify(result), /fake-secret|sensitive/);
  const retry = await (await socialVideo(f.env, cookie, post.id)).json();
  assert.deepEqual(retry.targets.map(target => target.platform), ['instagram']);
});


const fingerprint = 'a'.repeat(64);
function chunkRequest(env, cookie, post, platform, start, size) {
  const body = new Uint8Array(size);
  if (start === 0) body.set(video);
  return worker.fetch(new Request(url + '/api/admin/social-publications/' + post.id + '/' + platform, {
    method: 'PUT', headers: { Origin: url, Cookie: cookie, 'Content-Type': 'video/mp4',
      'Content-Length': String(size), 'X-VARTA-Offset': String(start), 'X-VARTA-File': post.fingerprint },
    body,
  }), env);
}

test('2 GB YouTube uploads recover the provider offset after a lost response and finish exactly once', async t => {
  const ranges = [];
  const address = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=secret-session-reference';
  const f = fixture(t, true, async (endpoint, init) => {
    if (endpoint === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fake-token' });
    if (init.method === 'POST') {
      assert.equal(init.headers['X-Upload-Content-Length'], String(largeVideoLimit));
      return new Response(null, { headers: { Location: address } });
    }
    assert.equal(endpoint, address);
    const range = init.headers['Content-Range'];
    ranges.push(range);
    if (ranges.length === 1) {
      assert.equal(range, 'bytes 0-' + (largeVideoChunk - 1) + '/' + largeVideoLimit);
      throw new Error('network dropped after YouTube accepted the bytes');
    }
    if (range.startsWith('bytes */')) return new Response(null, { status: 308, headers: { Range: 'bytes=0-' + (largeVideoChunk - 124) } });
    return Response.json({ id: '9ZrfXHgT55M', status: { privacyStatus: 'private' } });
  });
  socialEnvironment(f.env);
  f.db.exec(socialSchema);
  const cookie = await f.signIn(owner);
  const post = { ...socialPost(['youtube']), bytes: largeVideoLimit, fingerprint };
  assert.equal((await f.post('social-publications', { ...post, bytes: largeVideoLimit + 1 }, cookie)).status, 400);
  assert.equal((await f.post('social-publications', { ...post, targets: ['instagram'] }, cookie)).status, 400);
  assert.equal((await f.post('social-publications', { ...post, bytes: directVideoLimit, fingerprint: undefined, targets: ['instagram'] }, cookie)).status, 201);
  post.id = crypto.randomUUID();
  assert.equal((await f.post('social-publications', post, cookie)).status, 201);
  const resource = 'social-publications/' + post.id + '/youtube';
  assert.equal((await f.post(resource, { fingerprint: 'b'.repeat(64) }, cookie)).status, 409);
  const window = await (await f.post(resource, { fingerprint }, cookie)).json();
  assert.deepEqual(window, { start: 0, end: largeVideoChunk, status: 'transferring' });
  assert.doesNotMatch(f.db.prepare('SELECT sealed FROM admin_social_upload_sessions').get().sealed, /secret-session-reference/);
  assert.equal((await chunkRequest(f.env, cookie, post, 'youtube', 0, largeVideoChunk)).status, 502);
  const resumed = await (await f.post(resource, { fingerprint }, cookie)).json();
  assert.equal(resumed.start, largeVideoChunk - 123);
  assert.equal(resumed.end - resumed.start, largeVideoChunk);
  const last = Math.floor((largeVideoLimit - 1) / largeVideoChunk) * largeVideoChunk;
  f.db.prepare('UPDATE admin_social_upload_sessions SET start_byte = ?, end_byte = ? WHERE post_id = ?')
    .run(last, largeVideoLimit, post.id);
  const final = await (await chunkRequest(f.env, cookie, post, 'youtube', last, largeVideoLimit - last)).json();
  assert.equal(final.status, 'submitted');
  assert.equal(ranges.at(-1), 'bytes ' + last + '-' + (largeVideoLimit - 1) + '/' + largeVideoLimit);
  assert.equal((await (await f.post(resource, { fingerprint }, cookie)).json()).status, 'submitted');
  assert.equal(ranges.length, 3);
  assert.equal(f.db.prepare('SELECT count(*) AS total FROM admin_social_upload_sessions').get().total, 0);
});

test('large Facebook posts follow Page video ranges and finish only after all bytes have been acknowledged', async t => {
  const phases = [];
  const first = 1024 * 1024;
  const f = fixture(t, true, async (address, init) => {
    assert.equal(address, 'https://graph-video.facebook.com/v24.0/23456/videos');
    const phase = init.body.get('upload_phase');
    phases.push(phase);
    if (phase === 'start') {
      assert.equal(init.body.get('file_size'), String(largeVideoLimit));
      return Response.json({ upload_session_id: '9876', video_id: '6543', start_offset: '0', end_offset: String(first) });
    }
    if (phase === 'transfer') {
      assert.equal(init.body.get('upload_session_id'), '9876');
      const start = Number(init.body.get('start_offset'));
      const chunk = init.body.get('video_file_chunk');
      assert.equal(chunk.size, first);
      if (!start) assert.deepEqual(new Uint8Array(await chunk.slice(0, 12).arrayBuffer()), video);
      const end = start + chunk.size;
      return Response.json({ start_offset: String(end), end_offset: String(Math.min(end + first, largeVideoLimit)) });
    }
    assert.equal(init.body.get('published'), 'true');
    assert.equal(init.body.get('description'), 'Facebook caption');
    return Response.json({ success: true });
  });
  socialEnvironment(f.env);
  f.db.exec(socialSchema);
  const cookie = await f.signIn(owner);
  const post = { ...socialPost(['facebook']), bytes: largeVideoLimit, fingerprint };
  assert.equal((await f.post('social-publications', post, cookie)).status, 201);
  const resource = 'social-publications/' + post.id + '/facebook';
  assert.equal((await (await f.post(resource, { fingerprint }, cookie)).json()).end, first);
  assert.equal((await chunkRequest(f.env, cookie, post, 'facebook', 1, first)).status, 409);
  assert.equal((await (await chunkRequest(f.env, cookie, post, 'facebook', 0, first)).json()).start, first);
  assert.deepEqual(phases, ['start', 'transfer']);
  const last = largeVideoLimit - first;
  f.db.prepare('UPDATE admin_social_upload_sessions SET start_byte = ?, end_byte = ? WHERE post_id = ?')
    .run(last, largeVideoLimit, post.id);
  const final = await (await chunkRequest(f.env, cookie, post, 'facebook', last, first)).json();
  assert.equal(final.status, 'submitted');
  assert.match(final.link, /23456\/videos\/6543$/);
  assert.equal((await (await f.post(resource, { fingerprint }, cookie)).json()).status, 'submitted');
  assert.deepEqual(phases, ['start', 'transfer', 'transfer', 'finish']);
});
