import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import worker from '../workers/screen.js';

const origin = 'https://watch.squargraph.com';
const known = new Map([['/admin/', 'admin/index.html'], ['/series/', 'series/index.html'],
  ['/privacy/', 'privacy/index.html'], ['/title/', 'title/index.html']]);

test('the 404 configuration serves a dedicated fallback without intercepting existing routes', async () => {
  const config = JSON.parse(await readFile(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
  assert.equal(config.assets.not_found_handling, '404-page');
  assert.deepEqual(config.assets.run_worker_first, [
    '/api/uploads', '/api/uploads/', '/api/youtube/*', '/api/admin/*', '/admin/preview/*', '/api/me/*',
    '/api/analytics/playback', '/assets/data/editorial.json', '/assets/data/library.json',
  ]);
  const requestedAssets = [];
  const env = { ASSETS: { async fetch(request) {
    const { pathname } = new URL(request.url);
    requestedAssets.push(pathname);
    const asset = known.get(pathname);
    const body = await readFile(new URL(`../${asset ?? '404.html'}`, import.meta.url), 'utf8');
    return new Response(body, { status: asset ? 200 : 404, headers: { 'Content-Type': 'text/html' } });
  } } };
  const request = path => worker.fetch(new Request(origin + path), env);
  for (const path of known.keys()) assert.equal((await request(path)).status, 200, path);
  const missing = await request('/missing');
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /<h1>Page not found<\/h1>/);
  for (const path of ['/api/admin/session', '/api/me/session', '/api/youtube/session']) {
    const response = await request(path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('Content-Type'), /application\/json/);
  }
  for (const path of ['/api/uploads', '/api/uploads/']) {
    const response = await request(path);
    assert.equal(response.status, 307);
    assert.equal(response.headers.get('Location'), 'https://squargraph-screen.vercel.app/api/uploads');
  }
  assert.equal((await request('/api/analytics/playback')).status, 405);
  assert.equal((await request('/admin/preview/?revision=sample')).status, 401);
  assert.deepEqual(requestedAssets, [...known.keys(), '/missing']);
});
