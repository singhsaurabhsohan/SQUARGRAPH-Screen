import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../workers/screen.js';
import { normaliseConfig, normaliseCatalogue } from '../workers/admin.js';

const MAIL = 'owner@example.test';
const env = { ADMIN_EMAIL: MAIL, ADMIN_SECRET: 'x'.repeat(40), GITHUB_TOKEN: 'ghp_test', RESEND_API_KEY: 're_test', ASSETS: { fetch: () => new Response('asset') } };
const origin = 'https://watch.example.test';
const calls = [];
const files = new Map();
globalThis.fetch = async (input, init = {}) => {
  const url = String(input);
  calls.push([url, init.method || 'GET', init.body]);
  if (url.startsWith('https://api.resend.com')) return Response.json({ id: '1' });
  const m = url.match(/contents\/([^?]+)/);
  if (m && (init.method || 'GET') === 'GET') return files.has(m[1]) ? Response.json({ sha: 's1', content: btoa(files.get(m[1])), type: 'file' }) : Response.json({ message: 'Not Found' }, { status: 404 });
  if (m && init.method === 'PUT') { files.set(m[1], atob(JSON.parse(init.body).content)); return Response.json({ ok: 1 }); }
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

test('saving validates and commits settings; covers must be webp', async () => {
  const { cookie } = await signIn();
  const saved = await call('/api/admin/config', { method: 'PUT', cookie, body: { mode: 'manual', interval: 99, slides: [{ title: 'A', link: 'https://example.com/x', cover: '/assets/covers/a.webp' }], overrides: { abcdefghijk: { hidden: true } } } });
  assert.equal(saved.status, 200);
  const stored = JSON.parse(files.get('assets/data/covers.json'));
  assert.equal(stored.interval, 30);
  assert.equal(stored.slides[0].enabled, true);
  assert.equal((await call('/api/admin/config', { method: 'PUT', cookie, body: { slides: [{ title: 'A', link: 'javascript:alert(1)' }] } })).status, 400);
  assert.equal((await call('/api/admin/config', { method: 'PUT', cookie, body: { slides: [{ title: 'A', cover: 'https://evil/x.webp' }] } })).status, 400);
  assert.equal((await call('/api/admin/covers', { method: 'POST', cookie, body: { name: 'x', data: btoa('not an image') } })).status, 400);
  const webp = btoa('RIFF\0\0\0\0WEBPVP8 ');
  const up = await call('/api/admin/covers', { method: 'POST', cookie, body: { name: 'My Cover', data: webp } });
  assert.match((await up.json()).path, /^\/assets\/covers\/my-cover-[a-z0-9]+\.webp$/);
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
  const res = await call('/api/admin/catalogue', { method: 'PUT', cookie, body: { series: [{ title: 'Show', episodes: [{ video: 'abcdefghijk' }] }] } });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(files.get('assets/data/catalogue.json')).series[0].id, 'show');
});

test('catalogue metadata survives an admin save, reload and older series-only clients', async () => {
  const { cookie } = await signIn();
  const metadata = { title: 'Film', id: 'abcdefghijk', genre: 'Drama', year: 2020, duration: 95,
    tags: ['History', ' history ', 'Cold War'], trailer: 'zyxwvutsrqp', cover: '/assets/covers/film.webp' };
  const input = { titles: [metadata], series: [{ ...metadata, id: 'show', episodes: [{ video: metadata.id }] }] };
  const write = await call('/api/admin/catalogue', { method: 'PUT', cookie, body: input });
  assert.equal(write.status, 200);
  const { catalogue } = await write.json();
  assert.deepEqual(catalogue.titles[0].tags, ['history', 'cold war']);
  assert.equal(catalogue.series[0].trailer, metadata.trailer);
  assert.equal(catalogue.titles[0].duration, 95);
  assert.deepEqual(JSON.parse(files.get('assets/data/catalogue.json')), catalogue);

  const reload = await call('/api/admin/catalogue', { cookie });
  assert.deepEqual((await reload.json()).catalogue, catalogue);
  const seriesOnly = await call('/api/admin/catalogue', { method: 'PUT', cookie, body: { series: catalogue.series } });
  assert.deepEqual((await seriesOnly.json()).catalogue, catalogue);
  for (const invalid of [
    { titles: [{ ...metadata, trailer: 'https://www.youtube.com/watch?v=zyxwvutsrqp' }] },
    { titles: [{ ...metadata, id: '../invalid' }] },
    { series: [{ ...input.series[0], trailer: '<iframe>' }] },
    { titles: [metadata, metadata] },
  ]) {
    assert.equal((await call('/api/admin/catalogue', { method: 'PUT', cookie, body: invalid })).status, 400);
  }
  assert.equal(normaliseCatalogue({ titles: [{ ...metadata, duration: -1 }] }).titles[0].duration, undefined);
});

test('scheduled public teasers survive round-trip and series-only admin saves', async () => {
  const { cookie } = await signIn();
  const upcoming = [{
    title: 'Teaser fixture', releaseAt: '2029-08-04T10:30:00+05:30',
    description: 'Fixture description', cover: '/assets/covers/sample.webp',
  }];
  const write = await call('/api/admin/catalogue', { method: 'PUT', cookie, body: {
    series: [], titles: [], upcoming: [...upcoming, { title: 'Invalid', releaseAt: '2029-02-29T10:00Z' }],
  } });
  assert.equal(write.status, 200);
  assert.deepEqual((await write.json()).catalogue.upcoming, upcoming);
  const seriesOnly = await call('/api/admin/catalogue', { method: 'PUT', cookie, body: { series: [{ title: 'Series fixture' }] } });
  assert.deepEqual((await seriesOnly.json()).catalogue.upcoming, upcoming);
  const reload = await call('/api/admin/catalogue', { cookie });
  assert.deepEqual((await reload.json()).catalogue.upcoming, upcoming);
});
