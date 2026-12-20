// Run against a local Worker. Browser fixtures stand in for account data and YouTube playback.
import assert from 'node:assert/strict';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
const base = process.env.VARTA_TEST_URL || 'http://127.0.0.1:8787';
const videos = [
  { id: 'film0000001', title: 'Fixture first', duration: 100, tags: ['Archive', 'Travel'], embeddable: true },
  { id: 'film0000002', title: 'Fixture restricted', duration: 100, tags: ['Archive', 'Travel'], embeddable: true },
  { id: 'film0000003', title: 'Fixture last', duration: 100, tags: ['Archive', 'Travel'], embeddable: true },
  { id: 'film0000004', title: 'Fixture unrated', duration: 100, embeddable: true },
];
const [first, restricted, last, unrated] = videos;
const catalogue = { titles: [
  { ...first, rating: 'U' }, { ...restricted, rating: 'A' }, { ...last, rating: 'UA 7+' },
], series: [{ id: 'fixture-series', title: 'Fixture series', rating: 'UA 7+', episodes: [
  { video: first.id, title: first.title, season: 1, number: 1 },
  { video: restricted.id, title: restricted.title, season: 1, number: 2, rating: 'A' },
  { video: last.id, title: last.title, season: 1, number: 3 },
] }] };
const avatar = { id: 'default', nickname: 'Viewer', avatar: 'sun', ageLimit: null, locked: false, autoplay: true };
const initial = {
  saved: [], watched: [], removed: [],
  history: [{ id: first.id, title: first.title, field: 'videos', position: 22, duration: 100, updatedAt: Date.now() - 2000 }],
};

async function setup(context, active, history = initial) {
  const page = await context.newPage();
  await page.route('**/api/uploads', route => route.fulfill({ json: { channels: [{ id: 'UCwUs6lYQBYzfP1yheQXip4A', videos, playlists: [] }] } }));
  await page.route('**/assets/data/catalogue.json', route => route.fulfill({ json: catalogue }));
  await page.route('**/api/me/session', route => route.fulfill({ json: { available: true, signedIn: true, email: 'adult@example.test' } }));
  await page.route('**/api/me/profiles', route => route.fulfill({ json: { available: true, active, profiles: [active], library: history, revision: 0 } }));
  await page.route('**/api/me/ratings?*', route => route.fulfill({ json: { available: true, up: 2, vote: 1 } }));
  await page.route('https://www.youtube.com/embed/**', route => route.fulfill({ body: '<!doctype html><title>Player fixture</title>', contentType: 'text/html' }));
  await page.addInitScript(() => {
    window.YT = { Player: class {
      constructor(_frame, config) { window.playbackEvents = config.events; }
      getCurrentTime() { return 42; }
      getDuration() { return 100; }
      destroy() {}
    } };
  });
  return page;
}

