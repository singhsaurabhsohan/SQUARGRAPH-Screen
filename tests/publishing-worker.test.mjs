import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import worker from '../workers/screen.js';
import { sign } from '../workers/admin.js';
import { editorId } from '../workers/admin-access.js';
import { publishingCron, runDueSchedule, sendScheduleEmail } from '../workers/admin-scheduling.js';
import { fromIst, scheduledTime } from '../assets/js/admin-schedule-time.js';
import { encodeArtwork } from '../workers/admin-release.js';
import { playlistReference } from '../workers/admin-playlists.js';
import { publishedSeries, vartaChannelId } from '../assets/js/screen-catalogue.js';
import { reorderEntries, seriesSeasons } from '../assets/js/screen-series-order.js';

const origin = 'https://watch.example.test';
const initial = 'a'.repeat(40);
const owner = 'owner@example.test';
const phase2 = await readFile(new URL('../migrations/0002_admin_roles_and_audit.sql', import.meta.url), 'utf8');
const phase4 = await readFile(new URL('../migrations/0004_drafts_and_publishing.sql', import.meta.url), 'utf8');
const phase5 = await readFile(new URL('../migrations/0005_scheduled_publishing.sql', import.meta.url), 'utf8');
const fixtureWebp = Uint8Array.from(Buffer.from('524946460400000057454250', 'hex'));
const now = 1_800_000_000;

