import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import worker from '../workers/screen.js';
import { normaliseConfig, normaliseCatalogue } from '../workers/admin.js';

const MAIL = 'owner@example.test';
const env = { ADMIN_EMAIL: MAIL, ADMIN_SECRET: 'x'.repeat(40), GITHUB_TOKEN: 'ghp_test', RESEND_API_KEY: 're_test', ASSETS: { fetch: () => new Response('asset') } };
const origin = 'https://watch.example.test';
const calls = [];
const files = new Map();
const head = 'a'.repeat(40);
const migrations = await Promise.all(['0002_admin_roles_and_audit.sql', '0004_drafts_and_publishing.sql'].map(name =>
  readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8')));
let db;
function statement(sql, args = []) {
  return {
    bind: (...values) => statement(sql, values.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value)),
    async first() { return db.prepare(sql).get(...args) ?? null; },
    async all() { return { results: db.prepare(sql).all(...args) }; },
    async run() { return db.prepare(sql).run(...args); },
    execute() {
      const stmt = db.prepare(sql);
      return stmt.columns().length ? { results: stmt.all(...args) } : { meta: stmt.run(...args), results: [] };
    },
  };
}
test.beforeEach(() => {
  db = new DatabaseSync(':memory:');
  for (const migration of migrations) db.exec(migration);
  calls.length = 0;
  files.clear();
  env.VIEWERS = { prepare: statement, async batch(statements) {
    db.exec('BEGIN');
    try {
      const results = statements.map(s => s.execute());
      db.exec('COMMIT');
      return results;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  } };
});
test.afterEach(() => db.close());
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  calls.push([url, init.method || 'GET', init.body]);
  if (url.startsWith('https://api.resend.com')) return Response.json({ id: '1' });
  if (url.endsWith('git/ref/heads/main')) return Response.json({ object: { sha: head } });
  if (url.includes('git/commits/')) return Response.json({ tree: { sha: 'b'.repeat(40) } });
  if (url.includes('git/trees/')) return Response.json({ truncated: false, tree: ['film', 'sample', 'a'].map(name => ({
    path: 'assets/covers/' + name + '.webp', type: 'blob', mode: '100644', sha: 'c'.repeat(40),
  })) });
  const m = url.match(/contents\/([^?]+)/);
  if (m && (init.method || 'GET') === 'GET') return files.has(m[1]) ? Response.json({ sha: 's1', content: btoa(files.get(m[1])), type: 'file' }) : Response.json({ message: 'Not Found' }, { status: 404 });
  return Response.json({ message: 'Not Found' }, { status: 404 });
};
const call = (path, { method = 'GET', body, cookie, headers = {} } = {}) => worker.fetch(new Request(origin + path, {
  method, headers: { ...(body ? { 'Content-Type': 'application/json', Origin: origin } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }), env);

async function signIn() {
  const { challenge } = await (await call('/api/admin/request-code', { method: 'POST', body: { email: MAIL } })).json();
  const sent = JSON.parse(calls.filter(c => c[0].startsWith('https://api.resend.com')).at(-1)[2]);
  const code = sent.subject.match(/(\d{8})/)[1];
  const res = await call('/api/admin/verify', { method: 'POST', body: { challenge, code } });
  return { res, cookie: (res.headers.get('Set-Cookie') || '').split(';')[0], challenge, code };
}

async function save(route, cookie, content) {
  const { revision, base } = await (await call('/api/admin/drafts', { cookie })).json();
  return call('/api/admin/' + route, { method: 'PUT', cookie, body: { revision, base, content } });
}

test('sends a code only to the allowed address and signs in with it', async () => {
  const { res, cookie } = await signIn();
  assert.equal(res.status, 200);
  assert.match(cookie, /^__Host-varta_admin=/);
  assert.equal((await (await call('/api/admin/session', { cookie })).json()).signedIn, true);
});

test('a different email gets no code; wrong code is refused', async () => {
  const before = calls.filter(c => c[0].startsWith('https://api.resend.com')).length;
  const { challenge } = await (await call('/api/admin/request-code', { method: 'POST', body: { email: 'other@example.test' } })).json();
  assert.equal(calls.filter(c => c[0].startsWith('https://api.resend.com')).length, before);
  assert.equal((await call('/api/admin/verify', { method: 'POST', body: { challenge, code: '00000000' } })).status, 401);
});

test('settings need sign-in and a same-origin request', async () => {
  assert.equal((await call('/api/admin/config')).status, 401);
  const { cookie } = await signIn();
  const bad = await worker.fetch(new Request(origin + '/api/admin/config', { method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: 'https://evil.example' }, body: '{}' }), env);
  assert.equal(bad.status, 403);
});

test('settings are validated and saved privately as drafts', async () => {
  const { cookie } = await signIn();
  const saved = await save('config', cookie, { mode: 'manual', interval: 99,
    slides: [{ title: 'A', link: 'https://example.com/x', cover: '/assets/covers/a.webp' }],
    overrides: { abcdefghijk: { hidden: true } } });
  assert.equal(saved.status, 200);
  const { config } = await saved.json();
  assert.equal(config.interval, 30);
  assert.equal(config.slides[0].enabled, true);
  assert.equal(files.has('assets/data/covers.json'), false);
  assert.equal((await save('config', cookie, { slides: [{ title: 'A', link: 'javascript:alert(1)' }] })).status, 400);
  assert.equal((await save('config', cookie, { slides: [{ title: 'A', cover: 'https://evil/x.webp' }] })).status, 400);
});

test('tampered or expired sessions are refused', async () => {
  const { cookie } = await signIn();
  assert.equal((await call('/api/admin/config', { cookie: cookie.slice(0, -2) + 'xx' })).status, 401);
});

test('normaliseConfig defaults', () => {
  const c = normaliseConfig({});
  assert.deepEqual([c.mode, c.autoplay, c.interval, c.slides.length], ['auto', true, 6.5, 0]);
});

test('site settings are validated and normalised', () => {
  const c = normaliseConfig({
    shade: 10, announcement: { enabled: true, text: 'Hello', link: 'https://example.com', from: '2026-12-20' },
    social: { instagram: 'https://instagram.com/x' }, sections: { popular: { show: false, title: 'Top' } },
    hiddenVideos: ['abcdefghijk', 'abcdefghijk', 'bad'], pinnedVideos: ['abcdefghijl'],
    overrides: { abcdefghijk: { focus: 'top' } }
  });
  assert.equal(c.shade, 50);
  assert.equal(c.announcement.enabled, true);
  assert.equal(c.sections.popular.show, false);
  assert.equal(c.sections.latest.show, true);
  assert.deepEqual(c.hiddenVideos, ['abcdefghijk']);
  assert.equal(c.overrides.abcdefghijk.focus, 'top');
  assert.throws(() => normaliseConfig({ social: { facebook: 'javascript:alert(1)' } }));
  assert.throws(() => normaliseConfig({ announcement: { link: 'http://insecure.example' } }));
});

test('catalogue is validated: ids, duplicates, episode clamps', () => {
  const c = normaliseCatalogue({ series: [
    { title: 'My Show', genre: 'Drama', year: 2026, episodes: [{ video: 'abcdefghijk', season: 99, number: 0 }, { video: 'abcdefghijk' }, { video: 'bad' }] },
    { title: 'My Show' }
  ] });
  assert.equal(c.series[0].id, 'my-show');
  assert.equal(c.series[1].id, 'my-show-2');
  assert.equal(c.series[0].episodes.length, 1);
  assert.deepEqual([c.series[0].episodes[0].season, c.series[0].episodes[0].number], [50, 1]);
  assert.throws(() => normaliseCatalogue({ series: [{ title: '' }] }));
  assert.throws(() => normaliseCatalogue({ series: [{ title: 'X', cover: 'https://evil/x.webp' }] }));
});

test('catalogue endpoint saves for a signed-in admin only', async () => {
  assert.equal((await call('/api/admin/catalogue')).status, 401);
  const { cookie } = await signIn();
  const res = await save('catalogue', cookie, { series: [{ title: 'Show', episodes: [{ video: 'abcdefghijk' }] }] });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).catalogue.series[0].id, 'show');
  assert.equal(files.has('assets/data/catalogue.json'), false);
});

