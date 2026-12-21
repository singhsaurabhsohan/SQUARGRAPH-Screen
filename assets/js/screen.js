import { curatedItems, homeLayout } from './screen-home-layout.js';
import { nextHeroBoundary, slideIsActive, verifiedTrailers } from './screen-hero.js';
import { viewerState, visibleToProfile } from './screen-viewer-state.js';
import { shareAction, startAt } from './screen-playback.js';
import { setupSearch } from './screen-search.js?v=3';
import { isNewRelease } from './screen-discovery.js?v=2';
import { enablePreview, stopPreview, verifiedPreview } from './screen-preview.js?v=3';
import { upcomingTeasers } from './screen-schedule.js?v=1';
import { library, trackPlayback } from './screen-library.js?v=4';
import { browseVideos, catalogueResource, draftPreview, previewCover, hiddenVideoIds, playlistId, publishedSeries, titleEntries, titleUrl, vartaFeed, videoId, watchRanks } from './screen-catalogue.js?v=3';
import { screenIcon } from './screen-icons.js';
import { createYouTubeControl, setupYouTubeAccount } from './screen-youtube.js?v=5';
import { setupViewer } from './viewer.js?v=5';

const sections = [...document.querySelectorAll('[data-screen-channel]')];
const profileSections = [...document.querySelectorAll('[data-screen-profile]')];
const showcase = document.querySelector('[data-screen-showcase]');
const numbers = new Intl.NumberFormat(document.documentElement.lang);
const dates = new Intl.DateTimeFormat(document.documentElement.lang, { dateStyle: 'medium' });
const refreshDelay = 5 * 60 * 1000;
const yt = 'https://www.youtube.com';
const retiredChannels = new Set(['stargazing lens', 'verveaevum']);
let requestInProgress = false;
let lastRefresh = 0;
let player;
let lastTrigger;
let stopTracking;
let catalogue = [];
let editorial;
let blocked = new Set();
let publicTitles = new Map();
let scheduleTimer;
let heroActivationTimer;
let sharedTitle = new URLSearchParams(location.search);
let featuredVideoId;
let latestVideoId;

export function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function externalLink(label, url, className = 'screen-source', mark) {
  const link = element('a', className, mark ? undefined : label);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  if (mark) {
    link.classList.add('screen-mark-button');
    link.setAttribute('aria-label', label);
    link.title = label;
    link.append(screenIcon(mark));
  }
  return link;
}

function iconButton(mark, label) {
  const button = element('button', 'screen-button screen-button--outline screen-mark-button');
  button.type = 'button';
  button.setAttribute('aria-label', label);
  button.title = label;
  button.append(screenIcon(mark));
  return button;
}

export function youtubeUrl(item, field) {
  return `${yt}/${field === 'videos' ? 'watch?v=' : 'playlist?list='}${item.id}`;
}

export function saveButton(item, field, label = '') {
  const button = iconButton('bookmark', `My List: ${item.title}`);
  button.classList.add('screen-save-button');
  if (label) button.append(document.createTextNode(label));
  if (draftPreview) { button.hidden = true; return button; }
  button.dataset.saveKey = `${field}:${item.id}`;
  updateSaveButton(button, library.has(item, field));
  button.addEventListener('click', () => updateSaveButton(button, library.toggle(item, field)));
  return button;
}

function updateSaveButton(button, saved) {
  button.title = saved ? 'Remove from My List' : 'Save to My List';
  button.setAttribute('aria-pressed', String(saved));
}

