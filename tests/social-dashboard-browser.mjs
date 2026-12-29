import assert from 'node:assert/strict';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
const base = process.env.VARTA_TEST_URL || 'http://127.0.0.1:8787';
const output = process.env.VARTA_SCREENSHOT_DIR;
const temp = await mkdtemp(join(tmpdir(), 'varta-social-browser-'));
const sampleFile = process.env.VARTA_PREVIEW_VIDEO;
const axe = process.env.VARTA_AXE_SCRIPT ? await readFile(process.env.VARTA_AXE_SCRIPT, 'utf8') : '';
const csp = (await readFile(new URL('../_headers', import.meta.url), 'utf8'))
  .match(/^  Content-Security-Policy: (.+)$/m)?.[1];
const current = Math.floor(Date.now() / 1000);
const twoGB = 2_000_000_000;
const largeFile = join(temp, 'varta-large-test.mp4');
const file = await open(largeFile, 'w');
await file.write(Buffer.from([0, 0, 0, 12, 102, 116, 121, 112, 109, 112, 52, 50]));
await file.truncate(twoGB);
await file.close();

const exampleJobs = [
  { id: 'fixture-in-progress', title: 'Signals from the Deep', createdAt: current - 600, bytes: 12, targets: [
    { platform: 'youtube', status: 'submitted', link: 'https://www.youtube.com/watch?v=9ZrfXHgT55M' },
    { platform: 'instagram', status: 'processing' },
  ] },
  { id: 'fixture-accepted', title: 'A Decision Below the Surface', createdAt: current - 1800, bytes: 12, targets: [
    { platform: 'youtube', status: 'submitted', note: 'YouTube visibility: private.' },
    { platform: 'facebook', status: 'submitted' },
  ] },
  { id: 'fixture-review', title: 'The Last Contact', createdAt: current - 3000, bytes: 12, targets: [
    { platform: 'facebook', status: 'review', note: 'Check Facebook before sending again.' },
  ] },
];

async function setup(width, { role = 'owner', ready = true, fixtures = [], large = false } = {}) {
  const page = await browser.newPage({ viewport: { width, height: 1050 }, reducedMotion: 'reduce' });
  const jobs = [...fixtures];
  const requests = [];
  const errors = [];
  let largeAttempts = 0;
  page.on('pageerror', error => errors.push(error.message));
  if (csp) await page.route('**/admin/', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': csp } });
  });
  await page.route('**/api/**', async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path.endsWith('/session')) return route.fulfill({ json: { ready: true, signedIn: true, role, adminToolsReady: true, publishingReady: role === 'owner' } });
    if (path.endsWith('/drafts')) return route.fulfill({ json: {
      revision: 'fixture-revision', base: 'fixture-base', staged: [], config: { mode: 'auto' }, catalogue: { series: [] },
    } });
    if (path.endsWith('/config')) return route.fulfill({ json: { config: { mode: 'auto' } } });
    if (path.endsWith('/uploads')) return route.fulfill({ json: { channels: [] } });
    if (path.endsWith('/social-publications') && method === 'GET') {
      return route.fulfill({ json: { ready, connections: { youtube: true, instagram: true, facebook: true }, jobs } });
    }
    if (path.endsWith('/social-publications') && method === 'POST') {
      const data = request.postDataJSON();
      requests.push({ method, data });
      assert.equal(data.bytes, large ? twoGB : (sampleFile ? (await readFile(sampleFile)).byteLength : 12));
      if (large) assert.match(data.fingerprint, /^[a-f0-9]{64}$/);
      jobs.unshift({ ...data, createdAt: current, targets: data.targets.map(platform => ({ platform, status: 'waiting' })) });
      return route.fulfill({ json: { id: data.id }, status: 201 });
    }
    if (path.includes('/social-publications/') && method === 'PUT' && !large) {
      assert.equal(request.headers()['content-type'], 'video/mp4');
      requests.push({ method, bytes: request.postDataBuffer().byteLength });
      assert.equal(requests.at(-1).bytes, jobs[0].bytes);
      jobs[0].targets[0].status = 'submitted';
      jobs[0].targets[1].status = 'processing';
      return route.fulfill({ json: { targets: jobs[0].targets } });
    }
    if (large && path.endsWith('/youtube')) {
      assert.ok(jobs[0].id && path.includes(jobs[0].id));
      if (method === 'POST') {
        assert.equal(request.postDataJSON().fingerprint, jobs[0].fingerprint);
        return route.fulfill({ json: { status: 'transferring', start: twoGB - 128, end: twoGB } });
      }
      largeAttempts++;
      assert.equal(request.headers()['x-varta-offset'], String(twoGB - 128));
      assert.equal(request.postDataBuffer().byteLength, 128);
      jobs[0].targets[0].status = largeAttempts === 1 ? 'transferring' : 'submitted';
      return largeAttempts === 1 ? route.fulfill({ json: { error: 'Simulated interruption' }, status: 502 }) :
        route.fulfill({ json: { status: 'submitted' } });
    }
    return route.fulfill({ status: 503, json: {} });
  });
  await page.goto(base + '/admin/');
  await page.locator('#stats .ad-stat').first().waitFor();
  return { page, requests, errors };
}

async function socialTab(page) {
  await page.getByRole('tab', { name: 'Social publishing' }).click();
  await page.getByRole('heading', { name: 'Publishing overview' }).waitFor();
}