function fixture(t, scheduled = false) {
  const db = new DatabaseSync(':memory:');
  db.exec(phase2);
  db.exec(phase4);
  db.exec(phase4);
  if (scheduled) {
    db.exec(phase5);
    db.exec(phase5);
  }
  t.after(() => db.close());
  let clock = now;
  t.mock.method(Date, 'now', () => clock * 1000);
  const h = {
    head: initial, atRef: [], commits: new Map(), trees: new Map(), blobs: new Map(), gitMutations: [],
    failPush: false, lostPatchResponse: false, rejectPatch: false, moveBeforePatch: false, denyCommit: false,
    mails: [], mailCodes: [], beforePatch: null,
    uploads: [], feedStatus: 200, youtube: null,
    config: { version: 2, mode: 'auto' },
    catalogue: { version: 1, series: [], titles: [{ id: 'abcdefghijk', title: 'Original' }], upcoming: [] },
  };
  function statement(sql, params = []) {
    return {
      bind: (...values) => statement(sql, values.map(value => value instanceof ArrayBuffer ? new Uint8Array(value) : value)),
      async first() { return db.prepare(sql).get(...params) ?? null; },
      async all() { return { results: db.prepare(sql).all(...params) }; },
      async run() { return db.prepare(sql).run(...params); },
      execute() {
        const stmt = db.prepare(sql);
        return stmt.columns().length ? { results: stmt.all(...params) } : { meta: stmt.run(...params), results: [] };
      },
    };
  }
  const env = {
    ADMIN_EMAIL: owner, ADMIN_SECRET: 'test-admin-secret-'.repeat(3), GITHUB_TOKEN: 'test-github', RESEND_API_KEY: 'test-mail',
    VIEWERS: { prepare: statement, async batch(stmts) {
      db.exec('BEGIN');
      try {
        const results = stmts.map(s => s.execute());
        db.exec('COMMIT');
        return results;
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    } },
    ASSETS: { async fetch() {
      return new Response('<!doctype html><html><head><script type="module" src="/assets/js/screen.js"></script></head><body></body></html>');
    } },
  };
  const makeSha = (body, prefix) => createHash('sha256').update(prefix).update(JSON.stringify(body)).digest('hex').slice(0, 40);
  t.mock.method(globalThis, 'fetch', async (input, init = {}) => {
    const url = new URL(input);
    const path = url.pathname.replace('/repos/singhsaurabhsohan/SQUARGRAPH-Screen/', '');
    if (url.hostname === 'www.googleapis.com') {
      assert.equal(url.searchParams.has('key'), false);
      assert.equal(init.headers['X-Goog-Api-Key'], env.YOUTUBE_API_KEY);
      assert.equal(init.redirect, 'error');
      if (!h.youtube) assert.fail('Unexpected YouTube request');
      return h.youtube(url, init);
    }
    if (url.hostname === 'api.resend.com') {
      h.mails.push({ body: JSON.parse(init.body), key: init.headers['Idempotency-Key'] });
      const job = db.prepare("SELECT email_status, email_attempts FROM admin_scheduled_publications WHERE email_status = 'pending'").get();
      assert.ok(job?.email_attempts, 'email must be recorded as pending before sending');
      return Response.json({}, { status: h.mailCodes.shift() ?? 200 });
    }
    if (url.hostname === 'squargraph-screen.vercel.app') {
      assert.equal(url.pathname, '/api/uploads');
      assert.equal(init.headers.Origin, origin);
      return Response.json({ channels: h.uploads }, { status: h.feedStatus });
    }
    assert.equal(url.hostname, 'api.github.com');
    const body = init.body ? JSON.parse(init.body) : null;
    if (path === 'git/refs/heads/main' && init.method === 'PATCH') {
      const next = body.sha;
      assert.deepEqual(body, { sha: next, force: false });
      assert.deepEqual(h.commits.get(next).parents, [h.head]);
      h.atRef.push(next);
      await h.beforePatch?.();
      if (h.failPush) {
        h.failPush = false;
        throw new Error('Timed out before the branch moved');
      }
      if (h.moveBeforePatch) h.head = '9'.repeat(40);
      if (h.moveBeforePatch || h.rejectPatch) {
        return Response.json({ message: 'Update rejected' }, { status: 422 });
      }
      h.head = next;
      if (h.lostPatchResponse) {
        h.lostPatchResponse = false;
        throw new Error('Timed out after the branch moved');
      }
      return Response.json({ object: { sha: h.head } });
    }
    if (init.method === 'POST') h.gitMutations.push([path, body]);
    if (path === 'git/ref/heads/main') return Response.json({ object: { sha: h.head } });
    if (path.startsWith('contents/assets/data/')) {
      const file = path.endsWith('covers.json') ? h.config : h.catalogue;
      return Response.json({ content: Buffer.from(JSON.stringify(file)).toString('base64') });
    }
    if (path === 'contents/assets/covers') return Response.json([]);
    if (path.startsWith('git/commits/')) {
      const sha = path.split('/').at(-1);
      const commit = h.commits.get(sha);
      const parents = commit?.parents?.map(sha => ({ sha })) ?? [];
      return Response.json({ tree: { sha: commit?.tree ?? 'b'.repeat(40) }, parents });
    }
    if (path.startsWith('git/trees/')) return Response.json({ tree: h.trees.get(path.split('/').at(-1)) ?? [
      { path: 'assets/data/covers.json', mode: '100644', type: 'blob', sha: 'c'.repeat(40) },
      { path: 'assets/data/catalogue.json', mode: '100644', type: 'blob', sha: 'd'.repeat(40) },
      { path: 'unrelated.txt', mode: '100644', type: 'blob', sha: 'a'.repeat(40) },
    ], truncated: false });
    if (path.startsWith('git/blobs/')) {
      const sha = path.split('/').at(-1);
      return Response.json({ ...h.blobs.get(sha), size: fixtureWebp.byteLength });
    }
    if (path === 'git/blobs') {
      const sha = makeSha(body, 'e');
      h.blobs.set(sha, body);
      return Response.json({ sha });
    }
    if (path === 'git/trees') {
      const sha = makeSha(body, 'f');
      h.trees.set(sha, body.tree.filter(file => file.sha));
      return Response.json({ sha });
    }
    if (path === 'git/commits') {
      if (h.denyCommit) return Response.json({}, { status: 403 });
      const sha = makeSha(body, '1');
      h.commits.set(sha, body);
      return Response.json({ sha });
    }
    if (path.startsWith('compare/')) return Response.json({ status: 'diverged' });
    throw new Error('Unexpected GitHub operation: ' + path);
  });
  async function cookie(email = owner, n = 'one', g = 'owner', expires = now + 3600) {
    return '__Host-varta_admin=' + await sign(env.ADMIN_SECRET, { s: 'admin', e: email, n, g, x: expires });
  }
  const call = (path, auth, method = 'GET', body, type = 'application/json') => worker.fetch(new Request(origin + path, {
    method, headers: { Origin: origin, ...(auth ? { Cookie: auth } : {}), 'Content-Type': type },
    body: body === undefined ? undefined : type === 'application/json' ? JSON.stringify(body) : body,
  }), env);
  const api = (path, ...args) => call('/api/admin/' + path, ...args);
  const save = (auth, content, draft = { revision: null, base: initial }, path = 'config') =>
    api(path, auth, 'PUT', { revision: draft.revision, base: draft.base, content });
  const preview = (id, auth) => call('/admin/preview/?revision=' + id, auth);
  return { db, env, h, cookie, api, save, preview, advance: seconds => { clock += seconds; } };
}

test('drafts share published validation, preserve older catalogue fields, and preview only escaped exact content', async t => {
  const f = fixture(t);
  const auth = await f.cookie();
  assert.equal((await f.save(auth, { announcement: { link: 'javascript:alert(1)' } })).status, 400);
  const unsafe = '</script><script>alert("unsafe")</script>';
  const config = { mode: 'manual', slides: [{ title: unsafe, link: 'abcdefghijk' }] };
  const saved = await f.save(auth, config);
  assert.equal(saved.status, 200);
  const draft = await saved.json();
  assert.equal((await f.save(auth, config)).status, 409);
  const catalogue = await (await f.save(auth, { series: [{ id: 'one', title: unsafe }] }, draft, 'catalogue')).json();
  assert.equal(catalogue.catalogue.titles[0].title, 'Original');
  assert.equal((await f.api('config', auth)).status, 200);
  assert.equal((await (await f.api('config', auth)).json()).config.mode, 'auto');
  assert.equal(f.h.gitMutations.length, 0);

  assert.equal((await f.preview(catalogue.revision)).status, 401);
  assert.equal((await f.api('drafts/approve', auth, 'POST', { revision: catalogue.revision })).status, 409);
  const preview = await f.preview(catalogue.revision, auth);
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get('X-Robots-Tag'), /noindex/);
  assert.match(preview.headers.get('Cache-Control'), /no-store/);
  const html = await preview.text();
  assert.ok(!html.includes(unsafe));
  const payload = /id="varta-draft-preview">(.*?)<\/script>/s.exec(html)[1];
  assert.equal(JSON.parse(payload).config.slides[0].title, unsafe);
  assert.equal((await f.api('drafts/approve', await f.cookie(owner, 'two'), 'POST', { revision: catalogue.revision })).status, 409);
  f.db.prepare('UPDATE admin_preview_receipts SET expires_at = ?').run(now);
  assert.equal((await f.api('drafts/approve', auth, 'POST', { revision: catalogue.revision })).status, 409);
  await f.preview(catalogue.revision, auth);
  assert.equal((await f.api('drafts/approve', auth, 'POST', { revision: catalogue.revision })).status, 200);
  const stored = f.db.prepare('SELECT session,digest,expires_at FROM admin_preview_receipts').get();
  assert.equal(stored.expires_at, now + 86400);
  assert.match(stored.digest, /^[a-f0-9]{64}$/);
  assert.ok(!auth.includes(stored.session));
  assert.deepEqual(f.db.prepare('SELECT action FROM admin_audit ORDER BY id').all().map(row => row.action),
    ['draft.save', 'draft.save', 'draft.approve']);
});

