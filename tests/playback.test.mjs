import test from 'node:test';
import assert from 'node:assert/strict';

test('playback writes on a 30-second interval, pause, hide, pagehide and close', async t => {
  const doc = new EventTarget();
  const win = new EventTarget();
  const writes = [];
  function mockGlobal(name, value) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    t.after(() => { delete globalThis[name]; });
  }
  mockGlobal('document', doc);
  mockGlobal('window', win);
  mockGlobal('localStorage', { getItem: () => null, setItem: (_, json) => writes.push(JSON.parse(json).history[0]?.position) });
  let clock = 100_000;
  let position = 0;
  let playerEvents;
  let tick;
  win.YT = { Player: class {
    constructor(_frame, { events }) { playerEvents = events; }
    getCurrentTime() { return position; }
    getDuration() { return 300; }
  } };
  t.mock.method(Date, 'now', () => clock);
  t.mock.method(globalThis, 'setInterval', (callback, delay) => {
    assert.equal(delay, 30_000);
    tick = callback;
    return 1;
  });
  t.mock.method(globalThis, 'clearInterval', () => {});
  const { trackPlayback } = await import('../assets/js/screen-library.js');
  const stop = trackPlayback({ isConnected: true }, { id: 'abcdefghijk', title: 'Film' });
  await Promise.resolve();
  playerEvents.onStateChange({ data: 1 });
  position = 10;
  assert.deepEqual(writes, []);
  clock += 30_000;
  position = 30;
  tick();
  position = 32;
  tick();
  assert.deepEqual(writes, [30]);
  playerEvents.onStateChange({ data: 2 });
  position = 39;
  doc.hidden = true;
  doc.dispatchEvent(new Event('visibilitychange'));
  position = 41;
  win.dispatchEvent(new Event('pagehide'));
  position = 42;
  stop();
  assert.deepEqual(writes, [30, 32, 39, 41, 42]);
  win.dispatchEvent(new Event('pagehide'));
  assert.deepEqual(writes, [30, 32, 39, 41, 42]);
});
