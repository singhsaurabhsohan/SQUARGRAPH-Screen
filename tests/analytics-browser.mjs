// Run against local Wrangler with Playwright and Chromium.
import assert from 'node:assert/strict';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
const base = process.env.VARTA_TEST_URL || 'http://127.0.0.1:8787';
const video = { id: 'abcdefghijk', title: 'VARTA test fixture', views: 35, duration: 120, embeddable: true };
const feed = { channels: [{ id: 'UCwUs6lYQBYzfP1yheQXip4A', videos: [video], playlists: [] }] };
const report = {
  period: { from: '2026-12-14', through: '2026-12-20', zone: 'IST' },
  summary: { views: 12, watchSeconds: 2400, registered: 2 },
  top: [{ ...video, views: 12, watchSeconds: 2400 }],
};

async function adminPage(role, respond) {
  const page = await browser.newPage({ viewport: { width: 320, height: 780 }, reducedMotion: 'reduce' });
  await page.route('**/api/uploads', route => route.fulfill({ json: feed }));
  await page.route('**/api/admin/session', route => route.fulfill({
    json: { ready: true, signedIn: true, role, adminToolsReady: true },
  }));
  await page.route('**/api/admin/config', route => route.fulfill({ json: { config: { mode: 'auto' } } }));
  await page.route('**/api/admin/analytics?*', respond);
  return page;
}

try {
  const requested = [];
  const owner = await adminPage('owner', route => {
    requested.push(new URL(route.request().url()).searchParams.get('days'));
    return route.fulfill({ json: report });
  });
  await owner.route('**/api/admin/analytics.csv?*', route => {
    assert.equal(new URL(route.request().url()).searchParams.get('days'), '90');
    return route.fulfill({
      body: '"Title","Approximate VARTA views"\r\n"Fixture","12"\r\n',
      headers: { 'Content-Type': 'text/csv', 'Cache-Control': 'no-store' },
    });
  });
  await owner.goto(base + '/admin/');
  await owner.getByText('Approximate VARTA views', { exact: true }).waitFor();
  const period = owner.getByLabel('Period', { exact: true });
  await period.focus();
  await owner.keyboard.press('End');
  assert.equal(await period.inputValue(), '90');
  await owner.getByText('Approximate watch time', { exact: true }).waitFor();
  const exportButton = owner.getByRole('button', { name: 'Download CSV' });
  await exportButton.focus();
  const [download] = await Promise.all([owner.waitForEvent('download'), owner.keyboard.press('Enter')]);
  assert.equal(download.suggestedFilename(), 'varta-analytics-90-days.csv');
  assert.deepEqual(requested, ['7', '90']);
  assert.equal(await owner.evaluate(() => document.documentElement.scrollWidth), 320);
  await owner.close();

  const editor = await adminPage('editor', () => { throw new Error('The Editor requested private analytics'); });
  await editor.goto(base + '/admin/');
  await editor.getByText('YouTube views (feed)').waitFor();
  assert.equal(await editor.getByRole('heading', { name: 'VARTA playback analytics' }).count(), 0);
  await editor.close();

  const beforeMigration = await adminPage('owner', route => route.fulfill({
    status: 503, json: { error: 'Apply migration 0003 to enable VARTA analytics.' },
  }));
  await beforeMigration.goto(base + '/admin/');
  await beforeMigration.getByText(/Apply migration 0003/).waitFor();
  assert.equal(await beforeMigration.getByRole('button', { name: 'Download CSV' }).isDisabled(), true);
  await beforeMigration.close();

  for (const optOut of [false, true]) {
    const page = await browser.newPage();
    await page.context().addCookies([{ name: 'test-cookie', value: 'fixture', url: base }]);
    await page.clock.install();
    await page.addInitScript(gpc => {
      Object.defineProperty(navigator, 'globalPrivacyControl', { value: gpc });
      window.YT = { Player: class {
        constructor(frame, { events }) { window.testPlayback = events; }
        getCurrentTime() { return window.playhead ?? 0; }
        getDuration() { return 120; }
        getPlaybackRate() { return 1; }
        destroy() {}
      } };
    }, optOut);
    await page.route('**/api/uploads', route => route.fulfill({ json: feed }));
    await page.route('**/api/me/session', route => route.fulfill({ json: { available: false, signedIn: false } }));
    await page.route('https://www.youtube.com/**', route => route.fulfill({ body: '' }));
    await page.route('https://www.youtube-nocookie.com/**', route => route.fulfill({ body: '' }));
    const events = [];
    await page.route('**/api/analytics/playback', async route => {
      const headers = await route.request().allHeaders();
      assert.equal(headers.cookie, undefined);
      events.push(route.request().postDataJSON());
      await route.fulfill({ status: 204 });
    });
    await page.goto(base + '/title/?id=' + video.id);
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    await page.waitForFunction(() => Boolean(window.testPlayback));
    await page.evaluate(() => window.testPlayback.onStateChange({ data: 1 }));
    await page.evaluate(() => { window.playhead = 5; });
    await page.clock.fastForward(5100);
    const sent = optOut ? null : page.waitForResponse('**/api/analytics/playback');
    await page.evaluate(() => window.testPlayback.onStateChange({ data: 2 }));
    if (sent) await sent;
    assert.deepEqual(events, optOut ? [] : [{ id: video.id, views: 1, seconds: 5 }]);
    await page.close();
  }
  console.log('Analytics browser checks passed: Owner periods and CSV, Editor isolation, setup fallback, cookie omission, and GPC.');
} finally {
  await browser.close();
}