test('staged WebP is private, protected when approved, and published in the same commit after retry', async t => {
  const f = fixture(t);
  const auth = await f.cookie();
  const editor = 'editor@example.test';
  f.db.prepare('INSERT INTO admin_editors VALUES (?, ?, ?, ?)').run(await editorId(f.env, editor), 'masked', 'editor-grant', now);
  const editorCookie = await f.cookie(editor, 'id', 'editor-grant');
  assert.equal((await f.api('drafts', editorCookie)).status, 403);
  assert.equal((await f.api('covers', auth, 'POST', Buffer.from('<svg>'), 'image/webp')).status, 400);
  assert.equal((await f.api('covers', auth, 'POST', new Uint8Array(1048577), 'image/webp')).status, 413);
  assert.equal((await f.api('covers', editorCookie, 'POST', fixtureWebp, 'image/webp')).status, 403);
  const upload = await f.api('covers', auth, 'POST', fixtureWebp, 'image/webp');
  assert.equal(upload.status, 201);
  const { path } = await upload.json();
  const privatePath = 'staged-artwork/' + path.split('/').at(-1);
  assert.equal((await f.api(privatePath)).status, 401);
  assert.equal((await f.api(privatePath, editorCookie)).status, 403);
  const image = await f.api(privatePath, auth);
  assert.equal(image.headers.get('Content-Type'), 'image/webp');
  assert.equal(image.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.deepEqual(new Uint8Array(await image.arrayBuffer()), fixtureWebp);
  const draft = await (await f.save(auth, { slides: [{ title: 'Install cover', cover: path, link: 'abcdefghijk' }], mode: 'manual' })).json();
  assert.equal((await f.preview(draft.revision, editorCookie)).status, 403);
  const preview = await f.preview(draft.revision, auth);
  assert.match(await preview.text(), /\/api\/admin\/staged-artwork\/draft-/);
  assert.equal((await f.api('drafts/approve', auth, 'POST', { revision: draft.revision })).status, 200);

  f.db.prepare('UPDATE admin_staged_artwork SET expires_at = ?').run(now);
  await worker.scheduled({ cron: '30 18 * * *', scheduledTime: now * 1000 }, f.env);
  assert.equal((await f.api(privatePath, auth)).status, 200);

  f.h.failPush = true;
  assert.equal((await f.api('drafts/publish', auth, 'POST', { revision: draft.revision })).status, 503);
  const prepared = f.db.prepare('SELECT prepared FROM admin_publications').get().prepared;
  assert.ok(prepared);
  assert.equal(f.h.head, initial);
  const retry = await f.api('drafts/publish', auth, 'POST', { revision: draft.revision });
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { commit: prepared });
  assert.equal(f.h.head, prepared);
  assert.deepEqual(f.h.atRef, [prepared, prepared]);
  assert.equal(f.h.gitMutations.filter(([path]) => path === 'git/commits').length, 1);
  assert.equal((await f.api('drafts/publish', auth, 'POST', { revision: draft.revision })).status, 200);
  const files = f.h.gitMutations.find(([path]) => path === 'git/trees')[1].tree.map(file => file.path);
  assert.deepEqual(files, [path.slice(1), 'assets/data/catalogue.json', 'assets/data/covers.json']);
  assert.equal(f.db.prepare("SELECT outcome FROM admin_audit WHERE action = 'draft.publish'").get().outcome, 'completed');
  const restoreStatus = await (await f.api('drafts', auth)).json();
  assert.equal(restoreStatus.recovery, initial);
  assert.equal((await f.api('drafts/recover', auth, 'POST', { target: initial, base: prepared })).status, 409);
  const recovery = await f.api('drafts/recover', auth, 'POST', {
    target: initial, base: prepared, confirmation: 'Restore previous live version',
  });
  assert.equal(recovery.status, 200);
  assert.notEqual((await recovery.json()).commit, prepared);
  assert.ok(f.h.gitMutations.filter(([path]) => path === 'git/trees').at(-1)[1].tree.some(file =>
    file.path === path.slice(1) && file.sha === null));
});

test('expiry purges unapproved drafts, and GitHub permission errors preserve approval', async t => {
  const f = fixture(t);
  const auth = await f.cookie();
  const staged = await (await f.api('covers', auth, 'POST', fixtureWebp, 'image/webp')).json();
  f.db.prepare('UPDATE admin_staged_artwork SET expires_at = ?').run(now);
  const draft = await (await f.save(auth, { announcement: { text: 'Valid' } })).json();
  f.db.prepare('UPDATE admin_draft_revisions SET created_at = ?').run(now - 90 * 86400);
  await worker.scheduled({ cron: '30 18 * * *', scheduledTime: now * 1000 }, f.env);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM admin_draft_revisions').get().n, 0);
  assert.equal((await f.api('staged-artwork/' + staged.path.split('/').at(-1), auth)).status, 404);
  assert.equal((await f.preview(draft.revision, auth)).status, 404);
  const saved = await (await f.save(auth, { announcement: { text: 'New' } })).json();
  await f.preview(saved.revision, auth);
  await f.api('drafts/approve', auth, 'POST', { revision: saved.revision });
  f.h.denyCommit = true;
  const denied = await f.api('drafts/publish', auth, 'POST', { revision: saved.revision });
  assert.equal(denied.status, 502);
  assert.match((await denied.json()).error, /Contents read\/write/);
  assert.equal(f.h.head, initial);
  assert.equal((await (await f.api('drafts', auth)).json()).approved, true);
});

test('REST 422 after a concurrent live update requires a fresh review', async t => {
  const f = fixture(t);
  const auth = await f.cookie();
  const draft = await (await f.save(auth, { announcement: { text: 'Review this change' } })).json();
  assert.equal((await f.preview(draft.revision, auth)).status, 200);
  assert.equal((await f.api('drafts/approve', auth, 'POST', { revision: draft.revision })).status, 200);

  f.h.moveBeforePatch = true;
  const result = await f.api('drafts/publish', auth, 'POST', { revision: draft.revision });
  assert.equal(result.status, 409);
  assert.match((await result.json()).error, /Live content changed/);
  assert.equal(f.h.head, '9'.repeat(40));
  assert.equal(f.h.atRef.length, 1);
  const status = await (await f.api('drafts', auth)).json();
  assert.equal(status.revision, draft.revision);
  assert.equal(status.approved, false);
  assert.equal(status.job, null);
  assert.equal((await f.api('drafts/approve', auth, 'POST', { revision: draft.revision })).status, 409);
  assert.equal(f.db.prepare("SELECT outcome FROM admin_audit WHERE action = 'draft.publish'").get().outcome, 'failed');
});

test('REST 422 requires another preview even when the ref still shows the original SHA', async t => {
  const f = fixture(t);
  const auth = await f.cookie();
  const draft = await (await f.save(auth, { announcement: { text: 'Review this change' } })).json();
  assert.equal((await f.preview(draft.revision, auth)).status, 200);
  assert.equal((await f.api('drafts/approve', auth, 'POST', { revision: draft.revision })).status, 200);

  f.h.rejectPatch = true;
  const result = await f.api('drafts/publish', auth, 'POST', { revision: draft.revision });
  assert.equal(result.status, 409);
  assert.match((await result.json()).error, /Live content changed/);
  assert.equal(f.h.head, initial);
  assert.equal((await f.api('drafts/approve', auth, 'POST', { revision: draft.revision })).status, 409);
  assert.equal((await f.preview(draft.revision, auth)).status, 200);
  assert.equal((await f.api('drafts/approve', auth, 'POST', { revision: draft.revision })).status, 200);
});

