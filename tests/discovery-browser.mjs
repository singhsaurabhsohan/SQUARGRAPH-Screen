// Run against local Wrangler. PLAYWRIGHT_MODULE and CHROMIUM_EXECUTABLE are optional.
import assert from 'node:assert/strict';
import { searchHistoryKey } from '../assets/js/screen-search-history.js';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
const base = process.env.VARTA_TEST_URL || 'http://127.0.0.1:8787';
const first = { id: 'abcdefghijk', title: 'Café film', views: 25, published: '2025-10-01T00:00:00Z', duration: 200,
  embeddable: true, embedVerified: true };
const second = { id: 'ABCDEFGHIJK', title: 'Coast film', views: 12, published: '2026-10-01T00:00:00Z', duration: 1200,
  embeddable: true };
const hidden = { id: 'private0012', title: 'Hidden film', embeddable: true, embedVerified: true };
const channel = { id: 'UCwUs6lYQBYzfP1yheQXip4A', videos: [first, second, hidden], playlists: [] };
const data = {
  titles: [{ id: first.id, title: first.title, genre: 'Test documentary' }],
  series: [{ id: 'test-series', title: 'Coast series', genre: 'Test travel', episodes: [{ video: second.id, season: 1, number: 1 }] }],
  upcoming: [],
};