function displayTime(seconds) {
  const total = Math.floor(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function nextVideo(id) {
  const channel = catalogue.find(entry => entry.videos?.some(item => item.id === id));
  if (!channel) return null;
  const items = [...channel.videos].sort(latestFirst);
  const next = items.slice(items.findIndex(item => item.id === id) + 1).find(item => item.embeddable !== false && videoId.test(item.id) && visibleToProfile(publicTitles.get(item.id)));
  return next ? { ...next, channel: 'VARTA' } : null;
}

export function showPlayer(item, type, source, trigger, start = null) {
  if (viewerState.ageLimit && (type === 'playlists' || !visibleToProfile(publicTitles.get(item.id)))) return;
  stopPreview();
  if (!player) {
    player = element('dialog', 'screen-player');
    player.setAttribute('aria-labelledby', 'screen-player-title');
    player.addEventListener('close', () => {
      stopTracking?.();
      stopTracking = undefined;
      player.querySelector('[data-player-youtube]')?.disposeYouTube?.();
      player.replaceChildren();
      updateLibraryShelves();
      renderShowcase(catalogue[0]);
      (lastTrigger?.isConnected ? lastTrigger : document.querySelector('[data-screen-library]'))?.focus();
    });
    document.body.append(player);
  }
  if (!player.open) lastTrigger = trigger;
  stopTracking?.();
  stopTracking = undefined;
  player.querySelector('[data-player-youtube]')?.disposeYouTube?.();
  const header = element('div', 'screen-player-header');
  const title = element('h2', '', item.title);
  title.id = 'screen-player-title';
  const close = element('button', 'screen-icon-button screen-dialog-close', '×');
  close.type = 'button';
  close.autofocus = true;
  close.setAttribute('aria-label', 'Close player');
  close.addEventListener('click', () => player.close());
  header.append(title, close);
  const embed = element('iframe', 'screen-player-frame');
  const heroTrailer = type === 'hero-trailer';
  const trailer = heroTrailer || type === 'trailer';
  const isVideo = type === 'videos' || trailer;
  const embedOrigin = heroTrailer ? 'https://www.youtube-nocookie.com' : yt;
  const embedUrl = new URL(isVideo ? `${embedOrigin}/embed/${item.id}` : `${yt}/embed/videoseries?list=${item.id}`);
  if (heroTrailer) embedUrl.search = new URLSearchParams({ autoplay: '0', mute: '1', playsinline: '1' });
  const resume = isVideo && !trailer ? library.position(item) : 0;
  if (isVideo && !trailer) {
    embedUrl.searchParams.set('enablejsapi', '1');
    embedUrl.searchParams.set('origin', location.origin);
    if (start !== null || resume > 0) embedUrl.searchParams.set('start', String(start ?? resume));
  }
  embed.src = embedUrl.href;
  embed.title = `YouTube player for ${item.title}`;
  embed.referrerPolicy = 'strict-origin-when-cross-origin';
  embed.allow = 'encrypted-media; picture-in-picture; fullscreen';
  embed.allowFullscreen = true;
  const actions = element('div', 'screen-player-actions');
  if (!trailer) actions.append(saveButton(item, type));
  const sourceLink = externalLink('Open on YouTube', source, 'screen-button screen-button--outline', 'youtube');
  if (isVideo && !trailer) {
    const likes = draftPreview ? sourceLink : createYouTubeControl('video', item.id, sourceLink);
    likes.setAttribute('data-player-youtube', '');
    actions.append(likes);
    const next = nextVideo(item.id);
    if (next) {
      const button = iconButton('next', `Up next: ${next.title}`);
      button.addEventListener('click', () => showPlayer(next, 'videos', youtubeUrl(next, 'videos'), lastTrigger));
      actions.append(button);
    }
  } else actions.append(sourceLink);
  if (!trailer && !draftPreview) {
    const url = isVideo ? titleUrl(item.id) : `/?playlist=${item.id}`;
    actions.append(shareAction(url, 'Share'));
    if (isVideo) actions.append(shareAction(url, 'Share from current time', () => stopTracking?.playhead(), publicTitles.get(item.id)?.duration));
  }
  player.replaceChildren(header, embed, actions);
  if (!player.open) player.showModal();
  else close.focus();
  if (isVideo && !trailer && !draftPreview) stopTracking = trackPlayback(embed, item);
}

function renderCard(item, type, headingTag) {
  if (type === 'series') {
    const show = publishedSeries(editorial, blocked, catalogue[0]?.videos).find(entry => entry.id === item.id);
    if (show) {
      const card = seriesCard(show);
      card.append(saveButton(item, type));
      return card;
    }
  }
  const video = type === 'videos';
  const source = youtubeUrl(item, type);
  const article = element('article', 'screen-tile');
  const canEmbed = item.embeddable !== false;
  const resume = item.position > 0;
  const cover = video && !resume ? element('a', 'screen-tile-cover') :
    canEmbed ? element('button', 'screen-tile-cover') : externalLink('', source, 'screen-tile-cover');
  if (video && !resume) cover.href = titleUrl(item.id);
  else if (canEmbed) {
    cover.type = 'button';
    cover.addEventListener('click', () => showPlayer(item, type, source, cover));
  }
  const action = video && !resume ? 'Details for' : canEmbed ? (video ? 'Resume' : 'Open playlist for') : 'Watch on YouTube:';
  cover.setAttribute('aria-label', `${action} ${item.title}`);
  const thumbnail = element('img', 'screen-thumbnail');
  const manualCover = video && localCover(heroConfig?.overrides?.[item.id]?.cover);
  const fallbackCover = manualCover || '/assets/images/screen-hero.webp';
  thumbnail.src = safeHttps(item.thumbnail) || (video ? `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg` : fallbackCover);
  thumbnail.alt = '';
  thumbnail.width = 480;
  thumbnail.height = 270;
  thumbnail.loading = 'lazy';
  thumbnail.decoding = 'async';
  thumbnail.addEventListener('error', () => {
    if (thumbnail.getAttribute('src') === fallbackCover) thumbnail.hidden = true;
    else thumbnail.src = fallbackCover;
  });
  const icon = element('span', 'screen-play-symbol');
  icon.setAttribute('aria-hidden', 'true');
  cover.append(thumbnail, icon);
  if (item.rank) {
    const rank = element('span', 'screen-tile-rank', String(item.rank));
    rank.setAttribute('aria-hidden', 'true');
    cover.append(rank);
    cover.setAttribute('aria-label', `Rank ${item.rank}. ${action} ${item.title}`);
  }
  const body = element('div', 'screen-tile-body');
  body.append(element(headingTag, '', item.title));
  const details = element('p', 'screen-tile-details');
  if (video && isNewRelease(item.published)) details.append(element('span', 'screen-badge', 'New'));
  if (item.published) {
    const date = new Date(item.published);
    if (!Number.isNaN(date.valueOf())) details.append(element('span', '', dates.format(date)));
  }
  const total = video ? item.views : item.count;
  if (Number.isFinite(total)) {
    const label = video ? (total === 1 ? 'YouTube view' : 'YouTube views') : (total === 1 ? 'video' : 'videos');
    const metric = element('span', 'screen-tile-metric');
    metric.append(screenIcon(video ? 'views' : 'playlist'), document.createTextNode(numbers.format(total)),
      element('span', 'screen-visually-hidden', ` ${label}`));
    details.append(metric);
  }
  if (video && library.watched(item)) details.append(element('span', 'screen-badge', 'Watched'));
  if (details.childElementCount) body.append(details);
  if (item.position > 0 && item.duration > item.position) {
    const progress = element('progress', 'screen-tile-progress');
    progress.max = item.duration;
    progress.value = item.position;
    progress.setAttribute('aria-label', `Viewing progress for ${item.title}`);
    body.append(progress);
  }
  const actions = element('div', 'screen-tile-actions');
  actions.append(saveButton(item, type));
  if (resume) {
    const watched = element('button', 'screen-button screen-button--outline', 'Mark as watched');
    watched.type = 'button';
    watched.addEventListener('click', () => updateContinueAction(() => library.markWatched(item)));
    const remove = element('button', 'screen-button screen-button--outline', 'Remove');
    remove.type = 'button';
    remove.setAttribute('aria-label', `Remove ${item.title} from Continue Watching`);
    remove.addEventListener('click', () => updateContinueAction(() => library.clear(item.id)));
    actions.classList.add('screen-progress-actions');
    actions.append(watched, remove);
  }
  if (canEmbed) actions.append(externalLink(`Open ${item.title} on YouTube`, source, 'screen-tile-source', 'youtube'));
  body.append(actions);
  if (video) enablePreview(cover, previewId(item.id), item.title);
  article.append(cover, body);
  return article;
}

function updateContinueAction(change) {
  const fallback = document.querySelector('[data-screen-library]');
  fallback?.focus();
  change();
  document.querySelector('#continue [data-screen-results] [data-save-key]')?.focus();
}

function latestFirst(first, second) {
  return (Date.parse(second.published) || 0) - (Date.parse(first.published) || 0);
}

const slideCount = 5;
const slideDelay = 6500;
let slideTimer;
let slideshowPaused = false;
let heroConfig;

async function loadCovers() {
  try {
    heroConfig = await catalogueResource('/assets/data/covers.json');
  } catch {}
  return heroConfig;
}

function youtubeIdFrom(value) {
  const text = String(value ?? '').trim();
  if (videoId.test(text)) return text;
  try {
    const url = new URL(text);
    const host = url.hostname.replace(/^www\.|^m\./, '');
    const found = host === 'youtu.be' ? url.pathname.slice(1)
      : host === 'youtube.com' ? (url.searchParams.get('v') || url.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{11})/)?.[1]) : '';
    return videoId.test(found || '') ? found : '';
  } catch {
    return '';
  }
}

