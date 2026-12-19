import { library, trackPlayback } from './screen-library.js?v=1';
import { screenIcon } from './screen-icons.js';
import { createYouTubeControl, setupYouTubeAccount } from './screen-youtube.js?v=4';
import { setupViewer } from './viewer.js?v=2';

const sections = [...document.querySelectorAll('[data-screen-channel]')];
const profileSections = [...document.querySelectorAll('[data-screen-profile]')];
const showcase = document.querySelector('[data-screen-showcase]');
const numbers = new Intl.NumberFormat(document.documentElement.lang);
const dates = new Intl.DateTimeFormat(document.documentElement.lang, { dateStyle: 'medium' });
const refreshDelay = 5 * 60 * 1000;
const yt = 'https://www.youtube.com';
const vartaId = 'UCwUs6lYQBYzfP1yheQXip4A';
const retiredChannels = new Set(['stargazing lens', 'verveaevum']);
const videoId = /^[\w-]{11}$/;
const playlistId = /^[\w-]{10,100}$/;
let requestInProgress = false;
let lastRefresh = 0;
let player;
let lastTrigger;
let stopTracking;
let catalogue = [];
let sharedTitle = new URLSearchParams(location.search);
let featuredVideoId;
let latestVideoId;

function element(tag, className, text) {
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

function youtubeUrl(item, field) {
  return `${yt}/${field === 'videos' ? 'watch?v=' : 'playlist?list='}${item.id}`;
}

function saveButton(item, field) {
  const button = iconButton('bookmark', `My List: ${item.title}`);
  button.classList.add('screen-save-button');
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
  const next = items.slice(items.findIndex(item => item.id === id) + 1).find(item => item.embeddable !== false && videoId.test(item.id));
  return next ? { ...next, channel: 'VARTA' } : null;
}

function showPlayer(item, type, source, trigger) {
  if (!player) {
    player = element('dialog', 'screen-player');
    player.setAttribute('aria-labelledby', 'screen-player-title');
    player.addEventListener('close', () => {
      stopTracking?.();
      stopTracking = undefined;
      player.querySelector('[data-player-youtube]')?.disposeYouTube?.();
      player.replaceChildren();
      updateContinue();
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
  const isVideo = type === 'videos';
  const embedUrl = new URL(isVideo ? `${yt}/embed/${item.id}` : `${yt}/embed/videoseries?list=${item.id}`);
  const resume = isVideo ? library.position(item) : 0;
  if (isVideo) {
    embedUrl.searchParams.set('enablejsapi', '1');
    embedUrl.searchParams.set('origin', location.origin);
    if (resume > 0) embedUrl.searchParams.set('start', String(resume));
  }
  embed.src = embedUrl.href;
  embed.title = `YouTube player for ${item.title}`;
  embed.referrerPolicy = 'strict-origin-when-cross-origin';
  embed.allow = 'encrypted-media; picture-in-picture; fullscreen';
  embed.allowFullscreen = true;
  const actions = element('div', 'screen-player-actions');
  actions.append(saveButton(item, type));
  const sourceLink = externalLink('Open on YouTube', source, 'screen-button screen-button--outline', 'youtube');
  if (isVideo) {
    const likes = createYouTubeControl('video', item.id, sourceLink);
    likes.setAttribute('data-player-youtube', '');
    actions.append(likes);
    const next = nextVideo(item.id);
    if (next) {
      const button = iconButton('next', `Up next: ${next.title}`);
      button.addEventListener('click', () => showPlayer(next, 'videos', youtubeUrl(next, 'videos'), lastTrigger));
      actions.append(button);
    }
  } else actions.append(sourceLink);
  if (navigator.clipboard?.writeText) {
    const copy = iconButton('link', 'Copy link');
    const feedback = element('span', 'screen-action-status');
    feedback.setAttribute('role', 'status');
    copy.addEventListener('click', async () => {
      const url = new URL('/', location.origin);
      url.searchParams.set(isVideo ? 'watch' : 'playlist', item.id);
      try {
        await navigator.clipboard.writeText(url.href);
        feedback.textContent = 'Link copied';
        copy.replaceChildren(screenIcon('check'));
      } catch {
        feedback.textContent = 'Could not copy';
        copy.replaceChildren(screenIcon('link'));
      }
    });
    actions.append(copy, feedback);
  }
  player.replaceChildren(header, embed, actions);
  if (!player.open) player.showModal();
  else close.focus();
  if (isVideo) stopTracking = trackPlayback(embed, item);
}

function renderCard(item, type, headingTag) {
  const video = type === 'videos';
  const source = youtubeUrl(item, type);
  const article = element('article', 'screen-tile');
  const canEmbed = item.embeddable !== false;
  const cover = canEmbed ? element('button', 'screen-tile-cover') : externalLink('', source, 'screen-tile-cover');
  if (canEmbed) {
    cover.type = 'button';
    cover.addEventListener('click', () => showPlayer(item, type, source, cover));
  }
  const action = canEmbed ? (video ? 'Open player for' : 'Open playlist for') : 'Watch on YouTube:';
  cover.setAttribute('aria-label', `${action} ${item.title}`);
  const thumbnail = element('img', 'screen-thumbnail');
  thumbnail.src = (video ? `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg` : safeHttps(item.thumbnail)) || '/assets/images/screen-hero.webp';
  thumbnail.alt = '';
  thumbnail.width = 480;
  thumbnail.height = 270;
  thumbnail.loading = 'lazy';
  thumbnail.decoding = 'async';
  thumbnail.addEventListener('error', () => { thumbnail.hidden = true; }, { once: true });
  const icon = element('span', 'screen-play-symbol');
  icon.setAttribute('aria-hidden', 'true');
  cover.append(thumbnail, icon);
  const body = element('div', 'screen-tile-body');
  body.append(element(headingTag, '', item.title));
  const details = element('p', 'screen-tile-details');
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
  if (canEmbed) actions.append(externalLink(`Open ${item.title} on YouTube`, source, 'screen-tile-source', 'youtube'));
  body.append(actions);
  article.append(cover, body);
  return article;
}

function latestFirst(first, second) {
  return (Date.parse(second.published) || 0) - (Date.parse(first.published) || 0);
}

function mostWatched(videos) {
  return videos.filter(item => Number.isFinite(item.views) && item.views > 0)
    .sort((first, second) => second.views - first.views || latestFirst(first, second));
}

const slideCount = 5;
const slideDelay = 6500;
let slideTimer;
let heroConfig;

async function loadCovers() {
  try {
    const response = await fetch('/assets/data/covers.json', { signal: AbortSignal.timeout(6000) });
    const data = response.ok ? await response.json() : {};
    heroConfig = data && typeof data === 'object' ? data : (heroConfig ?? {});
  } catch {
    heroConfig = heroConfig ?? {};
  }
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
  return typeof value === 'string' && /^\/assets\/covers\/[\w.-]+$/.test(value) ? value : '';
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

async function renderSeries() {
  const section = document.querySelector('[data-series-shelf]');
  if (!section) return;
  let list = [];
  try {
    const response = await fetch('/assets/data/catalogue.json', { signal: AbortSignal.timeout(6000) });
    list = response.ok ? ((await response.json()).series ?? []) : [];
  } catch {}
  list = list.filter(item => item?.published !== false && /^[a-z0-9-]+$/.test(item.id ?? '') && item.title && item.episodes?.length);
  const signature = JSON.stringify(list.map(item => [item.id, item.title, item.cover, item.episodes.length]));
  section.hidden = !list.length;
  const results = section.querySelector('[data-series-results]');
  if (results.dataset.signature === signature) return;
  results.dataset.signature = signature;
  results.replaceChildren(...list.map(item => {
    const link = element('a', 'screen-tile screen-series-tile');
    link.href = `/series/?s=${encodeURIComponent(item.id)}`;
    const image = element('img');
    const first = item.episodes.find(ep => videoId.test(ep.video));
    image.src = localCover(item.cover) || (first ? `https://i.ytimg.com/vi/${first.video}/hqdefault.jpg` : '/assets/images/screen-hero.webp');
    image.alt = '';
    image.width = 480;
    image.height = 270;
    image.loading = 'lazy';
    const copy = element('span');
    copy.append(element('strong', '', item.title),
      element('small', '', [item.genre, `${item.episodes.length} episode${item.episodes.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ')));
    link.append(image, copy);
    return link;
  }));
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
  const buttonText = value => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 20) : 'Watch');
  const manual = config.mode === 'manual' && Array.isArray(config.slides)
    ? config.slides.filter(slide => slide && typeof slide.title === 'string' && slide.title.trim() && slide.enabled !== false
      && !(slide.from && today < slide.from) && !(slide.to && today > slide.to)).slice(0, 12) : [];
  if (manual.length) {
    return manual.map((slide, index) => {
      const link = typeof slide.link === 'string' ? slide.link.trim() : '';
      const id = youtubeIdFrom(link) || `slide-${index + 1}`;
      return { id, title: slide.title.trim(), label: typeof slide.label === 'string' ? slide.label.trim() : '',
        cover: localCover(slide.cover), link, button: buttonText(slide.button), focus: slide.focus, channel: 'VARTA' };
    });
  }
  const overrides = config.overrides && typeof config.overrides === 'object' ? config.overrides : {};
  return videos.filter(item => !overrides[item.id]?.hidden).slice(0, slideCount).map((item, index) => {
    const own = overrides[item.id] ?? {};
    return { ...item, label: index === 0 ? 'Latest release' : 'Recent release', cover: localCover(own.cover),
      link: typeof own.link === 'string' ? own.link.trim() : '', button: buttonText(own.button), focus: own.focus };
  });
}

function watchSlide(item, trigger) {
  const target = youtubeIdFrom(item.link) || (videoId.test(item.id) && !item.link ? item.id : '');
  if (target) {
    const video = target === item.id ? item : { id: target, title: item.title, channel: 'VARTA' };
    showPlayer(video, 'videos', youtubeUrl(video, 'videos'), trigger);
    return;
  }
  const external = safeHttps(item.link);
  if (external) window.open(external, '_blank', 'noopener,noreferrer');
}

function renderShowcase(channel) {
  if (!showcase || player?.open) return;
  const intro = showcase.querySelector('[data-showcase-intro]');
  const content = showcase.querySelector('[data-showcase-content]');
  const controls = showcase.querySelector('[data-showcase-controls]');
  const slideLayer = showcase.querySelector('[data-showcase-slides]');
  const videos = (channel?.videos ?? []).filter(item => item.embeddable !== false && videoId.test(item.id) && item.title)
    .map(item => ({ ...item, channel: 'VARTA' })).sort(latestFirst);
  const features = heroSlides(videos);
  if (!features.length) {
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
  const signature = JSON.stringify(features.map(item => [item.id, item.title, item.thumbnail, item.cover, item.link, item.label, item.button, item.focus, heroConfig?.interval, heroConfig?.autoplay]));
  if (controls.dataset.signature === signature) return;
  if (latestVideoId !== latest.id || !features.some(item => item.id === featuredVideoId)) featuredVideoId = latest.id;
  latestVideoId = latest.id;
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
    featuredVideoId = item.id;
    const index = features.indexOf(item);
    meta.textContent = item.label;
    meta.hidden = !item.label;
    title.textContent = item.title;
    title.classList.toggle('screen-visually-hidden', slides[index].hasAttribute('data-custom-cover'));
    play.setAttribute('aria-label', `${item.button} ${item.title}`);
    const buttonLabel = play.querySelector('[data-showcase-play-label]');
    if (buttonLabel) buttonLabel.textContent = item.button;
    play.onclick = () => watchSlide(item, play);
    buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
    slides.forEach((slide, i) => slide.classList.toggle('is-active', i === index));
  }
  function advance() {
    if (document.hidden || player?.open) return;
    select(features[(features.indexOf(features.find(item => item.id === featuredVideoId)) + 1) % features.length]);
  }
  function restart() {
    clearInterval(slideTimer);
    if (features.length < 2 || heroConfig?.autoplay === false || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const seconds = Number(heroConfig?.interval);
    slideTimer = setInterval(advance, (Number.isFinite(seconds) && seconds >= 3 && seconds <= 30 ? seconds : slideDelay / 1000) * 1000);
  }
  showcase.onmouseenter = () => clearInterval(slideTimer);
  showcase.onmouseleave = restart;
  showcase.onfocusin = () => clearInterval(slideTimer);
  showcase.onfocusout = restart;
  controls.replaceChildren(...buttons);
  controls.hidden = features.length < 2;
  content.hidden = false;
  intro.hidden = true;
  select(features.find(item => item.id === featuredVideoId));
  restart();
}

function setupShelf(section) {
  const shelf = section.querySelector('[data-screen-results]');
  const label = section.querySelector('.screen-section-heading h2, .screen-section-heading h3');
  const field = section.dataset.screenField;
  const controls = element('div', 'screen-shelf-controls');
  const previous = element('button', 'screen-icon-button screen-shelf-arrow', '←');
  const next = element('button', 'screen-icon-button screen-shelf-arrow', '→');
  shelf.id = `${section.id}-items`;
  shelf.setAttribute('role', 'group');
  shelf.setAttribute('aria-labelledby', label.id);
  controls.hidden = true;
  for (const [button, direction, word] of [[previous, -1, 'previous'], [next, 1, 'more']]) {
    button.type = 'button';
    button.setAttribute('aria-label', `Browse ${word} ${field}`);
    button.setAttribute('aria-controls', shelf.id);
    button.addEventListener('click', () => {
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
    previous.disabled = shelf.scrollLeft <= 2;
    next.disabled = shelf.scrollLeft >= end - 2;
  }
  shelf.addEventListener('scroll', update, { passive: true });
  new ResizeObserver(update).observe(shelf);
  return update;
}

const shelfUpdates = new Map(sections.map(section => [section, setupShelf(section)]));

function safeHttps(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port) return url.href;
  } catch {}
  return null;
}

function searchTerm(value) {
  return value.normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim();
}

function buildSearchEntries(channels) {
  const matches = [];
  for (const channel of channels) {
    for (const [field, id, label, path] of [['videos', videoId, 'Video', 'watch?v='], ['playlists', playlistId, 'Playlist', 'playlist?list=']]) {
      for (const item of (channel[field] ?? [])) {
        if (!id.test(item.id) || typeof item.title !== 'string') continue;
        matches.push({ title: item.title, label, item: { ...item, channel: 'VARTA' }, field, url: `${yt}/${path}${item.id}` });
      }
    }
  }
  return matches;
}

function setupSearch() {
  const toggle = document.querySelector('[data-screen-search]');
  const dialog = document.querySelector('[data-search-dialog]');
  if (!toggle || !dialog) return () => {};
  const input = dialog.querySelector('[data-search-input]');
  const list = dialog.querySelector('[data-search-results]');
  const status = dialog.querySelector('[data-search-status]');
  let entries = [];
  let loaded = false;
  let unavailable = false;

  function renderResults() {
    const query = searchTerm(input.value);
    list.replaceChildren();
    status.hidden = !query;
    if (!query) return;
    if (!loaded) {
      status.textContent = unavailable ? 'The catalogue is temporarily unavailable.' : 'Loading the catalogue…';
      return;
    }
    const terms = query.split(/\s+/);
    const results = entries.filter(entry => {
      const text = searchTerm(`${entry.title} ${entry.label}`);
      return terms.every(term => text.includes(term));
    });
    if (!results.length) {
      status.textContent = 'No titles match your search.';
      return;
    }
    const visible = results.slice(0, 30);
    status.textContent = visible.length < results.length ? `Showing ${visible.length} of ${results.length} results.`
      : `${results.length} ${results.length === 1 ? 'result' : 'results'}`;
    const nodes = visible.map(entry => {
      const wrapper = element('li');
      const canPlay = entry.item && entry.item.embeddable !== false;
      const button = element(canPlay ? 'button' : 'a', 'screen-search-result');
      if (canPlay) {
        button.type = 'button';
        button.addEventListener('click', () => {
          dialog.close();
          showPlayer(entry.item, entry.field, entry.url, toggle);
        });
      } else {
        button.href = entry.url;
      }
      button.append(element('span', '', entry.title), element('small', '', entry.label));
      wrapper.append(button);
      return wrapper;
    });
    list.replaceChildren(...nodes);
  }

  toggle.hidden = false;
  toggle.addEventListener('click', () => {
    renderResults();
    dialog.showModal();
    input.focus();
  });
  input.addEventListener('input', renderResults);
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    dialog.close();
  });
  dialog.addEventListener('close', () => { if (!player?.open) toggle.focus(); });
  return channels => {
    unavailable = !channels;
    if (channels) {
      entries = buildSearchEntries(channels);
      loaded = true;
    }
    if (dialog.open && !list.contains(document.activeElement)) renderResults();
  };
}

const updateSearch = setupSearch();

function vartaLibrary(entries) {
  return entries.filter(item => !retiredChannels.has(item.channel?.toLowerCase()));
}

function updateContinue() {
  const section = document.querySelector('[data-continue-shelf]');
  if (!section || player?.open) return;
  const items = section.querySelector('[data-continue-items]');
  const history = vartaLibrary(library.history).slice(0, 8);
  const signature = JSON.stringify(history);
  if (items.dataset.signature === signature || items.contains(document.activeElement)) return;
  items.replaceChildren(...history.map(item => renderCard(item, 'videos', 'h3')));
  section.hidden = !history.length;
  items.dataset.signature = signature;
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
      const isPlayback = item.embeddable !== false;
      const url = youtubeUrl(item, item.field);
      const title = isPlayback ? element('button', 'screen-search-result') : externalLink('', url, 'screen-search-result');
      if (isPlayback) {
        title.type = 'button';
        title.addEventListener('click', () => {
          dialog.close();
          showPlayer(item, item.field, url, toggle);
        });
      }
      const label = history ? `Resume at ${displayTime(item.position)}` : item.field === 'videos' ? 'Video' : 'Playlist';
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
  dialog.addEventListener('close', () => { if (!player?.open) toggle.focus(); });
  document.addEventListener('screen-library-change', event => {
    if (event.detail === 'history') updateContinue();
    else {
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
  sharedTitle = null;
  if (!id || !(field === 'videos' ? videoId : playlistId).test(id)) return;
  const channel = channels.find(entry => entry[field]?.some(item => item.id === id));
  const item = channel?.[field].find(title => title.id === id);
  if (!item || item.embeddable === false || player?.open) return;
  showPlayer({ ...item, channel: 'VARTA' }, field, youtubeUrl(item, field), document.querySelector('[data-screen-library]'));
}

for (const section of profileSections) {
  const subscription = section.querySelector('[data-subscribe-channel]');
  const fallback = subscription?.querySelector('a');
  if (fallback) subscription.replaceChildren(createYouTubeControl('channel', section.dataset.youtubeChannel, fallback));
}
setupLibrary();
setupViewer();
updateContinue();

function render(section, source) {
  const { screenField: field, screenOrder } = section.dataset;
  const idPattern = field === 'videos' ? videoId : playlistId;
  const items = (source?.[field] ?? []).filter(item => idPattern.test(item.id) && typeof item.title === 'string')
    .map(item => ({ ...item, channel: 'VARTA' }));
  if (field === 'videos') items.sort(latestFirst);
  const pinned = Array.isArray(heroConfig?.pinnedVideos) ? heroConfig.pinnedVideos : [];
  if (field === 'videos' && screenOrder !== 'popular' && pinned.length) {
    const rank = item => (pinned.includes(item.id) ? pinned.indexOf(item.id) : pinned.length);
    items.sort((a, b) => rank(a) - rank(b));
  }
  const status = section.querySelector('[data-screen-status]');
  const results = section.querySelector('[data-screen-results]');
  const unavailable = !source || source[field] === null || source[`${field}Delayed`];
  const ranked = screenOrder === 'popular' ? mostWatched(items) : items;
  const content = ranked.slice(0, 18);
  if (screenOrder === 'popular') {
    section.hidden = !content.length;
    document.querySelector('[data-popular-nav]').hidden = section.hidden;
  } else if (field === 'playlists') section.hidden = !unavailable && !content.length;
  const signature = JSON.stringify(content);
  if (results.dataset.signature !== signature && !results.contains(document.activeElement) && !player?.open) {
    const headingTag = section.querySelector('.screen-section-heading h2') ? 'h3' : 'h4';
    results.replaceChildren(...content.map(item => renderCard(item, field, headingTag)));
    results.dataset.signature = signature;
    shelfUpdates.get(section)();
  }
  const message = unavailable
    ? (content.length ? 'Updates delayed' : 'Feed temporarily unavailable')
    : content.length ? '' : `No ${field} yet`;
  section.toggleAttribute('data-media-empty', !unavailable && content.length === 0);
  if (status.textContent !== message) status.textContent = message;
  status.hidden = !message;
}

async function refresh() {
  if (requestInProgress) return;
  requestInProgress = true;
  lastRefresh = Date.now();
  try {
    await loadCovers();
    const response = await fetch('/api/uploads', { signal: AbortSignal.timeout(18000) });
    if (!response.ok) throw new Error('Feed unavailable');
    const { channels } = await response.json();
    let source = channels.find(channel => channel.id === vartaId);
    if (!source) throw new Error('VARTA feed unavailable');
    applySiteSettings();
    renderSeries();
    const hidden = new Set(Array.isArray(heroConfig?.hiddenVideos) ? heroConfig.hiddenVideos : []);
    if (hidden.size && Array.isArray(source.videos)) source = { ...source, videos: source.videos.filter(item => !hidden.has(item.id)) };
    catalogue = [source];
    renderShowcase(source);
    updateSearch(catalogue);
    sections.forEach(section => render(section, source));
    showSharedTitle(catalogue);
  } catch {
    updateSearch(null);
    for (const section of sections) {
      const status = section.querySelector('[data-screen-status]');
      status.textContent = 'Feed temporarily unavailable';
      status.hidden = false;
    }
  } finally {
    requestInProgress = false;
  }
}

if (sections.length) {
  refresh();
  setInterval(() => { if (!document.hidden) refresh(); }, refreshDelay);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && Date.now() - lastRefresh >= refreshDelay) refresh();
  });
}