async function fixtures(page, catalogue = data) {
  await page.route('**/api/uploads', route => route.fulfill({ json: { channels: [channel] } }));
  await page.route('**/assets/data/covers.json', route => route.fulfill({ json: { hiddenVideos: [hidden.id], autoplay: false } }));
  await page.route('**/assets/data/catalogue.json', route => route.fulfill({ json: catalogue }));
  await page.route('https://www.youtube-nocookie.com/**', route => route.fulfill({ body: '<!doctype html><title>Test preview</title>', contentType: 'text/html' }));
}

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'no-preference' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await fixtures(page);
  const writes = [];
  await page.route('**/api/me/session', route => route.fulfill({ json: { available: true, signedIn: true, email: 'viewer@example.test' } }));
  await page.route('**/api/me/data', route => {
    if (route.request().method() === 'PUT') writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { library: { saved: [], history: [] } } });
  });
  const accountLoad = page.waitForResponse(response => response.request().method() === 'GET' && response.url().endsWith('/api/me/data'));
  const response = await page.goto(base);
  await accountLoad;
  assert.match(response.headers()['content-security-policy'], /frame-src[^;]*https:\/\/www\.youtube-nocookie\.com/);
  assert.equal(await page.locator('[data-coming-soon]').isVisible(), false);

  const opener = page.getByRole('button', { name: 'Search VARTA' });
  await opener.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Search VARTA' });
  const input = dialog.getByRole('searchbox');
  const status = dialog.getByRole('status');
  assert.equal(await input.evaluate(node => node === document.activeElement), true);
  assert.match(await dialog.locator('#screen-search-scope').textContent(), /recent uploads and published series/);
  assert.equal(await dialog.getByLabel('Genre').locator('option').count(), 3);
  await dialog.getByLabel('Genre').selectOption('test travel');
  await status.getByText('2 results.').waitFor();
  await dialog.getByRole('button', { name: 'Reset filters' }).click();

  await page.clock.install({ time: new Date('2026-10-07T12:00:00Z') });
  await page.clock.pauseAt(new Date('2026-10-07T12:01:00Z'));
  await input.fill('cafe');
  await page.clock.runFor(179);
  assert.equal(await dialog.getByRole('link').count(), 0);
  await page.clock.runFor(1);
  await status.getByText('1 result.').waitFor();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), searchHistoryKey), null);
  await page.keyboard.press('Enter');
  assert.deepEqual(JSON.parse(await page.evaluate(key => localStorage.getItem(key), searchHistoryKey)).map(entry => entry.query), ['cafe']);
  const result = dialog.getByRole('link', { name: /Café film/ });
  await result.focus();
  await page.keyboard.press('Tab');
  const close = dialog.getByRole('button', { name: 'Close search' });
  assert.equal(await close.evaluate(node => node === document.activeElement), true);
  await page.keyboard.press('Shift+Tab');
  assert.equal(await result.evaluate(node => node === document.activeElement), true);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await opener.evaluate(node => node === document.activeElement), true);
  await page.clock.resume();

  await opener.click();
  await input.fill('hidden');
  await status.getByText('0 results. No titles match your search.').waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(writes.length, 0);
  const saved = page.locator('#latest').getByRole('button', { name: 'My List: Café film' });
  const write = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().endsWith('/api/me/data'));
  await saved.click();
  assert.equal(await saved.getAttribute('aria-pressed'), 'true');
  await page.clock.runFor(3050);
  await write;
  assert.equal(writes.length, 1);
  assert.deepEqual(Object.keys(writes[0].library).sort(), ['history', 'saved']);
  assert.equal(writes[0].library.saved[0].id, first.id);
  assert.equal(JSON.stringify(writes[0]).includes('cafe'), false);

  await opener.click();
  await input.fill('');
  await dialog.getByRole('button', { name: 'cafe', exact: true }).waitFor();
  await dialog.getByRole('button', { name: 'Clear recent searches' }).click();
  assert.equal(await page.evaluate(key => localStorage.getItem(key), searchHistoryKey), null);
  await page.keyboard.press('Escape');

  const cover = page.locator('#latest').getByRole('link', { name: 'Details for Café film' });
  await cover.scrollIntoViewIfNeeded();
  const time = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(time + 60_000);
  await cover.hover();
  await page.clock.runFor(699);
  assert.equal(await page.locator('.screen-hover-preview').count(), 0);
  await page.clock.runFor(1);
  const preview = page.locator('.screen-hover-preview');
  await preview.waitFor();
  const url = new URL(await preview.getAttribute('src'));
  assert.equal(url.hostname, 'www.youtube-nocookie.com');
  assert.equal(url.searchParams.get('mute'), '1');
  assert.equal(url.searchParams.get('autoplay'), '1');
  assert.ok((await preview.boundingBox()).height >= 200);
  await page.mouse.move(2, 2);
  await preview.waitFor({ state: 'detached' });
  await page.clock.resume();
  assert.deepEqual(errors, []);

  for (const viewport of [
    { viewport: { width: 320, height: 780 }, hasTouch: true, isMobile: true },
    { viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' },
  ]) {
    const context = await browser.newContext(viewport);
    const muted = await context.newPage();
    await fixtures(muted, { titles: [{ id: first.id, title: first.title, genre: 'Only genre' }] });
    await muted.goto(base + '/?search=1');
    await muted.locator('#latest .screen-tile').first().waitFor();
    const modal = muted.getByRole('dialog', { name: 'Search VARTA' });
    assert.equal(await modal.getByLabel('Genre').isVisible(), false);
    await muted.keyboard.press('Escape');
    await muted.locator('#latest').getByRole('link', { name: 'Details for Café film' }).hover();
    await muted.waitForTimeout(750);
    assert.equal(await muted.locator('.screen-hover-preview').count(), 0);
    await context.close();
  }

  const schedule = await browser.newPage({ reducedMotion: 'reduce' });
  const scheduled = '2029-03-04T12:00:00Z';
  await schedule.clock.install({ time: new Date('2029-03-04T11:58:00Z') });
  await schedule.clock.pauseAt(new Date('2029-03-04T11:59:59Z'));
  await fixtures(schedule, { ...data, upcoming: [
    { title: 'Upcoming fixture', releaseAt: scheduled },
    { title: 'Invalid date fixture', releaseAt: '2029-02-29T12:00:00Z' },
  ] });
  await schedule.goto(base);
  await schedule.getByText('Upcoming fixture', { exact: true }).waitFor();
  assert.equal(await schedule.getByText('Invalid date fixture', { exact: true }).count(), 0);
  await schedule.clock.runFor(999);
  assert.equal(await schedule.locator('[data-coming-soon]').isVisible(), true);
  await schedule.clock.runFor(1);
  assert.equal(await schedule.locator('[data-coming-soon]').isVisible(), false);

  console.log('Discovery browser checks passed: debounce, focus, filters, privacy, previews, CSP and schedule boundary.');
} finally {
  await browser.close();
}
