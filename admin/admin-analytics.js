const number = new Intl.NumberFormat('en-IN');
const date = new Intl.DateTimeFormat('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
const maxAge = 60_000;

function watchTime(seconds) {
  if (seconds < 60) return `${number.format(seconds)} s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${number.format(minutes)} min` :
    `${number.format(Math.floor(minutes / 60))} h ${minutes % 60} min`;
}

export function setupAdminAnalytics(api, el, say) {
  const $ = id => document.getElementById(id);
  const panel = $('analyticsPanel');
  const period = $('analyticsPeriod');
  const status = $('analyticsStatus');
  const stats = $('analyticsStats');
  const top = $('analyticsTitles');
  const download = $('analyticsDownload');
  const downloadStatus = $('analyticsDownloadStatus');
  const retry = $('analyticsRetry');
  const cache = new Map();
  let generation = 0;
  let downloading = false;
  let reportReady = false;

  function render(report) {
    reportReady = true;
    const summary = report.summary;
    const card = (value, label) => el('div', { class: 'ad-stat' }, el('b', {}, value), el('span', {}, label));
    const range = `${date.format(new Date(report.period.from))} – ${date.format(new Date(report.period.through))} IST`;
    say(status, report.top.length ? range : `${range}. No VARTA playback recorded in this period.`);
    stats.replaceChildren(
      card(number.format(summary.views), 'Approximate VARTA views'),
      card(watchTime(summary.watchSeconds), 'Approximate watch time'),
      card(number.format(summary.registered), 'New registered accounts'),
    );
    top.hidden = !report.top.length;
    top.replaceChildren(...report.top.map(item => el('li', {}, el('b', {}, item.title),
      el('span', {}, `${number.format(item.views)} approximate views · ${watchTime(item.watchSeconds)} approximate watch time`))));
  }

  async function load(refresh = false) {
    const token = ++generation;
    const days = period.value;
    panel.hidden = false;
    reportReady = false;
    download.disabled = true;
    downloadStatus.hidden = true;
    retry.hidden = true;
    const previous = cache.get(days);
    if (!refresh && previous && Date.now() - previous.at < maxAge) {
      render(previous.data);
      download.disabled = downloading;
      return;
    }
    say(status, 'Loading analytics…');
    stats.replaceChildren();
    top.hidden = true;
    try {
      const data = await api(`analytics?days=${days}`);
      if (token !== generation) return;
      cache.set(days, { data, at: Date.now() });
      render(data);
      download.disabled = downloading;
    } catch (error) {
      if (token !== generation) return;
      say(status, error.message || 'Analytics is temporarily unavailable. Try again shortly.', 'error');
      retry.hidden = false;
    }
  }

  period.addEventListener('change', () => load());
  retry.addEventListener('click', () => {
    period.focus();
    load(true);
  });
  download.addEventListener('click', async () => {
    const token = generation;
    const days = period.value;
    downloading = true;
    download.disabled = true;
    downloadStatus.hidden = false;
    say(downloadStatus, 'Preparing CSV…');
    try {
      const response = await fetch(`/api/admin/analytics.csv?days=${days}`, { credentials: 'same-origin' });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || 'The CSV could not be downloaded. Try again shortly.');
      }
      const blob = await response.blob();
      if (token !== generation) return;
      const url = URL.createObjectURL(blob);
      const link = el('a', { href: url, download: `varta-analytics-${days}-days.csv` });
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      say(downloadStatus, 'CSV downloaded.');
    } catch (error) {
      if (token === generation) say(downloadStatus, error.message, 'error');
    } finally {
      downloading = false;
      if (!panel.hidden && reportReady) download.disabled = false;
    }
  });

  return {
    load,
    clear() {
      generation++;
      cache.clear();
      reportReady = false;
      panel.hidden = true;
      period.value = '7';
      stats.replaceChildren();
      top.replaceChildren();
    },
  };
}
