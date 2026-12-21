import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import worker from '../workers/screen.js';
import { analyticsCron, analyticsDay, csvCell } from '../workers/analytics.js';
import { sign } from '../workers/admin.js';
import { editorId } from '../workers/admin-access.js';

import { publishingCron } from '../workers/admin-scheduling.js';

const origin = 'https://watch.example.test';
const cutoff = Date.parse('2026-12-19T18:30:00Z') / 1000;
const day = analyticsDay(cutoff);
const first = 'abcdefghijk';
const second = 'mnopqrstuvw';
const episode = 'oldEpisode1';
const hidden = 'hidden00001';
const draft = 'draft000001';
const unembeddable = 'blocked0001';
const other = 'other000001';
const path = '/api/analytics/playback';
const migrations = await Promise.all(['0002_admin_roles_and_audit.sql', '0003_analytics_daily.sql'].map(file =>
  readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8')));
let fixtureNumber = 0;

function fixture(t, migrated = true) {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT, created_at INTEGER, last_login INTEGER)');
  db.exec(migrations[0]);
  if (migrated) {
    db.exec(migrations[1]);
    db.exec(migrations[1]);
  }
  t.after(() => db.close());
  function statement(sql, args = []) {
    return {
      bind: (...values) => statement(sql, values),
      async first() { return db.prepare(sql).get(...args) ?? null; },
      async run() { return db.prepare(sql).run(...args); },
      execute() {
        const stmt = db.prepare(sql);
        return stmt.columns().length ? { results: stmt.all(...args) } : stmt.run(...args);
      },
    };
  }
  const cache = new Map();
  const fetchFeed = t.mock.method(globalThis, 'fetch', async () => Response.json({ channels: [
    { id: 'UCwUs6lYQBYzfP1yheQXip4A', videos: [
      { id: first, title: '=HYPERLINK("unsafe")' }, { id: second, title: 'Second' },
      { id: hidden, title: 'Hidden' }, { id: draft, title: 'Draft' },
      { id: unembeddable, title: 'Unembeddable', embeddable: false },
    ] },
    { id: 'other-channel', videos: [{ id: other, title: 'Another channel' }] },
  ] }));
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    async match(key) { return cache.get(key.url)?.clone(); },
    async put(key, value) { cache.set(key.url, value.clone()); },
  } } });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'caches', descriptor);
    else delete globalThis.caches;
  });
  const assets = new Map([
    ['/assets/data/covers.json', { hiddenVideos: [hidden] }],
    ['/assets/data/catalogue.json', {
      titles: [{ id: draft, title: 'Draft', published: false }],
      series: [
        { id: 'show', title: 'Show', episodes: [{ video: episode, title: 'Old episode' }] },
        { id: 'draft', title: 'Draft show', published: false, episodes: [{ video: 'draft000002', title: 'Draft episode' }] },
      ],
    }],
  ]);
  const env = {
    ADMIN_EMAIL: 'owner@example.test', ADMIN_SECRET: 'local-test-fixture-'.repeat(4),
    ASSETS: { async fetch(request) { return Response.json(assets.get(new URL(request.url).pathname)); } },
    VIEWERS: {
      prepare: sql => statement(sql),
      async batch(statements) {
        db.exec('BEGIN');
        try {
          const results = statements.map(stmt => stmt.execute());
          db.exec('COMMIT');
          return results;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    },
  };
  let now = cutoff + ++fixtureNumber * 60;
  t.mock.method(Date, 'now', () => now * 1000);
  const call = (endpoint, init) => worker.fetch(new Request(origin + endpoint, init), env);
  const collect = (body, headers = {}) => call(path, { method: 'POST', body: JSON.stringify(body),
    headers: { Origin: origin, 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.1', ...headers } });
  const insert = migrated ? db.prepare('INSERT INTO analytics_capture VALUES (?, ?, ?, ?)') : null;
  const cookie = async (email = env.ADMIN_EMAIL, g) => `__Host-varta_admin=${await sign(env.ADMIN_SECRET,
    { s: 'admin', e: email, g, x: now + 3600 })}`;
  return { db, env, assets, cache, fetchFeed, call, collect, insert, cookie, advance: seconds => { now += seconds; } };
}

test('collector uses the Cache API, validates public VARTA titles, and ignores cookies and privacy opt-outs', async t => {
  const f = fixture(t);
  const batch = id => ({ id, views: 1, seconds: 8 });
  assert.equal((await f.collect(batch(first), { 'Sec-GPC': '1' })).status, 204);
  assert.equal((await f.collect(batch(first), { DNT: '1' })).status, 204);
  assert.equal((await f.collect(batch(first), { Origin: 'https://outside.example' })).status, 403);
  assert.equal(f.fetchFeed.mock.callCount(), 0);
  assert.equal((await f.collect({ ...batch(first), email: 'viewer@example.test' })).status, 400);
  assert.equal((await f.collect({ ...batch(first), seconds: 61 })).status, 400);
  assert.equal((await f.collect({ ...batch(first), id: 'x'.repeat(600) })).status, 400);
  const request = new Request(origin + path, { method: 'POST', body: JSON.stringify(batch(first)),
    headers: { Origin: origin, 'Content-Type': 'application/json', 'CF-Connecting-IP': '192.0.2.2', Cookie: 'ignored' } });
  const getHeader = request.headers.get.bind(request.headers);
  t.mock.method(request.headers, 'get', header => {
    assert.notEqual(header.toLowerCase(), 'cookie');
    assert.notEqual(header.toLowerCase(), 'user-agent');
    return getHeader(header);
  });
  assert.equal((await worker.fetch(request, f.env)).status, 204);
  for (const id of [first, hidden, draft, unembeddable, other, 'draft000002', episode]) {
    assert.equal((await f.collect(batch(id))).status, 204);
  }
  assert.equal(f.fetchFeed.mock.callCount(), 1);
  assert.deepEqual(f.db.prepare('SELECT video_id, views FROM analytics_daily ORDER BY video_id').all().map(row => [...Object.values(row)]),
    [[first, 2], [episode, 1]]);
  assert.deepEqual(f.db.prepare('PRAGMA table_info(analytics_daily)').all().map(column => column.name),
    ['day', 'video_id', 'views', 'watch_seconds']);
  f.cache.clear();
  f.assets.set('/assets/data/covers.json', { hiddenVideos: [first] });
  assert.equal((await f.collect(batch(first), { 'CF-Connecting-IP': '192.0.2.3' })).status, 204);
  assert.equal(f.fetchFeed.mock.callCount(), 2);
  assert.equal(f.db.prepare('SELECT views FROM analytics_daily WHERE video_id = ?').get(first).views, 2);
});

test('in-memory visitor and title ceilings preserve other visitors and titles, and the optional binding fails soft', async t => {
  const f = fixture(t);
  const batch = id => ({ id, views: 0, seconds: 5 });
  for (let i = 0; i < 15; i++) await f.collect(batch(first));
  assert.equal(f.db.prepare('SELECT watch_seconds FROM analytics_daily WHERE video_id = ?').get(first).watch_seconds, 60);
  for (let i = 0; i < 65; i++) {
    await f.collect(batch(first), { 'CF-Connecting-IP': `192.0.2.${i + 5}` });
  }
  assert.equal(f.db.prepare('SELECT watch_seconds FROM analytics_daily WHERE video_id = ?').get(first).watch_seconds, 300);
  f.env.ANALYTICS_FLOOD = { async limit() { return { success: false }; } };
  assert.equal((await f.collect(batch(second), { 'CF-Connecting-IP': '198.51.100.2' })).status, 204);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM analytics_daily WHERE video_id = ?').get(second).n, 0);
  f.env.ANALYTICS_FLOOD = { async limit() { throw new Error('Temporary binding outage'); } };
  assert.equal((await f.collect(batch(second), { 'CF-Connecting-IP': '198.51.100.2' })).status, 204);
  assert.equal(f.db.prepare('SELECT watch_seconds FROM analytics_daily WHERE video_id = ?').get(second).watch_seconds, 5);
});

test('one title flood cannot exhaust the daily global budget and the full budget drops writes atomically', async t => {
  const f = fixture(t);
  for (let i = 0; i < 900; i++) f.insert.run(day, first, 1, 1);
  const budget = scope => f.db.prepare('SELECT batches FROM analytics_write_budget WHERE day = ? AND scope = ?').get(day, scope)?.batches;
  assert.equal(budget(first), 750);
  assert.equal(budget('*'), 750);
  await f.collect({ id: second, views: 1, seconds: 4 }, { 'CF-Connecting-IP': '192.0.2.3' });
  assert.equal(budget('*'), 751);
  // Place the next two concurrent batches at the daily ceiling.
  f.db.prepare("UPDATE analytics_write_budget SET batches = 6499 WHERE day = ? AND scope = '*'").run(day);
  const results = await Promise.all([second, episode].map((id, index) =>
    f.collect({ id, views: 1, seconds: 1 }, { 'CF-Connecting-IP': `192.0.2.${index + 8}` })));
  assert.ok(results.every(result => result.status === 204));
  assert.equal(budget('*'), 6500);
  const before = f.db.prepare('SELECT SUM(watch_seconds) AS n FROM analytics_daily WHERE day = ?').get(day).n;
  assert.equal((await f.collect({ id: second, views: 1, seconds: 60 })).status, 204);
  assert.equal(f.db.prepare('SELECT SUM(watch_seconds) AS n FROM analytics_daily WHERE day = ?').get(day).n, before);
  f.advance(86400);
  assert.equal((await f.collect({ id: second, views: 1, seconds: 6 })).status, 204);
  assert.equal(f.db.prepare('SELECT watch_seconds FROM analytics_daily WHERE day = ?').get(day + 1).watch_seconds, 6);
});

test('Owner reports and CSV share IST date ranges and arithmetic, and Editors never receive analytics', async t => {
  const f = fixture(t);
  f.insert.run(day, first, 1, 27);
  f.insert.run(day - 6, second, 0, 23);
  f.insert.run(day - 7, episode, 1, 3);
  f.db.prepare('INSERT INTO users VALUES (?, ?, ?, ?)').run('account', 'private@example.test', cutoff, cutoff);
  const editor = 'editor@example.test';
  f.db.prepare('INSERT INTO admin_editors VALUES (?, ?, ?, ?)').run(await editorId(f.env, editor), 'masked', 'grant', cutoff);
  for (const endpoint of ['/api/admin/analytics', '/api/admin/analytics.csv']) {
    assert.equal((await f.call(endpoint)).status, 401);
    assert.equal((await f.call(endpoint, { headers: { Cookie: await f.cookie(editor, 'grant') } })).status, 403);
  }
  const headers = { Cookie: await f.cookie() };
  const report = await f.call('/api/admin/analytics?days=7', { headers });
  assert.equal(report.headers.get('Cache-Control'), 'no-store');
  const { summary, period, top } = await report.json();
  assert.deepEqual(summary, { views: 1, watchSeconds: 50, registered: 1 });
  assert.deepEqual(period, { from: '2026-12-14', through: '2026-12-20', zone: 'IST' });
  assert.deepEqual(top.map(item => item.id), [first, second]);
  assert.equal((await f.call('/api/admin/analytics?days=91', { headers })).status, 400);
  const csv = await f.call('/api/admin/analytics.csv?days=7', { headers });
  assert.equal(csv.headers.get('Cache-Control'), 'no-store');
  assert.match(csv.headers.get('Content-Disposition'), /attachment;.*7-days\.csv/);
  const data = await csv.text();
  assert.match(data, /"All titles","1","50","1"/);
  assert.ok(data.includes(csvCell('=HYPERLINK("unsafe")')));
  assert.doesNotMatch(data, /private@example|draft|Old episode/);
  for (const lead of ['=', '+', '-', '@', '\t=', '  =', '\r\n@']) assert.equal(csvCell(lead + 'text')[1], "'");
  assert.equal(csvCell('Film, "Part 1"'), '"Film, ""Part 1"""');
});

test('scheduled cleanup uses the IST start of day, retaining 90 days and the current write budget', async t => {
  const f = fixture(t);
  assert.equal(analyticsDay(cutoff - 1), day - 1);
  const config = JSON.parse(await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  assert.deepEqual(config.triggers.crons, [publishingCron]);
  for (const date of [day - 91, day - 90, day - 89, day]) f.insert.run(date, first, 1, 1);
  await worker.scheduled({ cron: '0 0 * * *', scheduledTime: cutoff * 1000 }, f.env);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM analytics_daily').get().n, 4);
  await worker.scheduled({ cron: analyticsCron, scheduledTime: cutoff * 1000 }, f.env);
  assert.deepEqual(f.db.prepare('SELECT DISTINCT day FROM analytics_daily ORDER BY day').all().map(row => row.day), [day - 89, day]);
  assert.deepEqual(f.db.prepare('SELECT DISTINCT day FROM analytics_write_budget').all().map(row => row.day), [day]);
});

test('collector and cleanup fail soft before migration while Owner sees a setup message', async t => {
  const f = fixture(t, false);
  assert.equal((await f.collect({ id: first, views: 1, seconds: 5 })).status, 204);
  const report = await f.call('/api/admin/analytics', { headers: { Cookie: await f.cookie() } });
  assert.equal(report.status, 503);
  assert.match((await report.json()).error, /migration 0003/);
  await worker.scheduled({ cron: analyticsCron, scheduledTime: cutoff * 1000 }, f.env);
});
