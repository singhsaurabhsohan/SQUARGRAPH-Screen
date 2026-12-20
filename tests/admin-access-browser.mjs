// Run against local Wrangler. Account and GitHub data are browser fixtures.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
const base = process.env.VARTA_TEST_URL || 'http://127.0.0.1:8787';
const viewer = 'viewer@example.test';
const video = { id: 'abcdefghijk', title: 'VARTA test fixture', views: 35 };

async function pageFor(role, adminToolsReady = true) {
  const page = await browser.newPage({ viewport: { width: 320, height: 780 }, reducedMotion: 'reduce' });
  await page.route('**/api/uploads', route => route.fulfill({ json: {
    channels: [{ id: 'UCwUs6lYQBYzfP1yheQXip4A', videos: [video], playlists: [] }],
  } }));
  await page.route('**/api/admin/session', route => route.fulfill({ json: { ready: true, signedIn: true, role, adminToolsReady } }));
  await page.route('**/api/admin/config', route => route.fulfill({ json: { config: { mode: 'auto' } } }));
  await page.route('**/api/admin/analytics?*', route => route.fulfill({
    status: 503, json: { error: 'Apply migration 0003 to enable VARTA analytics.' },
  }));
  await page.route('**/api/admin/catalogue', route => route.fulfill({ json: { catalogue: { series: [
    { id: 'fixture', title: 'VARTA test series', episodes: [{ video: video.id, title: video.title, season: 1, number: 1 }] },
  ] } } }));
  await page.route('**/api/admin/covers', route => route.fulfill({ json: { covers: [{ path: '/assets/images/screen-hero.webp', size: 17000 }] } }));
  return page;
}

async function open(page) {
  await page.goto(base + '/admin/');
  await page.locator('#stats .ad-stat').first().waitFor();
}

try {
  const editor = await pageFor('editor');
  const writes = [];
  editor.on('request', request => { if (request.url().includes('/api/admin/') && request.method() !== 'GET') writes.push(request.url()); });
  await open(editor);
  await editor.getByText('Editor · Read-only access', { exact: true }).waitFor();
  assert.equal(await editor.getByRole('tab', { name: 'Viewers', exact: true }).count(), 0);
  const overview = editor.getByRole('tab', { name: 'Overview' });
  await overview.focus();
  await editor.keyboard.press('ArrowRight');
  const hero = editor.getByRole('tab', { name: 'Hero slides' });
  assert.equal(await hero.evaluate(element => element === document.activeElement), true);
  assert.equal(await hero.getAttribute('aria-selected'), 'true');
  assert.equal(await editor.getByLabel('Button text').first().isDisabled(), true);
  assert.equal(await editor.getByRole('button', { name: 'Save changes' }).count(), 0);
  await editor.getByRole('tab', { name: 'Series', exact: true }).click();
  await editor.getByLabel('Series age rating').waitFor();
  assert.equal(await editor.getByLabel('Series age rating').isDisabled(), true);
  assert.equal(await editor.getByRole('button', { name: 'Add episode' }).count(), 0);
  await editor.getByRole('tab', { name: 'Media library' }).click();
  await editor.locator('#library .ad-tile').waitFor();
  assert.equal(await editor.getByRole('button', { name: 'Upload cover' }).count(), 0);
  assert.equal(await editor.getByRole('button', { name: 'Delete' }).count(), 0);
  assert.deepEqual(writes, []);
  await editor.close();

  const legacy = await pageFor('owner', false);
  await open(legacy);
  await legacy.getByText(/Apply migration 0002/).waitFor();
  assert.equal(await legacy.getByRole('tab', { name: 'Editors', exact: true }).count(), 0);
  await legacy.getByRole('tab', { name: 'Hero slides' }).click();
  assert.equal(await legacy.getByRole('button', { name: 'Save changes' }).isVisible(), true);
  await legacy.close();

  const owner = await pageFor('owner');
  const viewerWrites = [];
  await owner.route('**/api/admin/viewers**', route => {
    const req = route.request();
    const location = new URL(req.url());
    const action = location.pathname.split('/').at(-1);
    if (action === 'lookup') return route.fulfill({ json: { found: req.postDataJSON().email === viewer, email: 'v***@e***.test' } });
    if (action === 'export') return route.fulfill({ json: { account: { email: viewer } }, headers: { 'Cache-Control': 'no-store' } });
    if (req.method() === 'DELETE') {
      viewerWrites.push(req.postDataJSON());
      return route.fulfill({ json: { ok: true } });
    }
    const after = location.searchParams.get('after');
    return route.fulfill({ json: {
      viewers: [{ email: after ? 'b***@e***.test' : 'v***@e***.test', lastLogin: 7, createdAt: 4 }],
      next: after ? null : 'fixture-cursor',
    } });
  });
  await open(owner);
  await owner.getByRole('tab', { name: 'Viewers' }).click();
  await owner.getByText('Page 1', { exact: true }).waitFor();
  await owner.getByRole('button', { name: 'Next 25' }).click();
  await owner.getByText('Page 2', { exact: true }).waitFor();
  await owner.getByRole('button', { name: 'Previous' }).click();
  await owner.getByText('Page 1', { exact: true }).waitFor();
  await owner.getByLabel('Exact viewer email').fill(viewer);
  await owner.getByRole('button', { name: 'Find viewer' }).click();
  await owner.getByText('Viewer found · v***@e***.test').waitFor();
  const downloaded = owner.waitForEvent('download');
  await owner.getByRole('button', { name: 'Export viewer data' }).click();
  const download = await downloaded;
  assert.equal(download.suggestedFilename(), 'varta-viewer-data.json');
  assert.deepEqual(JSON.parse(await readFile(await download.path(), 'utf8')), { account: { email: viewer } });
  await owner.getByRole('button', { name: 'Delete viewer', exact: true }).click();
  await owner.getByLabel('Type the full viewer email').fill(viewer);
  await owner.getByRole('button', { name: 'Delete account and data' }).click();
  await owner.getByText('Viewer account and data deleted.').waitFor();
  assert.deepEqual(viewerWrites, [{ email: viewer, confirmation: viewer }]);
  assert.equal(await owner.getByLabel('Exact viewer email').evaluate(element => element === document.activeElement), true);
  await owner.close();
  console.log('Admin browser checks passed: Editor read-only controls, keyboard tabs, Owner fallback, viewer paging, lookup, download, and typed confirmation.');
} finally {
  await browser.close();
}