async function audit(page, width) {
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
  if (!axe) return;
  await page.addScriptTag({ content: axe });
  const issues = await page.evaluate(async () => (await window.axe.run(document.querySelector('#tab-social'), {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
  })).violations.map(item => [item.id, item.nodes.map(node => node.target)]));
  assert.deepEqual(issues, [], String(width));
}

try {
  for (const width of [320, 768, 1440]) {
    const { page, requests, errors } = await setup(width, { fixtures: exampleJobs });
    const tab = page.getByRole('tab', { name: 'Social publishing' });
    await tab.focus();
    await page.keyboard.press('Enter');
    await page.locator('#socialRecentRows').getByText('Signals from the Deep').waitFor();
    for (const name of ['Accepted', 'Attention', 'Progress']) {
      assert.equal(await page.locator('#socialCount' + name).textContent(), '1');
    }
    await audit(page, width);
    if (output) await page.screenshot({ path: join(output, 'social-' + width + '.png'), fullPage: true });

    await page.getByRole('button', { name: 'Needs attention' }).click();
    assert.equal(await page.locator('#socialStatusFilter').inputValue(), 'attention');
    await page.locator('#socialHistoryRows').getByText('The Last Contact').waitFor();
    assert.equal(await page.locator('#socialHistoryRows article').count(), 1);
    await page.getByLabel('Status', { exact: true }).selectOption('accepted');
    await page.getByLabel('Platform', { exact: true }).selectOption('youtube');
    await page.getByLabel('Search by title').fill('signals');
    assert.equal(await page.locator('#socialHistoryRows article').count(), 1);
    await audit(page, width);

    assert.equal(new URL(page.url()).hash, '#social');
    await page.getByRole('button', { name: 'New post' }).click();
    await page.locator('input[value=youtube]').check();
    await page.locator('input[value=instagram]').check();
    await page.locator('#socialTitle').fill('Private test upload');
    await page.locator('#socialCaption').fill('Premiere from the VARTA publishing workspace.');
    await page.locator('#socialKids').selectOption('no');
    await page.locator('#socialVideo').setInputFiles(sampleFile || {
      name: 'fixture.mp4', mimeType: 'video/mp4',
      buffer: Buffer.from([0, 0, 0, 12, 102, 116, 121, 112, 109, 112, 52, 50]),
    });
    if (sampleFile) {
      await page.waitForFunction(() => document.querySelector('#socialVideoPreview').videoWidth > 0);
      await page.locator('#socialVideoPreview').evaluate(async preview => {
        preview.muted = true;
        await preview.play();
        preview.pause();
      });
    }
    await audit(page, width);
    if (output && width === 1440) await page.screenshot({ path: join(output, 'social-compose.png'), fullPage: true });
    const review = page.getByRole('button', { name: 'Review post' });
    await review.click();
    const dialog = page.getByRole('dialog', { name: 'Review before sending' });
    await dialog.getByText('YouTube · private').waitFor();
    await dialog.getByText('Instagram Reels · public').waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await review.evaluate(button => button === document.activeElement), true);
    assert.deepEqual(requests, []);
    if (width === 768) {
      await review.click();
      await dialog.getByRole('button', { name: 'Send to platforms' }).click();
      await page.getByRole('button', { name: 'View results' }).click();
      await page.locator('#socialHistoryRows').getByText('Private test upload').waitFor();
      assert.deepEqual(requests.map(request => request.method), ['POST', 'PUT']);
    }
    assert.deepEqual(errors, []);
    await page.close();
  }

  const { page } = await setup(768, { large: true });
  await socialTab(page);
  await page.getByRole('button', { name: 'New post' }).click();
  await page.locator('input[value=instagram]').check();
  await page.locator('#socialVideo').setInputFiles(largeFile);
  assert.equal(await page.locator('input[value=instagram]').isDisabled(), true);
  await page.getByText('Facebook Page video', { exact: true }).waitFor();
  await page.locator('input[value=youtube]').check();
  await page.locator('#socialTitle').fill('Resumable video fixture');
  await page.locator('#socialKids').selectOption('no');
  await page.getByRole('button', { name: 'Review post' }).click();
  await page.getByRole('button', { name: 'Send to platforms' }).click();
  await page.getByText(/Simulated interruption/).waitFor();
  await page.reload();
  await socialTab(page);
  await page.getByRole('button', { name: 'View activity' }).click();
  await page.getByRole('button', { name: 'Resume upload', exact: true }).click();
  await page.locator('#socialVideo').setInputFiles(largeFile);
  await page.getByText(/Original video selected/).waitFor();
  await page.getByRole('button', { name: 'Retry or resume uploads' }).click();
  await page.getByRole('button', { name: 'Resume uploads', exact: true }).click();
  await page.getByRole('button', { name: 'View results' }).click();
  await page.locator('#socialHistoryRows').getByText('Accepted by platform', { exact: true }).waitFor();

  const editor = await setup(320, { role: 'editor' });
  assert.equal(await editor.page.getByRole('tab', { name: 'Social publishing' }).count(), 0);
  const legacy = await setup(768, { ready: false });
  await socialTab(legacy.page);
  await legacy.page.getByText(/Apply migration 0006/).waitFor();
  await legacy.page.getByRole('button', { name: 'New post' }).click();
  assert.equal(await legacy.page.getByRole('button', { name: 'Review post' }).isDisabled(), true);
  console.log('Social dashboard passed responsive, keyboard, filter, review, upload, resume, setup and Owner-only checks.');
} finally {
  await browser.close();
  await rm(temp, { recursive: true, force: true });
}