test('catalogue metadata survives an admin save, reload and older series-only clients', async () => {
  const { cookie } = await signIn();
  const metadata = { title: 'Film', id: 'abcdefghijk', genre: 'Drama', year: 2020, duration: 95,
    tags: ['History', ' history ', 'Cold War'], trailer: 'zyxwvutsrqp', cover: '/assets/covers/film.webp' };
  const input = { titles: [metadata], series: [{ ...metadata, id: 'show', episodes: [{ video: metadata.id }] }] };
  const write = await save('catalogue', cookie, input);
  assert.equal(write.status, 200);
  const { catalogue } = await write.json();
  assert.deepEqual(catalogue.titles[0].tags, ['history', 'cold war']);
  assert.equal(catalogue.series[0].trailer, metadata.trailer);
  assert.equal(catalogue.titles[0].duration, 95);
  assert.equal(files.has('assets/data/catalogue.json'), false);

  const reload = await call('/api/admin/drafts', { cookie });
  assert.deepEqual((await reload.json()).catalogue, catalogue);
  const seriesOnly = await save('catalogue', cookie, { series: catalogue.series });
  assert.deepEqual((await seriesOnly.json()).catalogue, catalogue);
  for (const invalid of [
    { titles: [{ ...metadata, trailer: 'https://www.youtube.com/watch?v=zyxwvutsrqp' }] },
    { titles: [{ ...metadata, id: '../invalid' }] },
    { series: [{ ...input.series[0], trailer: '<iframe>' }] },
    { titles: [metadata, metadata] },
  ]) {
    assert.equal((await save('catalogue', cookie, invalid)).status, 400);
  }
  assert.equal(normaliseCatalogue({ titles: [{ ...metadata, duration: -1 }] }).titles[0].duration, undefined);
});

test('scheduled public teasers survive round-trip and series-only admin saves', async () => {
  const { cookie } = await signIn();
  const upcoming = [{
    title: 'Teaser fixture', releaseAt: '2029-08-04T10:30:00+05:30',
    description: 'Fixture description', cover: '/assets/covers/sample.webp',
  }];
  const write = await save('catalogue', cookie, {
    series: [], titles: [], upcoming: [...upcoming, { title: 'Invalid', releaseAt: '2029-02-29T10:00Z' }],
  });
  assert.equal(write.status, 200);
  assert.deepEqual((await write.json()).catalogue.upcoming, upcoming);
  const seriesOnly = await save('catalogue', cookie, { series: [{ title: 'Series fixture' }] });
  assert.deepEqual((await seriesOnly.json()).catalogue.upcoming, upcoming);
  const reload = await call('/api/admin/drafts', { cookie });
  assert.deepEqual((await reload.json()).catalogue.upcoming, upcoming);
});
