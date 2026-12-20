import { library, trackPlayback } from './screen-library.js?v=4';
import { catalogueResource, draftPreview, previewCover, previewUrl, hiddenVideoIds, publishedSeries, titleEntries, vartaFeed } from './screen-catalogue.js?v=3';
import { viewerReady } from './screen.js?v=23';
import { viewerState, visibleToProfile } from './screen-viewer-state.js';
import { queueEpisode, shareAction, startAt } from './screen-playback.js';

const $ = selector => document.querySelector(selector);
const params = new URLSearchParams(location.search);
const numbers = new Intl.NumberFormat(document.documentElement.lang);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
let series;
let episodes = [];
let season = 1;
let current = null;
let stop;
let cancelNext;
const feed = new Map();
let artwork = {};
const fallbackArtwork = '/assets/images/screen-hero.webp';

const label = ep => `S${ep.season} E${ep.number}`;
const watchedAt = ep => library.position({ id: ep.video, title: ep.title });
const localCover = value => previewCover(value) || (typeof value === 'string' && /^\/assets\/covers\/[\w.-]+\.webp$/.test(value) ? value : '');
const episodeCover = episode => localCover(artwork[episode.video]?.cover) || `https://i.ytimg.com/vi/${episode.video}/hqdefault.jpg`;

function setImage(image, source) {
  image.src = source;
  image.addEventListener('error', () => { image.src = fallbackArtwork; }, { once: true });
}

function renderEpisodes() {
  const list = $('[data-series-episodes]');
  const rows = episodes.filter(ep => ep.season === season);
  list.replaceChildren(...rows.map(ep => {
    const item = el('li', 'series-episode');
    if (current?.video === ep.video) item.dataset.current = 'true';
    const button = el('button', 'series-episode-button');
    button.type = 'button';
    const image = el('img');
    setImage(image, episodeCover(ep));
    image.alt = '';
    image.width = 320;
    image.height = 180;
    image.loading = 'lazy';
    const copy = el('span', 'series-episode-copy');
    copy.append(el('strong', '', `${ep.number}. ${ep.title}`));
    const info = feed.get(ep.video);
    const bits = [];
    if (info?.published) { const d = new Date(info.published); if (!Number.isNaN(d.valueOf())) bits.push(d.toLocaleDateString()); }
    if (Number.isFinite(info?.views)) bits.push(`${numbers.format(info.views)} views`);
    if (watchedAt(ep) > 0) bits.push('In progress');
    else if (library.watched({ id: ep.video })) bits.push('Watched');
    if (bits.length) copy.append(el('small', '', bits.join(' · ')));
    button.append(image, copy);
    button.addEventListener('click', () => play(ep, true));
    item.append(button);
    return item;
  }));
}

function renderSeasons() {
  const box = $('[data-series-seasons]');
  const seasons = [...new Set(episodes.map(ep => ep.season))].sort((a, b) => a - b);
  box.hidden = seasons.length < 2;
  if (box.childElementCount) {
    for (const button of box.querySelectorAll('button')) button.setAttribute('aria-pressed', String(Number(button.dataset.season) === season));
    return;
  }
  box.replaceChildren(...seasons.map(n => {
    const button = el('button', 'series-season', `Season ${n}`);
    button.type = 'button';
    button.dataset.season = n;
    button.setAttribute('aria-pressed', String(n === season));
    button.addEventListener('click', () => { season = n; renderSeasons(); renderEpisodes(); });
    return button;
  }));
}

function nextOf(ep) {
  const index = episodes.indexOf(ep);
  return episodes[index + 1] ?? null;
}