try {
  const context = await browser.newContext({ viewport: { width: 768, height: 900 }, reducedMotion: 'reduce' });
  const child = await setup(context, { ...avatar, nickname: 'Junior nickname', ageLimit: 'UA 7+', locked: true });
  await child.goto(base + '/?watch=' + restricted.id);
  await child.locator('#latest .screen-tile').first().waitFor();
  assert.equal(await child.locator('#latest .screen-tile').count(), 2);
  assert.equal(await child.locator('dialog.screen-player[open]').count(), 0);
  await child.getByRole('button', { name: 'Search VARTA' }).click();
  await child.getByRole('searchbox').fill('fixture');
  await child.getByRole('status').filter({ hasText: '3 results.' }).waitFor();
  assert.equal(await child.getByRole('dialog', { name: 'Search VARTA' }).getByText(restricted.title, { exact: true }).count(), 0);
  assert.equal(await child.getByRole('dialog', { name: 'Search VARTA' }).getByText(unrated.title, { exact: true }).count(), 0);
  await child.goto(base + '/title/?id=' + restricted.id);
  await child.getByRole('heading', { name: 'Title locked' }).waitFor();
  assert.equal(await child.locator('iframe').count(), 0);
  await child.goto(base + '/title/?id=' + first.id);
  await child.getByRole('heading', { name: first.title }).waitFor();
  assert.equal(await child.locator('[data-title-related]').getByText(restricted.title).count(), 0);
  assert.equal(await child.locator('[data-title-seasons]').getByText(restricted.title).count(), 0);
  await child.goto(base + '/series/?s=fixture-series&e=' + restricted.id);
  await child.getByRole('heading', { name: 'Title locked' }).waitFor();
  assert.equal(await child.locator('iframe').count(), 0);
  await context.close();

  const adultContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  const adult = await setup(adultContext, avatar);
  const profileWrites = [];
  await adult.route('**/api/me/profiles/library', route => {
    profileWrites.push(route.request().postDataJSON());
    return route.fulfill({ json: { revision: profileWrites.length, library: route.request().postDataJSON().library } });
  });
  await adult.goto(base);
  await adult.locator('#continue .screen-tile').waitFor();
  await adult.locator('#continue').getByRole('button', { name: 'Mark as watched' }).click();
  await adult.locator('#continue').waitFor({ state: 'hidden' });
  await adult.waitForResponse(response => response.url().endsWith('/api/me/profiles/library'));
  assert.equal(profileWrites[0].library.watched[0].id, first.id);
  assert.equal(profileWrites[0].library.removed[0].list, 'history');
  await adult.goto(base);
  await adult.getByRole('button', { name: `Remove ${first.title} from Continue Watching` }).click();
  await adult.locator('#continue').waitFor({ state: 'hidden' });
  await adult.waitForResponse(response => response.url().endsWith('/api/me/profiles/library'));
  assert.equal(profileWrites[1].library.removed[0].id, first.id);
  assert.deepEqual(profileWrites[1].library.watched, []);

  await adult.goto(base + '/title/?id=' + first.id + '&t=44');
  await adult.getByRole('button', { name: 'Play', exact: true }).click();
  const embed = adult.locator('dialog.screen-player iframe');
  assert.equal(new URL(await embed.getAttribute('src')).searchParams.get('start'), '44');
  await adult.keyboard.press('Escape');
  await adult.goto(base + '/title/?id=' + first.id + '&t=100');
  await adult.getByRole('button', { name: 'Resume', exact: true }).click();
  assert.equal(new URL(await embed.getAttribute('src')).searchParams.get('start'), '22');

  await adult.goto(base + '/series/?s=fixture-series&e=' + first.id);
  await adult.locator('[data-series-stage] iframe').waitFor();
  await adult.waitForFunction(() => Boolean(window.playbackEvents));
  await adult.evaluate(() => window.playbackEvents.onStateChange({ data: 0 }));
  await adult.getByText('Next episode in 5 seconds:', { exact: false }).waitFor();
  await adult.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await adult.locator('.screen-next-episode').count(), 0);
  assert.match(await adult.locator('[data-series-stage] iframe').getAttribute('src'), new RegExp(first.id));
  await adult.evaluate(() => window.playbackEvents.onStateChange({ data: 0 }));
  await adult.getByRole('button', { name: 'Play next now' }).click();
  assert.match(await adult.locator('[data-series-stage] iframe').getAttribute('src'), new RegExp(restricted.id));
  await adult.clock.install({ time: new Date() });
  const now = await adult.evaluate(() => Date.now());
  await adult.clock.pauseAt(now + 1000);
  await adult.evaluate(() => window.playbackEvents.onStateChange({ data: 0 }));
  await adult.clock.runFor(4999);
  assert.match(await adult.locator('[data-series-stage] iframe').getAttribute('src'), new RegExp(restricted.id));
  await adult.clock.runFor(1);
  assert.match(await adult.locator('[data-series-stage] iframe').getAttribute('src'), new RegExp(last.id));
  const noAutoplay = await setup(adultContext, { ...avatar, autoplay: false });
  await noAutoplay.goto(base + '/series/?s=fixture-series&e=' + first.id);
  await noAutoplay.waitForFunction(() => Boolean(window.playbackEvents));
  await noAutoplay.evaluate(() => window.playbackEvents.onStateChange({ data: 0 }));
  assert.equal(await noAutoplay.locator('.screen-next-episode').count(), 0);
  await adultContext.close();

  const adminContext = await browser.newContext({ viewport: { width: 320, height: 780 } });
  const admin = await setup(adminContext, avatar);
  const errors = [];
  admin.on('pageerror', error => errors.push(error.message));
  await admin.route('**/api/admin/session', route => route.fulfill({ json: { ready: true, signedIn: true, role: 'owner', adminToolsReady: true, publishingReady: true } }));
  await admin.route('**/api/admin/config', route => route.fulfill({ json: { config: {} } }));
  await admin.route('**/api/admin/analytics?*', route => route.fulfill({
    status: 503, json: { error: 'Apply migration 0003 to enable VARTA analytics.' },
  }));
  const fixture = { revision: null, live: 'a'.repeat(40), base: 'a'.repeat(40), config: {}, catalogue, staged: [], removals: [] };
  await admin.route('**/api/admin/drafts', route => route.fulfill({ json: fixture }));
  let submitted;
  await admin.route('**/api/admin/catalogue', route => {
    if (route.request().method() === 'PUT') {
      submitted = route.request().postDataJSON().content;
      return route.fulfill({ json: { ...fixture, revision: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', catalogue: submitted } });
    }
    return route.fulfill({ json: { catalogue } });
  });
  await admin.goto(base + '/admin/');
  await admin.locator('#stats .ad-stat').first().waitFor();
  await admin.getByRole('tab', { name: 'Series', exact: true }).click();
  const fields = admin.locator('#seriesRows select');
  await fields.first().waitFor();
  assert.equal(await fields.count(), 4);
  assert.deepEqual(await fields.first().locator('option').evaluateAll(options => options.map(option => option.value)),
    ['', 'U', 'UA 7+', 'UA 13+', 'UA 16+', 'A']);
  await fields.first().selectOption('UA 13+');
  await fields.nth(1).selectOption('UA 16+');
  await admin.getByRole('button', { name: 'Save draft' }).click();
  await admin.getByText('Series draft saved', { exact: false }).waitFor();
  assert.equal(submitted.series[0].rating, 'UA 13+');
  assert.equal(submitted.series[0].episodes[0].rating, 'UA 16+');
  assert.deepEqual(errors, []);
  await adminContext.close();

  console.log('Viewer browser checks passed: profile isolation in browse and search, locked links, watched sync, playback offsets, and next-episode controls.');
} finally {
  await browser.close();
}