test('retry recognizes a REST update that succeeded before its response timed out', async t => {
  const f = fixture(t);
  const auth = await f.cookie();
  const draft = await (await f.save(auth, { announcement: { text: 'Publish once' } })).json();
  assert.equal((await f.preview(draft.revision, auth)).status, 200);
  assert.equal((await f.api('drafts/approve', auth, 'POST', { revision: draft.revision })).status, 200);

  f.h.lostPatchResponse = true;
  assert.equal((await f.api('drafts/publish', auth, 'POST', { revision: draft.revision })).status, 503);
  const updated = f.h.head;
  assert.notEqual(updated, initial);
  const retry = await f.api('drafts/publish', auth, 'POST', { revision: draft.revision });
  assert.equal(retry.status, 200);
  assert.deepEqual(await retry.json(), { commit: updated });
  assert.deepEqual(f.h.atRef, [updated]);
  assert.equal(f.h.gitMutations.filter(([path]) => path === 'git/commits').length, 1);
});

test('a saved edit needs a new preview, and the revision cap evicts superseded unapproved drafts', async t => {
  const f = fixture(t);
  const auth = await f.cookie();
  const original = await (await f.save(auth, { slides: [{ title: 'Original revision' }] })).json();
  await f.preview(original.revision, auth);
  assert.equal((await f.api('drafts/approve', auth, 'POST', { revision: original.revision })).status, 200);
  let draft = await (await f.save(auth, { slides: [{ title: 'Updated revision' }] }, original)).json();
  assert.equal((await f.api('drafts/publish', auth, 'POST', { revision: original.revision })).status, 409);
  assert.equal((await f.api('drafts/approve', auth, 'POST', { revision: draft.revision })).status, 409);
  const insert = f.db.prepare(`INSERT INTO admin_draft_revisions (id, base, digest, content, created_at)
    VALUES (?, ?, 'fixture', '{}', ?)`);
  for (let i = 0; i < 48; i++) insert.run(`superseded-${i}`, initial, i);
  const response = await f.save(auth, { slides: [{ title: 'Latest revision' }] }, draft);
  assert.equal(response.status, 200);
  draft = await response.json();
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM admin_draft_revisions').get().n, 50);
  assert.equal(f.db.prepare('SELECT current_draft FROM admin_publishing_state').get().current_draft, draft.revision);
  assert.equal(f.db.prepare("SELECT id FROM admin_draft_revisions WHERE id = 'superseded-0'").get(), undefined);
  assert.throws(() => f.db.prepare('UPDATE admin_draft_revisions SET content = ? WHERE id = ?')
    .run('a'.repeat(524289), draft.revision), /CHECK/);
});

test('normal restore saves a draft and its preview privately serves artwork from the pinned historical tree', async t => {
  const f = fixture(t);
  const auth = await f.cookie();
  const historical = '9'.repeat(40);
  const tree = '8'.repeat(40);
  const blob = '7'.repeat(40);
  const cover = 'assets/covers/old.webp';
  f.h.commits.set(historical, { tree, parents: [initial] });
  f.h.trees.set(tree, [{ type: 'blob', mode: '100644', path: cover, sha: blob }]);
  f.h.blobs.set(blob, { content: Buffer.from(fixtureWebp).toString('base64'), encoding: 'base64' });
  f.h.config = { version: 2, mode: 'manual', slides: [{ title: 'Earlier hero', cover: '/' + cover }] };
  const response = await f.api('drafts/restore', auth, 'POST', { revision: null, base: initial, target: historical });
  assert.equal(response.status, 200);
  const draft = await response.json();
  assert.deepEqual(draft.archived, ['/' + cover]);
  assert.equal(f.h.head, initial);
  assert.equal(f.h.gitMutations.length, 0);
  const imagePath = 'archived-artwork/' + draft.revision + '/old.webp';
  assert.equal((await f.api(imagePath)).status, 401);
  assert.equal((await f.api(imagePath, auth)).headers.get('Content-Type'), 'image/webp');
  assert.match(await (await f.preview(draft.revision, auth)).text(), /archived-artwork\//);
  assert.equal((await f.api('drafts/approve', auth, 'POST', { revision: draft.revision })).status, 200);
  assert.equal((await f.api('drafts/publish', auth, 'POST', { revision: draft.revision })).status, 200);
  const entries = f.h.gitMutations.find(([path]) => path === 'git/trees')[1].tree;
  assert.equal(entries.find(entry => entry.path === cover).sha, blob);
  assert.equal(f.db.prepare("SELECT outcome FROM admin_audit WHERE action = 'draft.restore'").get().outcome, 'completed');
});

function managedFixture(f, head, { config = '1'.repeat(40), catalogue = '2'.repeat(40), covers = '3'.repeat(40) } = {}) {
  const file = (path, sha, type = 'blob') => ({ path, sha, type, mode: type === 'tree' ? '040000' : '100644' });
  const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 40);
  const tree = hash('root' + head);
  const assets = hash('assets' + head);
  const data = hash('data' + head);
  f.h.commits.set(head, { tree, parents: [] });
  f.h.trees.set(tree, [file('assets', assets, 'tree'), file('README.md', head)]);
  f.h.trees.set(assets, [file('covers', covers, 'tree'), file('data', data, 'tree')]);
  f.h.trees.set(data, [file('covers.json', config), file('catalogue.json', catalogue), file('unmanaged.json', head)]);
  return tree;
}

async function approvedSchedule(f) {
  managedFixture(f, initial);
  const auth = await f.cookie();
  const saved = await f.save(auth, { announcement: { text: 'Scheduled release' } });
  assert.equal(saved.status, 200);
  const draft = await saved.json();
  assert.equal((await f.preview(draft.revision, auth)).status, 200);
  assert.equal((await f.api('drafts/approve', auth, 'POST', { revision: draft.revision })).status, 200);
  const response = await f.api('drafts/schedule', auth, 'POST', { revision: draft.revision, dueAt: now + 600 });
  assert.equal(response.status, 200, await response.clone().text());
  const { pending } = await response.json();
  return { auth, draft, pending };
}