function play(ep, scroll, time = null) {
  if (!visibleToProfile(ep)) return;
  cancelNext?.();
  stop?.();
  current = ep;
  season = ep.season;
  const stage = $('[data-series-stage]');
  const start = time ?? watchedAt(ep);
  const url = new URL(`https://www.youtube.com/embed/${ep.video}`);
  url.searchParams.set('enablejsapi', '1');
  url.searchParams.set('autoplay', '1');
  url.searchParams.set('origin', location.origin);
  if (time !== null || start > 0) url.searchParams.set('start', String(start));
  const frame = el('iframe', 'screen-player-frame');
  frame.src = url.href;
  frame.title = `YouTube player for ${ep.title}`;
  frame.referrerPolicy = 'strict-origin-when-cross-origin';
  frame.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  frame.allowFullscreen = true;
  const heading = el('h2', '', `${label(ep)} · ${ep.title}`);
  const next = nextOf(ep);
  const bar = el('div', 'series-stage-bar');
  bar.append(heading);
  if (next) {
    const button = el('button', 'screen-button screen-button--outline', `Next: ${next.title}`);
    button.type = 'button';
    button.addEventListener('click', () => play(next, false));
    bar.append(button);
  }
  const link = new URL(previewUrl('/series/', new URLSearchParams({ s: series.id, e: ep.video })), location.origin);
  if (!draftPreview) bar.append(shareAction(link, 'Share from current time', () => stop?.playhead(), ep.duration));
  stage.replaceChildren(frame, bar);
  stage.hidden = false;
  if (!draftPreview) stop = trackPlayback(frame, { id: ep.video, title: ep.title, channel: 'VARTA' }, () => {
    renderEpisodes();
    if (next && viewerState.autoplay && !document.hidden) cancelNext = queueEpisode(stage, next, () => play(next, false));
  });
  if (time !== null) link.searchParams.set('t', String(time));
  history.replaceState(null, '', link.href);
  renderSeasons();
  renderEpisodes();
  if (scroll) stage.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
}

function show(data) {
  series = data;
  document.title = `${series.title} | VARTA by SQUARGRAPH™`;
  const hero = $('[data-series-hero]');
  const first = episodes[0];
  const cover = $('[data-series-cover]');
  setImage(cover, localCover(series.cover) || (first ? episodeCover(first) : fallbackArtwork));
  $('[data-series-title]').textContent = series.title;
  $('[data-series-description]').textContent = series.description;
  $('[data-series-meta]').textContent = [series.genre, series.year || '', `${episodes.length} episode${episodes.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
  const resume = episodes.find(ep => watchedAt(ep) > 0);
  const requested = episodes.find(ep => ep.video === params.get('e'));
  const target = requested ?? resume ?? first;
  const time = startAt(params.get('t'), target?.duration);
  $('[data-series-play-label]').textContent = time === null && resume && target === resume ? `Resume ${label(resume)}` : 'Play';
  $('[data-series-play]').addEventListener('click', () => target && play(target, true, time));
  if (draftPreview) $('[data-series-share]').hidden = true;
  $('[data-series-share]').addEventListener('click', async () => {
    const status = $('[data-series-status]');
    const link = new URL(location.href);
    link.search = `?s=${encodeURIComponent(series.id)}`;
    try { await navigator.clipboard.writeText(link.href); status.textContent = 'Link copied'; } catch { status.textContent = 'Could not copy'; }
  });
  hero.hidden = false;
  $('[data-series-body]').hidden = false;
  season = target?.season ?? 1;
  renderSeasons();
  renderEpisodes();
  if (requested) play(requested, false, time);
}

async function start() {
  const loading = $('[data-series-loading]');
  try {
    const [catalogue, config, source] = await Promise.all([
      catalogueResource('/assets/data/catalogue.json'),
      catalogueResource('/assets/data/covers.json'),
      vartaFeed().catch(() => null),
    ]);
    await viewerReady;
    const { entries } = titleEntries(source, config, catalogue);
    artwork = config.overrides ?? {};
    for (const video of source?.videos ?? []) feed.set(video.id, video);
    const found = publishedSeries(catalogue, hiddenVideoIds(config, catalogue), source?.videos).find(item => item.id === params.get('s'));
    if (!found) {
      $('[data-series-empty]').hidden = false;
      return;
    }
    const listed = found.episodes.map(episode => {
      const entry = entries.get(episode.video);
      return { ...episode, title: episode.title || entry?.title || `Episode ${episode.number}`, rating: entry?.rating, duration: entry?.duration };
    });
    episodes = listed.filter(visibleToProfile);
    const requested = params.get('e');
    if (!visibleToProfile(entries.get(`series:${found.id}`)) || !episodes.length ||
        (viewerState.ageLimit && requested && listed.some(episode => episode.video === requested) && !episodes.some(episode => episode.video === requested))) {
      $('[data-series-locked]').hidden = false;
      return;
    }
    show(found);
  } catch {
    $('[data-series-unavailable]').hidden = false;
  } finally {
    loading.hidden = true;
  }
}
$('[data-series-retry]').addEventListener('click', () => {
  $('[data-series-unavailable]').hidden = true;
  $('[data-series-loading]').hidden = false;
  start();
});
start();

window.addEventListener('pagehide', () => cancelNext?.());