function localCover(value) {
  return previewCover(value) || (typeof value === 'string' && /^\/assets\/covers\/[\w.-]+$/.test(value) ? value : '');
}

function coverSources(item) {
  const sources = [];
  if (item.cover) sources.push(item.cover);
  if (videoId.test(item.id)) {
    sources.push(`https://i.ytimg.com/vi/${item.id}/maxresdefault.jpg`);
    sources.push(safeHttps(item.thumbnail) || `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg`);
  }
  return sources;
}

function todayIst() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function previewId(id) {
  const trailer = publicTitles.get(id)?.trailer;
  return verifiedPreview(catalogue[0]?.videos ?? [], visibleToProfile(publicTitles.get(trailer)) ? trailer : null, id);
}

function renderSeries(source) {
  const section = document.querySelector('[data-series-shelf]');
  if (!section) return;
  const list = publishedSeries(editorial, blocked, source?.videos)
    .filter(item => visibleToProfile(publicTitles.get(`series:${item.id}`)))
    .map(item => ({ ...item, episodes: item.episodes.filter(episode => visibleToProfile(publicTitles.get(episode.video))) }))
    .filter(item => item.episodes.length);
  section.hidden = !list.length;
  const results = section.querySelector('[data-screen-results]');
  const signature = JSON.stringify(list.map(item => [item, previewId(`series:${item.id}`)]));
  if (results.dataset.signature === signature || results.contains(document.activeElement)) return;
  results.dataset.signature = signature;
  results.replaceChildren(...list.map(seriesCard));
  shelfUpdates.get(section)?.();
}