test('scheduled publish accepts an unrelated commit and builds on that head with managed paths only', async t => {
  const f = fixture(t, true);
  const { auth, draft } = await approvedSchedule(f);
  const unrelated = '8'.repeat(40);
  const tree = managedFixture(f, unrelated);
  f.h.head = unrelated;

  // Continuing to edit does not replace or revoke the scheduled revision.
  assert.equal((await f.save(auth, { announcement: { text: 'Separate working draft' } }, draft)).status, 200);
  assert.ok(f.db.prepare('SELECT approved_at FROM admin_draft_revisions WHERE id = ?').get(draft.revision).approved_at);
  f.advance(600);
  assert.equal(await runDueSchedule(f.env), true);
  const commit = f.h.gitMutations.find(([path]) => path === 'git/commits')[1];
  assert.deepEqual(commit.parents, [unrelated]);
  const change = f.h.gitMutations.find(([path]) => path === 'git/trees')[1];
  assert.equal(change.base_tree, tree);
  assert.deepEqual(change.tree.map(item => item.path), ['assets/data/catalogue.json', 'assets/data/covers.json']);
  assert.equal(f.h.atRef.length, 1);
  assert.equal((await (await f.api('drafts/schedule', auth)).json()).history[0].status, 'published');
  assert.equal(f.db.prepare("SELECT actor_mask FROM admin_audit WHERE action = 'schedule.published'").get().actor_mask, 'System');
  assert.equal(f.h.mails.length, 0);
});

for (const managedChange of [{ catalogue: '4'.repeat(40) }, { covers: '5'.repeat(40) }]) {
  test(`a changed managed ${Object.keys(managedChange)[0]} needs review and creates no commit`, async t => {
    const f = fixture(t, true);
    const { auth, draft } = await approvedSchedule(f);
    f.h.head = '8'.repeat(40);
    managedFixture(f, f.h.head, managedChange);
    f.advance(600);
    assert.equal(await runDueSchedule(f.env), true);
    const { history } = await (await f.api('drafts/schedule', auth)).json();
    assert.deepEqual([history[0].status, history[0].emailStatus], ['needs_review', 'pending']);
    assert.equal(f.h.gitMutations.length, 0);
    assert.equal(f.db.prepare('SELECT approved_at FROM admin_draft_revisions WHERE id = ?').get(draft.revision).approved_at, null);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM admin_preview_receipts').get().n, 0);
    assert.equal(f.db.prepare("SELECT actor_mask FROM admin_audit WHERE action = 'schedule.needs_review'").get().actor_mask, 'System');

    f.h.mailCodes.push(500, 503, 200);
    await Promise.all([sendScheduleEmail(f.env), sendScheduleEmail(f.env)]);
    assert.equal(f.h.mails.length, 1);
    f.advance(300);
    await sendScheduleEmail(f.env);
    f.advance(300);
    await sendScheduleEmail(f.env);
    f.advance(300);
    await sendScheduleEmail(f.env);
    assert.equal(f.h.mails.length, 3);
    assert.ok(f.h.mails[0].key);
    assert.equal(new Set(f.h.mails.map(mail => mail.key)).size, 1);
    assert.deepEqual(f.h.mails[0].body.to, [owner]);
    const notification = await (await f.api('drafts/schedule', auth)).json();
    assert.deepEqual([notification.history[0].emailStatus, notification.history[0].emailAttempts], ['sent', 3]);
  });
}

test('pause preserves the queue, Editors have no schedule controls, and only cancellation re-enables immediate publish', async t => {
  const f = fixture(t, true);
  const { auth, draft, pending } = await approvedSchedule(f);
  const editor = 'editor@example.test';
  f.db.prepare('INSERT INTO admin_editors VALUES (?, ?, ?, ?)').run(await editorId(f.env, editor), 'masked', 'editor-grant', now);
  const editorCookie = await f.cookie(editor, 'editor', 'editor-grant');
  assert.equal((await f.api('drafts/schedule', editorCookie)).status, 403);
  assert.equal((await f.api('drafts/schedule/pause', editorCookie, 'POST', { paused: true })).status, 403);
  assert.equal((await f.api('drafts/schedule', auth, 'POST', { revision: draft.revision, dueAt: now + 900 })).status, 409);
  assert.equal((await f.api('drafts/publish', auth, 'POST', { revision: draft.revision })).status, 409);
  assert.equal((await f.api('drafts/schedule/pause', auth, 'POST', { paused: true })).status, 200);
  f.advance(900);
  assert.equal(await runDueSchedule(f.env), false);
  const status = await (await f.api('drafts/schedule', auth)).json();
  assert.equal(status.paused, true);
  assert.equal(status.pending.id, pending.id);
  assert.equal((await f.api('drafts/schedule/cancel', auth, 'POST', { id: pending.id })).status, 200);
  assert.equal((await f.api('drafts/publish', auth, 'POST', { revision: draft.revision })).status, 200);
});

test('overlapping cron runs share one due claim and reconcile a lost ref response', async t => {
  const f = fixture(t, true);
  await approvedSchedule(f);
  f.advance(600);
  let entered;
  let unblock;
  const enteredPatch = new Promise(resolve => { entered = resolve; });
  const blocked = new Promise(resolve => { unblock = resolve; });
  f.h.beforePatch = async () => { entered(); await blocked; };
  f.h.lostPatchResponse = true;
  const run = () => worker.scheduled({ cron: publishingCron, scheduledTime: Date.now() }, f.env);
  const first = run();
  const enteredInTime = await Promise.race([enteredPatch.then(() => true), first.then(() => false)]);
  assert.equal(enteredInTime, true);
  try { await run(); } finally { unblock(); }
  await first;
  assert.equal(f.h.atRef.length, 1);
  f.advance(300);
  await run();
  assert.equal(f.h.atRef.length, 1);
  assert.equal(f.h.gitMutations.filter(([path]) => path === 'git/commits').length, 1);
  assert.equal(f.db.prepare('SELECT status FROM admin_scheduled_publications').get().status, 'published');
  assert.equal(f.h.mails.length, 0);
});

test('IST boundaries and native artwork encoding', () => {
  assert.equal(fromIst('2026-12-20T00:00'), Date.parse('2026-12-19T18:30:00Z') / 1000);
  assert.equal(fromIst('2027-02-29T00:00'), null);
  assert.equal(scheduledTime(now + 599, now), null);
  assert.equal(scheduledTime(now + 600, now), now + 600);
  assert.equal(scheduledTime(now + 60 * 86400, now), now + 60 * 86400);
  assert.equal(scheduledTime(now + 60 * 86400 + 1, now), null);
  assert.equal(encodeArtwork(fixtureWebp.buffer), Buffer.from(fixtureWebp).toString('base64'));
});

