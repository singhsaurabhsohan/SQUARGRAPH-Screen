const sampleMs = 5000;
const flushMs = 30_000;

function optedOut(browser) {
  const nav = browser.navigator;
  return nav?.globalPrivacyControl === true ||
    [nav?.doNotTrack, nav?.msDoNotTrack, browser.doNotTrack].some(value => value === '1' || value === 'yes');
}

export function playbackAnalytics(id, readPlayer, browser = window) {
  if (!browser.performance || !browser.fetch || optedOut(browser)) return null;
  let baseline;
  let timer;
  let totalSeconds = 0;
  let secondsPending = 0;
  let countedView = false;
  let viewPending = false;
  let lastFlush = browser.performance.now();

  function snapshot() {
    try {
      const { time, rate } = readPlayer();
      if (Number.isFinite(time) && time >= 0) {
        return { time, rate: Number.isFinite(rate) && rate > 0 ? rate : 1, at: browser.performance.now() };
      }
    } catch {}
    return null;
  }

  function sample() {
    if (optedOut(browser)) {
      baseline = null;
      secondsPending = 0;
      viewPending = false;
      return;
    }
    const previous = baseline;
    baseline = snapshot();
    if (!previous || !baseline) return;
    const elapsed = (baseline.at - previous.at) / 1000;
    const advance = baseline.time - previous.time;
    // A discontinuous playhead move is a seek. Ignore long gaps where the
    // browser may have suspended timers and playing state cannot be verified.
    if (elapsed <= 0 || elapsed > 15 || advance <= 0 ||
        advance > elapsed * Math.max(previous.rate, baseline.rate) + 1) return;
    const watched = Math.min(elapsed, advance / Math.max(previous.rate, baseline.rate));
    totalSeconds += watched;
    secondsPending += watched;
    if (!countedView && totalSeconds >= 5) {
      countedView = true;
      viewPending = true;
    }
  }

  function flush() {
    const seconds = Math.min(60, Math.floor(secondsPending));
    if ((!viewPending && !seconds) || optedOut(browser)) return;
    const payload = { id, views: viewPending ? 1 : 0, seconds };
    secondsPending = Math.max(0, secondsPending - Math.floor(secondsPending));
    viewPending = false;
    lastFlush = browser.performance.now();
    browser.fetch('/api/analytics/playback', {
      method: 'POST',
      credentials: 'omit',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => {});
  }

  return {
    start() {
      if (timer !== undefined || browser.document.hidden || optedOut(browser)) return;
      baseline = snapshot();
      timer = browser.setInterval(() => {
        if (browser.document.hidden) return;
        sample();
        if (browser.performance.now() - lastFlush >= flushMs) flush();
      }, sampleMs);
    },
    stop() {
      if (timer !== undefined) {
        browser.clearInterval(timer);
        timer = undefined;
        sample();
        baseline = null;
      }
      flush();
    },
  };
}
