import { library, trackPlayback } from './screen-library.js?v=1';

const $ = selector => document.querySelector(selector);
const videoId = /^[\w-]{11}$/;
const vartaId = 'UCwUs6lYQBYzfP1yheQXip4A';
const params = new URLSearchParams(location.search);
const numbers = new Intl.NumberFormat(document.documentElement.lang);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
async function json(url, timeout = 15000) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  if (!response.ok) throw new Error(url);
  return response.json();
}

let series;
let episodes = [];
let season = 1;
let current = null;
let stop;
const feed = new Map();

const label = ep => `S${ep.season} E${ep.number}`;
const watchedAt = ep => library.position({ id: ep.video, title: ep.title });

function renderEpisodes() {
  const list = $('[data-series-episodes]');
  const rows = episodes.filter(ep => ep.season === season);
  list.replaceChildren(...rows.map(ep => {
    const item = el('li', 'series-episode');
    if (current?.video === ep.video) item.dataset.current = 'true';
    const button = el('button', 'series-episode-button');
    button.type = 'button';
    button.setAttribute('aria-label', `Play ${label(ep)}: ${ep.title}`);
    const image = el('img');
    image.src = `https://i.ytimg.com/vi/${ep.video}/hqdefault.jpg`;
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
  box.replaceChildren(...seasons.map(n => {
    const button = el('button', 'series-season', `Season ${n}`);
    button.type = 'button';
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(n === season));
    button.addEventListener('click', () => { season = n; renderSeasons(); renderEpisodes(); });
    return button;
  }));
}

function nextOf(ep) {
  const index = episodes.indexOf(ep);
  return episodes[index + 1] ?? null;
}

function play(ep, scroll) {
  stop?.();
  current = ep;
  season = ep.season;
  const stage = $('[data-series-stage]');
  const start = watchedAt(ep);
  const url = new URL(`https://www.youtube.com/embed/${ep.video}`);
  url.searchParams.set('enablejsapi', '1');
  url.searchParams.set('autoplay', '1');
  url.searchParams.set('origin', location.origin);
  if (start > 0) url.searchParams.set('start', String(start));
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
  stage.replaceChildren(frame, bar);
  stage.hidden = false;
  stop = trackPlayback(frame, { id: ep.video, title: ep.title, channel: 'VARTA' }, () => { if (next) play(next, false); });
  history.replaceState(null, '', `?s=${encodeURIComponent(series.id)}&e=${ep.video}`);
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
  cover.src = series.cover || (first ? `https://i.ytimg.com/vi/${first.video}/maxresdefault.jpg` : '/assets/images/screen-hero.webp');
  cover.addEventListener('error', () => { cover.src = first ? `https://i.ytimg.com/vi/${first.video}/hqdefault.jpg` : '/assets/images/screen-hero.webp'; }, { once: true });
  $('[data-series-title]').textContent = series.title;
  $('[data-series-description]').textContent = series.description;
  $('[data-series-meta]').textContent = [series.genre, series.year || '', `${episodes.length} episode${episodes.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
  const resume = episodes.find(ep => watchedAt(ep) > 0);
  const target = episodes.find(ep => ep.video === params.get('e')) ?? resume ?? first;
  $('[data-series-play-label]').textContent = resume && target === resume ? `Resume ${label(resume)}` : 'Play';
  $('[data-series-play]').addEventListener('click', () => target && play(target, true));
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
  if (params.get('e') && target) play(target, false);
}

async function start() {
  try {
    const [catalogue, uploads] = await Promise.all([json('/assets/data/catalogue.json'), json('/api/uploads', 18000).catch(() => null)]);
    for (const video of uploads?.channels?.find(c => c.id === vartaId)?.videos ?? []) feed.set(video.id, video);
    const found = (catalogue.series ?? []).find(item => item.id === params.get('s') && item.published !== false);
    if (!found) throw new Error('missing');
    episodes = (found.episodes ?? []).filter(ep => videoId.test(ep.video))
      .map(ep => ({ ...ep, title: ep.title || feed.get(ep.video)?.title || 'Episode' }))
      .sort((a, b) => a.season - b.season || a.number - b.number);
    show(found);
  } catch {
    $('[data-series-empty]').hidden = false;
  }
}
start();