test('failure email stops after three attempts and remains visible in Publishing', async t => {
  const f = fixture(t, true);
  const { auth } = await approvedSchedule(f);
  f.h.head = '8'.repeat(40);
  managedFixture(f, f.h.head, { config: '4'.repeat(40) });
  f.advance(600);
  await runDueSchedule(f.env);
  f.h.mailCodes.push(503, 503, 503, 200);
  for (let i = 0; i < 4; i++) {
    await sendScheduleEmail(f.env);
    f.advance(300);
  }
  const { history } = await (await f.api('drafts/schedule', auth)).json();
  assert.deepEqual([history[0].emailStatus, history[0].emailAttempts], ['failed', 3]);
  assert.equal(f.h.mails.length, 3);
  assert.equal(new Set(f.h.mails.map(mail => mail.key)).size, 1);
});

test('home layout and verified trailers are saved, published together, and bound to the exact private preview', async t => {
  const f = fixture(t);
  const auth = await f.cookie();
  const varta = { id: 'UCwUs6lYQBYzfP1yheQXip4A', videos: [{ id: 'abcdefghijk', title: 'VARTA', embeddable: true, embedVerified: false }] };
  f.h.uploads = [varta, { id: 'another-channel', videos: [{ id: '12345678901', embeddable: true, embedVerified: true }] }];
  const title = '<em>VARTA & friends</em>';
  const homepage = { order: ['row-favorites', 'latest'], hidden: ['playlists'],
    rows: [{ id: 'row-favorites', title, items: [{ type: 'videos', id: 'abcdefghijk' }] }] };
  const config = { homepage, pinnedVideos: ['abcdefghijk'], mode: 'manual', slides: [{
    title: 'Featured', trailer: 'abcdefghijk', startsAt: '2027-02-01T10:00', endsAt: '2027-02-03T10:00',
  }] };
  assert.equal((await f.save(auth, { ...config, slides: [{ title: 'Wrong channel', trailer: '12345678901' }] })).status, 400);
  assert.equal((await f.save(auth, config)).status, 400);
  varta.videos[0].embedVerified = true;
  f.h.feedStatus = 503;
  assert.equal((await f.save(auth, config)).status, 503);
  f.h.feedStatus = 200;
  const saved = await f.save(auth, config);
  assert.equal(saved.status, 200);
  const first = await saved.json();
  const preview = await f.preview(first.revision, auth);
  const html = await preview.text();
  assert.ok(!html.includes(title));
  const data = JSON.parse(/id="varta-draft-preview">(.*?)<\/script>/s.exec(html)[1]);
  assert.equal(data.revision, first.revision);
  assert.equal(data.config.homepage.rows[0].title, title);
  assert.equal(data.config.sections.playlists.show, false);
  assert.deepEqual(data.config.slides[0], first.config.slides[0]);
  assert.equal((await f.preview(first.revision)).status, 401);

  const later = await f.save(auth, { ...first.config, homepage: { ...homepage, hidden: ['latest'] } }, first);
  assert.equal(later.status, 200);
  const current = await later.json();
  assert.equal((await f.api('drafts/approve', auth, 'POST', { revision: current.revision })).status, 409);
  assert.match(await (await f.preview(first.revision, auth)).text(), new RegExp(first.revision));
  await f.preview(current.revision, auth);
  assert.equal((await f.api('drafts/approve', auth, 'POST', { revision: current.revision })).status, 200);
  assert.equal((await f.api('drafts/publish', auth, 'POST', { revision: current.revision, base: current.base })).status, 200);
  const files = f.h.gitMutations.find(([path]) => path === 'git/trees')[1].tree;
  const file = files.find(file => file.path === 'assets/data/covers.json');
  const blob = f.h.blobs.get(file.sha);
  const written = JSON.parse(Buffer.from(blob.content, 'base64').toString('utf8'));
  assert.deepEqual(written.homepage, current.config.homepage);
  assert.deepEqual(written.slides, current.config.slides);
});

const playlistId = 'PLVartaFixture01';
const apiKeyFixture = 'AIza-fixture-value-kept-server-side-only';
const videoItems = ids => ids.map(videoId => ({ contentDetails: { videoId } }));
const videoDetails = (id, overrides = {}) => ({
  id, snippet: { channelId: vartaChannelId, title: 'Video ' + id, liveBroadcastContent: 'none', ...overrides.snippet },
  status: { privacyStatus: 'public', embeddable: true, ...overrides.status },
});
const targetId = 'first-series';
const savedEpisode = { video: 'abcdefghijk', number: 4, season: 2, title: 'Owner’s episode', rating: 'UA 7+' };

function playlistFixture(t) {
  const f = fixture(t);
  f.env.YOUTUBE_API_KEY = apiKeyFixture;
  f.h.catalogue.series = [
    { id: targetId, title: 'First series', episodes: [savedEpisode] },
    { id: 'other-series', title: 'Other series', episodes: [{ video: 'abcdefghijl', number: 1, season: 1 }] },
  ];
  const content = new Map();
  const previousCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    async match(key) { return content.get(key.url)?.clone(); },
    async put(key, response) {
      assert.equal(response.headers.get('Cache-Control'), 'public, max-age=3600');
      content.set(key.url, response.clone());
    },
  } } });
  t.after(() => {
    if (previousCaches) Object.defineProperty(globalThis, 'caches', previousCaches);
    else delete globalThis.caches;
  });
  return {
    ...f, cache: content,
    review: (auth, fields = {}) => f.api('drafts/playlist-review', auth, 'POST',
      { series: targetId, season: 2, revision: null, base: initial, playlist: playlistId, ...fields }),
    import: (auth, token, selected) => f.api('drafts/playlist-import', auth, 'POST', { token, selected }),
  };
}

