import test from 'node:test';
import assert from 'node:assert/strict';
import { playbackAnalytics } from '../assets/js/screen-analytics.js';

function fixture(navigator = {}) {
  let clock = 0;
  let time = 0;
  let callback;
  const batches = [];
  const browser = {
    navigator, document: { hidden: false },
    performance: { now: () => clock },
    setInterval(fn) { callback = fn; return 1; },
    clearInterval() { callback = undefined; },
    async fetch(path, options) {
      assert.equal(path, '/api/analytics/playback');
      assert.equal(options.keepalive, true);
      assert.equal(options.credentials, 'omit');
      batches.push(JSON.parse(options.body));
    },
  };
  const id = 'abcdefghijk';
  return { batches, browser, id, tracker: playbackAnalytics(id, () => ({ time, rate: 1 }), browser),
    tick(seconds, advance = seconds) { clock += seconds * 1000; time += advance; callback?.(); },
  };
}

test('approximate playback sends one view and uses the 30-second interval or final flush', () => {
  const f = fixture();
  f.tracker.start();
  for (let i = 0; i < 5; i++) f.tick(5);
  assert.deepEqual(f.batches, []);
  f.tick(5);
  assert.deepEqual(f.batches, [{ id: f.id, views: 1, seconds: 30 }]);
  f.tick(5);
  f.tracker.stop();
  f.tracker.stop();
  f.tracker.start();
  f.tick(3);
  f.tracker.stop();
  assert.deepEqual(f.batches.slice(1), [{ id: f.id, views: 0, seconds: 5 }, { id: f.id, views: 0, seconds: 3 }]);
});

test('seeks, stalls, hidden time, and a short initial play do not count as views', () => {
  const f = fixture();
  f.tracker.start();
  f.tick(5, 90);
  f.tick(5, 0);
  f.tick(2);
  f.browser.document.hidden = true;
  f.tracker.stop();
  f.tracker.start();
  f.tick(12);
  assert.deepEqual(f.batches, [{ id: f.id, views: 0, seconds: 2 }]);
  f.browser.document.hidden = false;
  f.tracker.start();
  f.tick(3);
  f.tracker.stop();
  assert.deepEqual(f.batches.at(-1), { id: f.id, views: 1, seconds: 3 });
});

test('Global Privacy Control and Do Not Track disable playback analytics', () => {
  for (const flags of [{ globalPrivacyControl: true }, { doNotTrack: '1' }, { msDoNotTrack: 'yes' }]) {
    const f = fixture(flags);
    assert.equal(f.tracker, null);
    assert.deepEqual(f.batches, []);
  }
  const f = fixture();
  f.tracker.start();
  f.tick(5);
  f.browser.navigator.globalPrivacyControl = true;
  f.tracker.stop();
  assert.deepEqual(f.batches, []);
});