function seriesCard(item) {
  const article = element('article', 'screen-series-tile screen-tile');
  const link = element('a', 'screen-series-link');
  link.href = titleUrl(`series:${item.id}`);
  const image = element('img');
  const first = item.episodes[0].video;
  image.src = localCover(item.cover) || localCover(heroConfig?.overrides?.[first]?.cover) || `https://i.ytimg.com/vi/${first}/hqdefault.jpg`;
  image.addEventListener('error', () => { image.src = '/assets/images/screen-hero.webp'; }, { once: true });
  image.alt = '';
  image.width = 480;
  image.height = 270;
  image.loading = 'lazy';
  const copy = element('span', 'screen-tile-body');
  copy.append(element('span', 'screen-badge', 'Series'), element('strong', '', item.title),
    element('small', '', [item.genre, `${item.episodes.length} episode${item.episodes.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ')));
  link.append(image, copy);
  article.append(link);
  enablePreview(link, previewId(`series:${item.id}`), item.title);
  return article;
}

export function setTitleContext(config, content, source) {
  heroConfig = config;
  editorial = content;
  blocked = hiddenVideoIds(config, content);
  catalogue = [source];
  publicTitles = titleEntries(source, config, content).entries;
}

function applySiteSettings() {
  const config = heroConfig ?? {};
  const today = todayIst();
  const note = config.announcement ?? {};
  const bar = document.querySelector('[data-announce]');
  const live = note.enabled === true && typeof note.text === 'string' && note.text.trim()
    && !(note.from && today < note.from) && !(note.to && today > note.to);
  if (bar) {
    bar.hidden = !live;
    if (live) {
      const anchor = bar.querySelector('[data-announce-text]');
      anchor.textContent = note.text.trim();
      const url = safeHttps(note.link);
      if (url) { anchor.href = url; anchor.target = '_blank'; anchor.rel = 'noopener noreferrer'; } else anchor.removeAttribute('href');
    }
  }
  for (const link of document.querySelectorAll('[data-social]')) {
    const custom = config.social?.[link.dataset.social];
    if (typeof custom === 'string' && custom) {
      const url = safeHttps(custom);
      if (url) link.href = url;
    }
  }
  for (const key of ['latest', 'popular', 'playlists']) {
    const setting = config.sections?.[key];
    const section = document.getElementById(key);
    if (!section) continue;
    const off = setting?.show === false;
    section.toggleAttribute('data-admin-off', off);
    document.querySelectorAll(`[data-nav-section="${key}"]`).forEach(link => link.toggleAttribute('data-admin-off', off));
    const title = typeof setting?.title === 'string' ? setting.title.trim() : '';
    const heading = document.getElementById(`${key}-title`);
    if (heading && title && heading.textContent !== title) heading.textContent = title;
  }
  const shade = Number(config.shade);
  showcase?.style.setProperty('--hero-shade', String(Number.isFinite(shade) && shade >= 50 && shade <= 100 ? shade / 100 : 1));
}

const focusPositions = { top: 'center 12%', bottom: 'center 85%' };

function heroSlides(videos) {
  const config = heroConfig ?? {};
  const today = todayIst();
  const now = Date.now();
  const buttonText = value => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 20) : 'Watch');
  const manual = config.mode === 'manual' && Array.isArray(config.slides)
    ? config.slides.map((slide, index) => ({ ...slide, key: `manual-${index}` })).filter(slide =>
      typeof slide.title === 'string' && slide.title.trim() && slideIsActive(slide, now, today)
      && !blocked.has(youtubeIdFrom(slide.link))).slice(0, 12) : [];
  if (manual.length) {
    return manual.map((slide, index) => {
      const link = typeof slide.link === 'string' ? slide.link.trim() : '';
      const id = youtubeIdFrom(link) || `slide-${index + 1}`;
      return { id, title: slide.title.trim(), label: typeof slide.label === 'string' ? slide.label.trim() : '',
        cover: localCover(slide.cover), link, button: buttonText(slide.button), focus: slide.focus,
        trailer: slide.trailer, key: slide.key, channel: 'VARTA' };
    });
  }
  const overrides = config.overrides && typeof config.overrides === 'object' ? config.overrides : {};
  return videos.filter(item => slideIsActive(overrides[item.id] ?? {}, now, today) &&
    !blocked.has(youtubeIdFrom(overrides[item.id]?.link))).slice(0, slideCount).map((item, index) => {
    const own = overrides[item.id] ?? {};
    return { ...item, label: index === 0 ? 'Latest release' : 'Recent release', cover: localCover(own.cover),
      link: typeof own.link === 'string' ? own.link.trim() : '', button: buttonText(own.button), focus: own.focus,
      trailer: own.trailer, key: item.id };
  });
}

function watchSlide(item, trigger) {
  const target = youtubeIdFrom(item.link) || (videoId.test(item.id) && !item.link ? item.id : '');
  if (target && !blocked.has(target)) {
    const video = target === item.id ? item : { id: target, title: item.title, channel: 'VARTA' };
    showPlayer(video, 'videos', youtubeUrl(video, 'videos'), trigger);
    return;
  }
  const external = safeHttps(item.link);
  if (!target && external) window.open(external, '_blank', 'noopener,noreferrer');
}

function renderShowcase(channel) {
  if (!showcase || player?.open) return;
  clearTimeout(heroActivationTimer);
  const now = Date.now();
  const boundary = nextHeroBoundary(heroConfig, now);
  if (Number.isFinite(boundary)) {
    heroActivationTimer = setTimeout(() => renderShowcase(catalogue[0]), Math.min(2_147_000_000, Math.max(1, boundary - now)));
  }
  const intro = showcase.querySelector('[data-showcase-intro]');
  const content = showcase.querySelector('[data-showcase-content]');
  const controls = showcase.querySelector('[data-showcase-controls]');
  const slideLayer = showcase.querySelector('[data-showcase-slides]');
  const canRotate = heroConfig?.autoplay !== false && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const videos = (channel?.videos ?? []).filter(item =>
    item.embeddable !== false && videoId.test(item.id) && item.title && visibleToProfile(publicTitles.get(item.id)))
    .map(item => ({ ...item, channel: 'VARTA' })).sort(latestFirst);
  const features = heroSlides(videos).filter(item =>
    visibleToProfile(publicTitles.get(youtubeIdFrom(item.link) || item.id)));
  const trailers = verifiedTrailers(videos);
  const trailerSlot = showcase.querySelector('[data-showcase-trailer]');
  if (!features.length) {
    trailerSlot?.replaceChildren();
    intro.hidden = false;
    content.hidden = true;
    controls.hidden = true;
    controls.replaceChildren();
    slideLayer.replaceChildren();
    delete controls.dataset.signature;
    clearInterval(slideTimer);
    latestVideoId = undefined;
    return;
  }
  const latest = features[0];
  const signature = JSON.stringify(features.map(item => [item.key, item.id, item.title, item.thumbnail, item.cover, item.link, item.label, item.button,
    item.focus, trailers.get(item.trailer)?.id, trailers.get(item.trailer)?.title, heroConfig?.interval, heroConfig?.autoplay]));
  if (controls.dataset.signature === signature) return;
  stopPreview();
  if (latestVideoId !== latest.key || !features.some(item => item.key === featuredVideoId)) featuredVideoId = latest.key;
  latestVideoId = latest.key;
  controls.dataset.signature = signature;

  const meta = showcase.querySelector('[data-showcase-meta]');
  const title = showcase.querySelector('[data-showcase-title]');
  const play = showcase.querySelector('[data-showcase-play]');
  const slides = features.map(item => {
    const slide = element('img', 'screen-slide');
    slide.alt = '';
    if (focusPositions[item.focus]) slide.style.objectPosition = focusPositions[item.focus];
    slide.decoding = 'async';
    slide.width = 1280;
    slide.height = 720;
    return slide;
  });
  const buttons = features.map((item, index) => {
    const button = element('button', 'screen-feature-dot');
    button.type = 'button';
    const label = `Slide ${index + 1}: ${item.title}`;
    button.setAttribute('aria-label', label);
    button.title = label;
    button.addEventListener('click', () => { select(item); restart(); });
    return button;
  });
  slideLayer.replaceChildren(...slides);
  features.forEach((item, index) => {
    const slide = slides[index];
    const queue = coverSources(item);
    const next = () => {
      const source = queue.shift();
      if (source) slide.src = source;
      else slide.remove();
    };
    slide.onload = () => {
      if (slide.naturalWidth < 400 && queue.length) next();
      else {
        slide.dataset.ready = 'true';
        const customCover = slide.getAttribute('src') === item.cover;
        slide.toggleAttribute('data-custom-cover', customCover);
        if (slide.classList.contains('is-active')) title.classList.toggle('screen-visually-hidden', customCover);
      }
    };
    slide.onerror = next;
    next();
  });

  function select(item) {
    if (item.key !== featuredVideoId) stopPreview();
    featuredVideoId = item.key;
    const index = features.indexOf(item);
    meta.textContent = item.label;
    meta.hidden = !item.label;
    title.textContent = item.title;
    title.classList.toggle('screen-visually-hidden', slides[index].hasAttribute('data-custom-cover'));
    play.setAttribute('aria-label', `${item.button} ${item.title}`);
    const buttonLabel = play.querySelector('[data-showcase-play-label]');
    if (buttonLabel) buttonLabel.textContent = item.button;
    play.onclick = () => watchSlide(item, play);
    if (trailerSlot) {
      const trailer = trailers.get(item.trailer);
      trailerSlot.replaceChildren();
      trailerSlot.hidden = !trailer;
      if (trailer) {
        const button = element('button', 'screen-button screen-button--outline', 'Trailer');
        button.type = 'button';
        button.setAttribute('aria-label', `Play trailer for ${item.title}`);
        button.addEventListener('click', () => showPlayer(trailer, 'hero-trailer', youtubeUrl(trailer, 'videos'), button));
        enablePreview(button, trailer.id, trailer.title);
        trailerSlot.append(button);
      }
    }
    buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
    slides.forEach((slide, i) => slide.classList.toggle('is-active', i === index));
  }
  function advance() {
    if (document.hidden || player?.open) return;
    select(features[(features.indexOf(features.find(item => item.key === featuredVideoId)) + 1) % features.length]);
  }
  function restart() {
    clearInterval(slideTimer);
    if (features.length < 2 || slideshowPaused || !canRotate || showcase.matches(':hover, :focus-within')) return;
    const seconds = Number(heroConfig?.interval);
    slideTimer = setInterval(advance, (Number.isFinite(seconds) && seconds >= 3 && seconds <= 30 ? seconds : slideDelay / 1000) * 1000);
  }
  showcase.onmouseenter = () => clearInterval(slideTimer);
  showcase.onmouseleave = restart;
  showcase.onfocusin = () => clearInterval(slideTimer);
  showcase.onfocusout = () => requestAnimationFrame(restart);
  controls.replaceChildren(...buttons);
  if (canRotate && features.length > 1) {
    const pause = iconButton(slideshowPaused ? 'play' : 'pause', slideshowPaused ? 'Resume slideshow' : 'Pause slideshow');
    pause.classList.add('screen-slideshow-toggle');
    pause.addEventListener('click', () => {
      slideshowPaused = !slideshowPaused;
      const label = slideshowPaused ? 'Resume slideshow' : 'Pause slideshow';
      pause.setAttribute('aria-label', label);
      pause.title = label;
      pause.replaceChildren(screenIcon(slideshowPaused ? 'play' : 'pause'));
      restart();
    });
    controls.append(pause);
  }
  controls.hidden = features.length < 2;
  content.hidden = false;
  intro.hidden = true;
  select(features.find(item => item.key === featuredVideoId));
  restart();
}

function setupShelf(section) {
  const shelf = section.querySelector('[data-screen-results]');
  const label = section.querySelector('.screen-section-heading h2, .screen-section-heading h3');
  const controls = element('div', 'screen-shelf-controls');
  const previous = element('button', 'screen-icon-button screen-shelf-arrow', '←');
  const next = element('button', 'screen-icon-button screen-shelf-arrow', '→');
  shelf.id = `${section.id}-items`;
  shelf.setAttribute('role', 'group');
  shelf.setAttribute('aria-labelledby', label.id);
  controls.hidden = true;
  for (const [button, direction, word] of [[previous, -1, 'previous'], [next, 1, 'more']]) {
    button.type = 'button';
    button.setAttribute('aria-label', `Browse ${word} in ${label.textContent}`);
    button.setAttribute('aria-controls', shelf.id);
    button.addEventListener('click', () => {
      if (button.getAttribute('aria-disabled') === 'true') return;
      const behavior = matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth';
      shelf.scrollBy({ left: direction * Math.max(160, shelf.clientWidth * .8), behavior });
    });
  }
  controls.append(previous, next);
  section.querySelector('.screen-section-heading').append(controls);
  function update() {
    const end = shelf.scrollWidth - shelf.clientWidth;
    controls.hidden = end <= 2;
    shelf.tabIndex = controls.hidden ? -1 : 0;
    previous.setAttribute('aria-disabled', String(shelf.scrollLeft <= 2));
    next.setAttribute('aria-disabled', String(shelf.scrollLeft >= end - 2));
    previous.setAttribute('aria-label', `Browse previous in ${label.textContent}`);
    next.setAttribute('aria-label', `Browse more in ${label.textContent}`);
  }
  shelf.addEventListener('scroll', update, { passive: true });
  const observer = new ResizeObserver(update);
  observer.observe(shelf);
  update.disconnect = () => observer.disconnect();
  return update;
}

const shelfUpdates = new Map([...document.querySelectorAll('[data-home-shelf]')].map(section => [section, setupShelf(section)]));

const homeContainer = document.querySelector('[data-home-rows]');
const customShelves = new Map();

function renderHomeRows(source) {
  if (!homeContainer) return;
  let layout;
  try {
    layout = homeLayout(heroConfig?.homepage, heroConfig?.sections);
  } catch {
    layout = homeLayout(undefined, heroConfig?.sections);
  }
  const rows = new Map(Array.from(homeContainer.children, section => [section.id, section]));
  const hidden = new Set(layout.hidden);
  const series = publishedSeries(editorial, blocked, source?.videos).filter(item =>
    visibleToProfile(publicTitles.get('series:' + item.id)) &&
    item.episodes.some(episode => visibleToProfile(publicTitles.get(episode.video))));
  const byId = items => new Map(items.map(item => [item.id, { ...item, channel: 'VARTA' }]));
  const sources = {
    videos: byId([...(source?.videos ?? []), ...[...publicTitles.values()].filter(item => item.type === 'video')]
      .filter(item => !blocked.has(item.id) && visibleToProfile(publicTitles.get(item.id)))),
    series: byId(series),
    playlists: byId(viewerState.ageLimit ? [] : (source?.playlists ?? []).filter(item =>
      playlistId.test(item?.id ?? '') && typeof item.title === 'string')),
  };
  for (const [id, section] of customShelves) {
    if (layout.rows.some(row => row.id === id)) continue;
    shelfUpdates.get(section)?.disconnect();
    shelfUpdates.delete(section);
    customShelves.delete(id);
    section.remove();
    rows.delete(id);
  }
  for (const row of layout.rows) {
    let section = customShelves.get(row.id);
    if (!section) {
      section = element('section', 'screen-media');
      section.id = row.id;
      section.dataset.homeShelf = '';
      const heading = element('h2', '', row.title);
      heading.id = row.id + '-title';
      section.setAttribute('aria-labelledby', heading.id);
      const head = element('div', 'screen-section-heading');
      head.append(heading);
      const results = element('div', 'screen-shelf');
      results.dataset.screenResults = '';
      section.append(head, results);
      shelfUpdates.set(section, setupShelf(section));
      customShelves.set(row.id, section);
    }
    const heading = section.querySelector('h2');
    if (heading.textContent !== row.title) heading.textContent = row.title;
    const results = section.querySelector('[data-screen-results]');
    const entries = curatedItems(row, sources);
    section.hidden = !entries.length;
    const signature = JSON.stringify(entries);
    if (results.dataset.signature !== signature) {
      results.replaceChildren(...entries.map(({ item, type }) => {
        const show = type === 'series' ? { ...item, episodes: item.episodes.filter(episode =>
          visibleToProfile(publicTitles.get(episode.video))) } : null;
        if (!show) return renderCard(item, type, 'h3');
        const card = seriesCard(show);
        card.append(saveButton(item, type));
        return card;
      }));
      results.dataset.signature = signature;
    }
    rows.set(row.id, section);
  }
  layout.order.forEach((id, index) => {
    const section = rows.get(id);
    if (!section) return;
    section.toggleAttribute('data-admin-off', hidden.has(id));
    for (const link of document.querySelectorAll(`[data-nav-section="${id}"]`)) {
      link.toggleAttribute('data-admin-off', hidden.has(id));
    }
    const current = homeContainer.children[index];
    if (current !== section) homeContainer.insertBefore(section, current ?? null);
    if (customShelves.has(id)) shelfUpdates.get(section)?.();
  });
}

function safeHttps(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port) return url.href;
  } catch {}
  return null;
}

const updateSearch = setupSearch((item, trigger) => {
  showPlayer({ ...item, channel: 'VARTA' }, 'playlists', youtubeUrl(item, 'playlists'), trigger);
}, () => Boolean(player?.open));

function vartaLibrary(entries) {
  if (!heroConfig || !editorial) return [];
  const series = new Set(publishedSeries(editorial, blocked, catalogue[0]?.videos).map(item => item.id));
  return entries.filter(item =>
    (!viewerState.ageLimit || (item.field !== 'playlists' && visibleToProfile(publicTitles.get(item.field === 'series' ? `series:${item.id}` : item.id)))) &&
    !retiredChannels.has(item.channel?.toLowerCase()) &&
    (item.field === 'series' ? series.has(item.id) : !blocked.has(item.id)));

}

function updateLibraryShelves() {
  if (player?.open) return;
  for (const [selector, entries] of [['[data-continue-shelf]', library.history], ['[data-saved-shelf]', library.saved]]) {
    const section = document.querySelector(selector);
    if (!section) continue;
    const items = section.querySelector('[data-screen-results]');
    const content = vartaLibrary(entries).slice(0, 18);
    const signature = JSON.stringify(content);
    if (items.dataset.signature === signature || items.contains(document.activeElement)) continue;
    items.replaceChildren(...content.map(item => renderCard(item, item.field, 'h3')));
    const empty = section.querySelector('[data-library-shelf-empty]');
    if (empty) empty.hidden = Boolean(content.length);
    else section.hidden = !content.length;
    items.dataset.signature = signature;
    shelfUpdates.get(section)?.();
  }
}

function setupLibrary() {
  const toggle = document.querySelector('[data-screen-library]');
  const dialog = document.querySelector('[data-library-dialog]');
  if (!toggle || !dialog) return;
  const historyList = dialog.querySelector('[data-library-history]');
  const savedList = dialog.querySelector('[data-library-saved]');
  const openOnReturn = setupYouTubeAccount(dialog.querySelector('[data-youtube-account]'));

  function fill(list, entries, history) {
    const empty = dialog.querySelector(history ? '[data-history-empty]' : '[data-saved-empty]');
    empty.hidden = !!entries.length;
    list.replaceChildren(...entries.map(item => {
      const row = element('li', 'screen-library-item');
      const isSeries = item.field === 'series';
      const isPlayback = !isSeries && item.embeddable !== false;
      const url = isSeries ? titleUrl(`series:${item.id}`) : youtubeUrl(item, item.field);
      const title = isPlayback ? element('button', 'screen-search-result') : element('a', 'screen-search-result');
      if (isPlayback) {
        title.type = 'button';
        title.addEventListener('click', () => {
          dialog.close();
          showPlayer(item, item.field, url, toggle);
        });
      } else title.href = url;
      const label = history ? `Resume at ${displayTime(item.position)}` : isSeries ? 'Series' : item.field === 'videos' ? 'Video' : 'Playlist';
      title.append(element('span', '', item.title), element('small', '', label));
      const remove = element('button', 'screen-icon-button screen-dialog-close', '×');
      remove.type = 'button';
      remove.setAttribute('aria-label', `Remove ${item.title} ${history ? 'from Continue watching' : 'from My List'}`);
      remove.addEventListener('click', () => {
        if (history) library.clear(item.id);
        else library.toggle(item, item.field);
        renderLibrary();
        (list.querySelector('button') || dialog.querySelector('button')).focus();
      });
      row.append(title, remove);
      return row;
    }));
  }

  function renderLibrary() {
    fill(historyList, vartaLibrary(library.history), true);
    fill(savedList, vartaLibrary(library.saved), false);
  }

  toggle.hidden = false;
  toggle.addEventListener('click', () => { renderLibrary(); dialog.showModal(); });
  for (const shortcut of document.querySelectorAll('a[href="#my-list"]')) {
    shortcut.addEventListener('click', event => {
      if (!document.getElementById('my-list')?.hasAttribute('data-admin-off')) return;
      event.preventDefault();
      toggle.click();
    });
  }
  dialog.addEventListener('close', () => { if (!player?.open) toggle.focus(); });
  document.addEventListener('screen-library-change', event => {
    updateLibraryShelves();
    if (event.detail !== 'history') {
      const saved = new Set(library.saved.map(item => `${item.field}:${item.id}`));
      for (const control of document.querySelectorAll('[data-save-key]')) {
        updateSaveButton(control, saved.has(control.dataset.saveKey));
      }
    }
    if (dialog.open && !dialog.contains(document.activeElement)) renderLibrary();
  });
  if (openOnReturn) { renderLibrary(); dialog.showModal(); }
}

function showSharedTitle(channels) {
  if (!sharedTitle) return;
  const field = sharedTitle.has('watch') ? 'videos' : 'playlists';
  const id = sharedTitle.get(field === 'videos' ? 'watch' : 'playlist');
  const sharedTime = sharedTitle.get('t');
  sharedTitle = null;
  if (!id || !(field === 'videos' ? videoId : playlistId).test(id)) return;
  const channel = channels.find(entry => entry[field]?.some(item => item.id === id));
  const item = channel?.[field].find(title => title.id === id);
  if (!item || item.embeddable === false || player?.open) return;
  const time = startAt(sharedTime, publicTitles.get(item.id)?.duration);
  showPlayer({ ...item, channel: 'VARTA' }, field, youtubeUrl(item, field), document.querySelector('[data-screen-library]'), time);
}

for (const section of profileSections) {
  const subscription = section.querySelector('[data-subscribe-channel]');
  const fallback = subscription?.querySelector('a');
  if (fallback && !draftPreview) subscription.replaceChildren(createYouTubeControl('channel', section.dataset.youtubeChannel, fallback));
}
const header = document.querySelector('.screen-header');
if (header) {
  const updateHeader = () => header.toggleAttribute('data-scrolled', window.scrollY > 20);
  window.addEventListener('scroll', updateHeader, { passive: true });
  updateHeader();
}
if (!draftPreview) setupLibrary();
export const viewerReady = draftPreview ? Promise.resolve() : setupViewer();
document.addEventListener('screen-library-error', event => {
  const status = document.querySelector('[data-library-error]');
  if (status) status.textContent = event.detail;
});
updateLibraryShelves();

function render(section, source) {
  const { screenField: field, screenOrder } = section.dataset;
  const idPattern = field === 'videos' ? videoId : playlistId;
  if (field === 'playlists' && viewerState.ageLimit) {
    section.hidden = true;
    return;
  }
  const items = (source?.[field] ?? []).filter(item => idPattern.test(item.id) && typeof item.title === 'string' &&
    (field !== 'videos' || visibleToProfile(publicTitles.get(item.id))))
    .map(item => ({ ...item, channel: 'VARTA' }));
  if (field === 'videos') items.sort(latestFirst);
  const pinned = Array.isArray(heroConfig?.pinnedVideos) ? heroConfig.pinnedVideos : [];
  if (field === 'videos' && screenOrder !== 'popular' && pinned.length) {
    const rank = item => (pinned.includes(item.id) ? pinned.indexOf(item.id) : pinned.length);
    items.sort((a, b) => rank(a) - rank(b));
  }
  const status = section.querySelector('[data-screen-status]');
  const results = section.querySelector('[data-screen-results]');
  results.removeAttribute('aria-busy');
  const unavailable = !source || source[field] === null || source[`${field}Delayed`];
  const ranked = screenOrder === 'popular' ? watchRanks(items) : items;
  const content = ranked.slice(0, 18);
  if (screenOrder === 'popular') {
    section.hidden = !content.length;
    document.querySelector('[data-popular-nav]').hidden = section.hidden;
  }
  const signature = JSON.stringify(field === 'videos' ? content.map(item =>
    [item, previewId(item.id), isNewRelease(item.published), library.watched(item)]) : content);
  if (results.dataset.signature !== signature && !results.contains(document.activeElement) && !player?.open) {
    const headingTag = section.querySelector('.screen-section-heading h2') ? 'h3' : 'h4';
    results.replaceChildren(...content.map(item => renderCard(item, field, headingTag)));
    results.dataset.signature = signature;
    shelfUpdates.get(section)();
  }
  const message = unavailable ? (content.length ? 'Updates delayed' : 'Feed temporarily unavailable')
    : !content.length ? `No ${field} yet`
    : screenOrder === 'popular' && !content[0].rank ? 'View counts are unavailable.' : '';
  section.toggleAttribute('data-media-empty', !unavailable && content.length === 0);
  if (status.textContent !== message) status.textContent = message;
  status.hidden = !message;
  const retry = section.querySelector('[data-feed-retry]');
  if (!unavailable && retry === document.activeElement) {
    const heading = section.querySelector('h2');
    heading.tabIndex = -1;
    heading.focus();
  }
  retry.hidden = !unavailable;
}

function renderUpcoming() {
  const section = document.querySelector('[data-coming-soon]');
  if (!section) return;
  clearTimeout(scheduleTimer);
  const teasers = viewerState.ageLimit ? [] : upcomingTeasers(editorial?.upcoming);
  section.hidden = !teasers.length;
  const shelf = section.querySelector('[data-screen-results]');
  shelf.replaceChildren(...teasers.map(teaser => {
    const card = element('article', 'screen-tile screen-teaser');
    const image = element('img');
    image.alt = '';
    image.loading = 'lazy';
    image.width = 480;
    image.height = 270;
    image.src = teaser.cover || '/assets/images/screen-hero.webp';
    image.addEventListener('error', () => { image.src = '/assets/images/screen-hero.webp'; }, { once: true });
    const body = element('div', 'screen-tile-body');
    const time = element('time', '', dates.format(teaser.timestamp));
    time.dateTime = teaser.releaseAt;
    body.append(element('h3', '', teaser.title), time);
    if (teaser.description) body.append(element('p', 'screen-status', teaser.description));
    card.append(image, body);
    return card;
  }));
  shelfUpdates.get(section)?.();
  if (teasers.length) {
    scheduleTimer = setTimeout(renderUpcoming, Math.max(0, Math.min(teasers[0].timestamp - Date.now(), 2_147_000_000)));
  }
}

async function refresh() {
  if (requestInProgress) return;
  requestInProgress = true;
  lastRefresh = Date.now();
  try {
    const [config, content, feed] = await Promise.all([
      loadCovers(),
      catalogueResource('/assets/data/catalogue.json').catch(() => editorial),
      vartaFeed().catch(() => null),
    ]);
    await viewerReady;
    editorial = content;
    applySiteSettings();
    if (!config || !content) throw new Error('Catalogue unavailable');
    blocked = hiddenVideoIds(config, content);
    const previous = catalogue[0];
    const source = {
      ...feed,
      videos: browseVideos(feed?.videos ?? previous?.videos, config, content),
      playlists: feed?.playlists ?? previous?.playlists ?? [],
      videosDelayed: !feed || feed.videosDelayed || !Array.isArray(feed.videos),
      playlistsDelayed: !feed || feed.playlistsDelayed || !Array.isArray(feed.playlists),
    };
    setTitleContext(config, content, source);
    if (viewerState.ageLimit) {
      source.videos = source.videos.filter(item => visibleToProfile(publicTitles.get(item.id)));
      source.playlists = [];
    }
    renderSeries(source);
    renderHomeRows(source);
    renderUpcoming();
    updateLibraryShelves();
    renderShowcase(source);
    updateSearch(source, config, content);
    sections.forEach(section => render(section, source));
    if (!source.videosDelayed || source.videos.length) showSharedTitle(catalogue);
  } catch {
    updateSearch(null);
    sections.forEach(section => render(section, null));
  } finally {
    requestInProgress = false;
  }
}

if (sections.length) {
  for (const retry of document.querySelectorAll('[data-feed-retry]')) retry.addEventListener('click', refresh);
  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, refreshDelay);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    renderUpcoming();
    renderShowcase(catalogue[0]);
    if (Date.now() - lastRefresh >= refreshDelay) refresh();
  });
}