test('playlist input accepts IDs and exact HTTPS YouTube playlist hosts', () => {
  for (const ref of [playlistId, 'https://www.youtube.com/playlist?list=' + playlistId,
    'https://m.youtube.com/playlist?list=' + playlistId, 'https://youtu.be/abcdefghijk?list=' + playlistId]) {
    assert.equal(playlistReference(ref), playlistId);
  }
  for (const ref of ['abcdefghijk!', 'https://youtube.com.evil.test/playlist?list=' + playlistId,
    'https://youtube.com@evil.test/playlist?list=' + playlistId, 'https://youtube.com:81/playlist?list=' + playlistId,
    'https://youtube.com/playlist?list=' + playlistId + '&list=PLduplicate01', 'http://youtube.com/playlist?list=' + playlistId,
    'https://youtu.be/anything/here?list=' + playlistId, 'https://youtu.be/abcdefghijk', 'https://youtube.com/watch?list=' + playlistId]) {
    assert.equal(playlistReference(ref), '', ref);
  }
});

test('playlist review verifies all videos, caps pagination, and imports only signed selections in playlist order', async t => {
  const f = playlistFixture(t);
  const auth = await f.cookie();
  const existing = savedEpisode.video;
  const other = 'abcdefghijl';
  const own = 'abcdefghijm';
  const wrongChannel = 'abcdefghijn';
  const unlisted = 'abcdefghijo';
  const noEmbed = 'abcdefghijp';
  const scheduled = 'abcdefghijq';
  const missing = 'abcdefghijr';
  const hidden = 'abcdefghijs';
  f.h.config.hiddenVideos = [hidden];
  const pages = [[existing, other], [own, other, wrongChannel], [unlisted, noEmbed], [scheduled, missing, hidden]];
  const details = [videoDetails(hidden), videoDetails(own, { snippet: { title: '<b>Real playlist title</b>' } }),
    videoDetails(other), videoDetails(existing), videoDetails(wrongChannel, { snippet: { channelId: 'other' } }),
    videoDetails(unlisted, { status: { privacyStatus: 'unlisted' } }), videoDetails(noEmbed, { status: { embeddable: false } }),
    videoDetails(scheduled, { snippet: { liveBroadcastContent: 'upcoming' } })];
  const calls = [];
  f.h.youtube = url => {
    calls.push(url);
    if (url.pathname.endsWith('/playlistItems')) {
      const index = Number(url.searchParams.get('pageToken') || 0);
      assert.equal(url.searchParams.get('playlistId'), playlistId);
      assert.ok(index < 4, 'fifth page must never be fetched');
      return Response.json({ items: videoItems(pages[index]), nextPageToken: String(index + 1) });
    }
    assert.ok(url.pathname.endsWith('/videos'));
    assert.deepEqual(url.searchParams.get('id').split(','), [...new Set(pages.flat())]);
    return Response.json({ items: details });
  };

  const response = await f.review(auth, { channelId: 'other' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Cache-Control'), /no-store/);
  const review = await response.json();
  assert.equal(review.skipped, 6);
  assert.equal(review.truncated, true);
  assert.equal(review.expires, now + 900);
  assert.equal(calls.length, 5);
  assert.deepEqual(review.alreadyInSeries.map(item => item.video), [existing]);
  assert.deepEqual(review.candidates.map(item => [item.video, item.otherSeries]), [[other, true], [own, false]]);
  const claims = JSON.parse(Buffer.from(review.token.split('.')[0], 'base64url'));
  assert.deepEqual(claims.candidates, review.candidates);
  assert.equal(f.cache.size, 1);
  const cached = await f.review(auth);
  assert.equal(cached.status, 200);
  assert.equal(calls.length, 5);
  assert.equal(f.db.prepare("SELECT attempts FROM admin_auth_limits WHERE scope LIKE 'playlist-import:%'").get().attempts, 1);

  assert.equal((await f.import(auth, review.token, [wrongChannel])).status, 400);
  assert.equal((await f.import(auth, review.token, [existing])).status, 400);
  assert.equal((await f.import(auth, review.token, [other, other])).status, 400);
  const forged = Buffer.from(JSON.stringify({ ...claims, season: 3 })).toString('base64url') + '.' + review.token.split('.')[1];
  assert.equal((await f.import(auth, forged, [other])).status, 400);
  assert.equal((await f.import(await f.cookie(owner, 'another-session'), review.token, [other])).status, 400);

  f.cache.clear();
  f.h.youtube = null;
  const result = await f.import(auth, review.token, [own, other]);
  assert.equal(result.status, 200);
  const draft = await result.json();
  assert.equal(draft.added, 2);
  assert.deepEqual(draft.catalogue.series[0].episodes, [
    savedEpisode, { video: other, number: 5, season: 2, title: 'Video ' + other },
    { video: own, number: 6, season: 2, title: '<b>Real playlist title</b>' },
  ]);
  assert.equal(draft.catalogue.series[1].episodes[0].video, other);
  assert.equal((await f.import(auth, review.token, [other])).status, 409);
  assert.equal((await f.import(auth, review.token, [own])).status, 409);
  const preview = await f.preview(draft.revision, auth);
  assert.equal(preview.status, 200);
  assert.ok(!(await preview.text()).includes('<b>Real playlist title</b>'));
  assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM admin_audit WHERE action = 'draft.playlist-import'").get().count, 1);

  f.h.youtube = url => Response.json({ items: url.pathname.endsWith('/playlistItems') ? videoItems([own]) : [videoDetails(own)] });
  const repeated = await (await f.review(auth, { revision: draft.revision })).json();
  assert.deepEqual(repeated.candidates, []);
  assert.equal(repeated.alreadyInSeries[0].video, own);
  assert.equal(repeated.token, undefined);
});

test('playlist review uses the shared daily counter, cache expiration, and a signed review expiration', async t => {
  const f = playlistFixture(t);
  const auth = await f.cookie(owner, 'quota-fixture', 'owner', now + 86400);
  const video = 'abcdefghijm';
  let calls = 0;
  f.h.youtube = url => {
    calls++;
    return Response.json({ items: url.pathname.endsWith('/playlistItems') ? videoItems([video]) : [videoDetails(video)] });
  };
  const signed = await (await f.review(auth)).json();
  f.advance(899);
  assert.equal((await f.review(auth)).status, 200);
  assert.equal(calls, 2);
  f.advance(1);
  assert.equal((await f.import(auth, signed.token, [video])).status, 400);
  f.advance(2700);
  assert.equal((await f.review(auth)).status, 200);
  assert.equal(calls, 4, 'the one-hour cache expired');
  for (let index = 2; index < 20; index++) {
    assert.equal((await f.review(auth, { playlist: 'PLVartaMore' + index })).status, 200);
  }
  assert.equal(calls, 40);
  assert.equal((await f.review(auth, { playlist: 'PLVartaOverLimit' })).status, 429);
  assert.equal((await f.review(auth)).status, 200, 'cache hits remain available at the cap');
  assert.equal(calls, 40);
  const utcMidnight = (Math.floor(now / 86400) + 1) * 86400;
  f.advance(utcMidnight - now - 3600);
  assert.equal((await f.review(auth, { playlist: 'PLVartaOverLimit' })).status, 200);
  assert.equal(calls, 42);
});

test('playlist routes protect the key, reject Editors, and keep manual editing available without a key', async t => {
  const f = playlistFixture(t);
  const auth = await f.cookie();
  const editor = 'editor@example.test';
  f.db.prepare('INSERT INTO admin_editors VALUES (?, ?, ?, ?)').run(await editorId(f.env, editor), 'masked', 'editor-grant', now);
  const editorCookie = await f.cookie(editor, 'id', 'editor-grant');
  assert.equal((await f.review()).status, 401);
  assert.equal((await f.review(editorCookie)).status, 403);
  assert.equal((await f.import(editorCookie, '', [])).status, 403);

  const logs = ['log', 'error', 'warn', 'info', 'debug'].map(name => t.mock.method(console, name, () => {}));
  f.h.youtube = () => { throw new Error('Upstream error including ' + apiKeyFixture); };
  const failure = await f.review(auth);
  assert.equal(failure.status, 503);
  assert.ok(!(await failure.text()).includes(apiKeyFixture));
  f.h.youtube = () => Response.json({ error: apiKeyFixture }, { status: 403 });
  const rejected = await f.review(auth);
  assert.equal(rejected.status, 503);
  assert.ok(!(await rejected.text()).includes(apiKeyFixture));
  f.h.youtube = url => Response.json({ items: url.pathname.endsWith('/playlistItems') ?
    videoItems(['abcdefghijm', 'abcdefghijq']) : [
      videoDetails('abcdefghijm', { snippet: { title: apiKeyFixture } }), videoDetails('abcdefghijq'),
    ] });
  const success = await f.review(auth);
  const body = await success.text();
  assert.ok(!body.includes(apiKeyFixture));
  const result = JSON.parse(body);
  assert.deepEqual(result.candidates.map(item => item.video), ['abcdefghijq']);
  assert.ok(!Buffer.from(result.token.split('.')[0], 'base64url').toString().includes(apiKeyFixture));
  assert.ok(logs.every(log => log.mock.callCount() === 0));

  delete f.env.YOUTUBE_API_KEY;
  const missing = await f.review(auth);
  assert.equal(missing.status, 503);
  assert.match((await missing.json()).error, /YOUTUBE_API_KEY Cloudflare secret/);
  assert.equal((await f.save(auth, { series: f.h.catalogue.series }, { revision: null, base: initial }, 'catalogue')).status, 200);
});

test('series ordering round-trips and duplicate positions are rejected on manual save and import', async t => {
  const f = playlistFixture(t);
  const auth = await f.cookie();
  const episodes = [savedEpisode, { ...savedEpisode, video: 'abcdefghijl', season: 6, number: 5 }];
  const data = { title: 'First series', id: targetId, episodes };
  const groups = seriesSeasons(episodes);
  const reordered = reorderEntries(groups, 1, 0, group => group.season).flatMap(([group, season]) =>
    group.entries.map(item => ({ ...item, season })));
  for (const position of [{ season: 2, number: 4 }, { season: 51, number: 4 }, { season: 2, number: 2.5 }]) {
    const invalid = await f.save(auth, { series: [{ ...data, episodes: [savedEpisode, { ...episodes[1], ...position }] }] },
      { revision: null, base: initial }, 'catalogue');
    assert.equal(invalid.status, 400);
  }
  const saved = await f.save(auth, { series: [{ ...data, episodes: reordered }] }, { revision: null, base: initial }, 'catalogue');
  assert.equal(saved.status, 200);
  const draft = await saved.json();
  const list = publishedSeries(draft.catalogue, new Set())[0];
  assert.deepEqual(list.episodes.map(episode => [episode.video, episode.season, episode.number]),
    [['abcdefghijl', 2, 5], ['abcdefghijk', 6, 4]]);

  // Simulate an older draft with colliding pairs, which remains readable for manual repair.
  const row = f.db.prepare('SELECT content FROM admin_draft_revisions WHERE id = ?').get(draft.revision);
  const content = JSON.parse(row.content);
  content.catalogue.series[0].episodes.push({ video: 'abcdefghijn', season: 2, number: 5, title: 'Collision' });
  f.db.prepare('UPDATE admin_draft_revisions SET content = ? WHERE id = ?').run(JSON.stringify(content), draft.revision);
  f.h.youtube = url => Response.json({ items: url.pathname.endsWith('/playlistItems') ?
    videoItems(['abcdefghijm']) : [videoDetails('abcdefghijm')] });
  const review = await (await f.review(auth, { revision: draft.revision })).json();
  const rejected = await f.import(auth, review.token, ['abcdefghijm']);
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error, /two episodes numbered 5/);
});

test('playlist verification batches up to four full pages into groups of fifty video IDs', async t => {
  const f = playlistFixture(t);
  const auth = await f.cookie();
  const ids = Array.from({ length: 200 }, (_, index) => String(index).padStart(11, '0'));
  const batches = Array.from({ length: 4 }, (_, index) => ids.slice(index * 50, (index + 1) * 50));
  const seen = [];
  f.h.youtube = url => {
    if (url.pathname.endsWith('/playlistItems')) {
      const page = Number(url.searchParams.get('pageToken') || 0);
      assert.ok(page < batches.length);
      return Response.json({ items: videoItems(batches[page]), nextPageToken: String(page + 1) });
    }
    const batch = url.searchParams.get('id').split(',');
    seen.push(batch);
    assert.equal(batch.length, 50);
    return Response.json({ items: [...batch].reverse().map(id => videoDetails(id)) });
  };
  const response = await f.review(auth);
  assert.equal(response.status, 200);
  const review = await response.json();
  assert.deepEqual(seen, batches);
  assert.equal(review.truncated, true);
  assert.deepEqual(review.candidates.map(item => item.video), ids);
  const tooMany = await f.import(auth, review.token, ids);
  assert.equal(tooMany.status, 400);
  assert.match((await tooMany.json()).error, /episode limit/);
});
