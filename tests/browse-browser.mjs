// Run against local Wrangler. PLAYWRIGHT_MODULE and CHROMIUM_EXECUTABLE are optional.
import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
const base = process.env.VARTA_TEST_URL || 'http://127.0.0.1:8787';
const video = { id: 'abcdefghijk', title: 'Fixture video', views: 25, embeddable: true };
const trailer = { id: 'ABCDEFGHIJK', title: 'Fixture trailer', views: 12, embeddable: true };
const channel = { id: 'UCwUs6lYQBYzfP1yheQXip4A', videos: [video, trailer], playlists: [] };

try {
  const page = await browser.newPage({ viewport: { width: 320, height: 780 }, reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/uploads', route => route.fulfill({ json: { channels: [channel] } }));
  await page.route('**/assets/data/catalogue.json', route => route.fulfill({ json: {
    titles: [{ ...video, trailer: trailer.id }],
  } }));
  await page.route('**/assets/data/covers.json', route => route.fulfill({ json: { hiddenVideos: [video.id] } }));
  await page.goto(`${base}/title/?id=${video.id}`);
  await page.getByRole('heading', { name: 'Title unavailable' }).waitFor();
  assert.equal(await page.locator('iframe').count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Play', exact: true }).count(), 0);

  await page.goto(`${base}/?watch=${video.id}`);
  await page.locator('#latest .screen-tile').waitFor();
  assert.equal(await page.locator('dialog[open]').count(), 0);
  await page.unroute('**/assets/data/covers.json');

  const writes = [];
  await page.route('**/api/me/session', route => route.fulfill({ json: { available: true, signedIn: true, email: 'viewer@example.test' } }));
  await page.route('**/api/me/data', route => {
    if (route.request().method() === 'PUT') writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { library: { saved: [], history: [] } } });
  });
  const pull = page.waitForResponse(response => response.url().endsWith('/api/me/data'));
  await page.goto(`${base}/title/?id=${video.id}`);
  await pull;
  await page.getByRole('heading', { name: video.title }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Trailer', exact: true }).count(), 0);
  const myList = page.getByRole('button', { name: /My List:/ });
  await myList.click();
  await myList.click();
  await myList.click();
  assert.equal(writes.length, 0);
  await page.waitForResponse(response => response.request().method() === 'PUT' && response.url().endsWith('/api/me/data'));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].library.saved[0].id, video.id);

  trailer.embedVerified = true;
  await page.goto(`${base}/title/?id=${video.id}`);
  await page.getByRole('button', { name: 'Trailer', exact: true }).waitFor();

  for (const [path, status] of [
    ['/admin/', 200], ['/series/', 200], ['/privacy/', 200], ['/title/', 200], ['/phase-one-missing/', 404],
    ['/api/me/session', 200], ['/api/admin/session', 200], ['/api/youtube/session', 200], ['/api/uploads', 307], ['/api/uploads/', 307],
  ]) {
    const response = await page.request.get(base + path, { maxRedirects: 0 });
    assert.equal(response.status(), status, path);
    if (path === '/title/') assert.equal(response.headers()['x-robots-tag'], 'noindex');
  }
  assert.deepEqual(errors, []);
  console.log('Browser regressions passed: routes, hidden direct links, verified trailers, and debounced library sync.');
} finally {
  await browser.close();
}
