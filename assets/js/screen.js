import { library, trackPlayback } from './screen-library.js?v=1';
import { screenIcon } from './screen-icons.js';
import { createYouTubeControl, setupYouTubeAccount } from './screen-youtube.js?v=4';

const sections = [...document.querySelectorAll('[data-screen-channel]')];
const profileSections = [...document.querySelectorAll('[data-screen-profile]')];
const directoryLinks = [...document.querySelectorAll('[data-directory-channel]')];
const showcase = document.querySelector('[data-screen-showcase]');
const numbers = new Intl.NumberFormat(document.documentElement.lang);
const dates = new Intl.DateTimeFormat(document.documentElement.lang, { dateStyle: 'medium' });
const refreshDelay = 5 * 60 * 1000;
const yt = 'https://www.youtube.com';
const platformMarks = new Map([
  ['instagram.com', 'instagram'], ['youtube.com', 'youtube'], ['youtu.be', 'youtube'], ['studio.youtube.com', 'youtubestudio'],
]);
const videoId = /^[\w-]{11}$/;
const playlistId = /^[\w-]{10,100}$/;
let requestInProgress = false;
let lastRefresh = 0;
let player;
let lastTrigger;
let stopTracking;
let catalogue = [];
let sharedTitle = new URLSearchParams(location.search);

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
  const items = [...channel.videos].sort((first, second) => (Date.parse(second.published) || 0) - (Date.parse(first.published) || 0));
  const next = items.slice(items.findIndex(item => item.id === id) + 1).find(item => item.embeddable !== false && videoId.test(item.id));
  return next ? { ...next, channel: channel.profile?.name || channel.name } : null;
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

function renderShowcase(channels) {
  if (!showcase || player?.open) return;
  const featured = channels.flatMap(channel => (Array.isArray(channel.videos) ? channel.videos : [])
    .filter(item => item.embeddable !== false && videoId.test(item.id) && item.title)
    .map(item => ({ ...item, channel: channel.profile?.name || channel.name })))
    .sort((first, second) => (Date.parse(second.published) || 0) - (Date.parse(first.published) || 0))[0];
  const intro = showcase.querySelector('[data-showcase-intro]');
  const content = showcase.querySelector('[data-showcase-content]');
  const poster = showcase.querySelector('[data-showcase-poster]');
  if (!featured) {
    showcase.removeAttribute('data-has-feature');
    intro.hidden = false;
    content.hidden = true;
    poster.hidden = true;
    delete poster.dataset.video;
    return;
  }
  const meta = showcase.querySelector('[data-showcase-meta]');
  const title = showcase.querySelector('[data-showcase-title]');
  const play = showcase.querySelector('[data-showcase-play]');
  meta.textContent = featured.channel;
  title.textContent = featured.title;
  play.setAttribute('aria-label', `Watch ${featured.title}`);
  play.onclick = () => showPlayer(featured, 'videos', `${yt}/watch?v=${featured.id}`, play);
  content.hidden = false;
  intro.hidden = true;
  showcase.setAttribute('data-has-feature', '');

  if (poster.dataset.video === featured.id) return;
  const high = `https://i.ytimg.com/vi/${featured.id}/maxresdefault.jpg`;
  const standard = `https://i.ytimg.com/vi/${featured.id}/hqdefault.jpg`;
  poster.dataset.video = featured.id;
  poster.hidden = true;
  poster.onload = () => {
    if (poster.naturalWidth < 400 && poster.src === high) poster.src = standard;
    else poster.hidden = false;
  };
  poster.onerror = () => {
    if (poster.src === high) poster.src = standard;
    else poster.hidden = true;
  };
  poster.src = high;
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

function updateAvatar(container, source) {
  const avatar = container.querySelector('img');
  const fallback = avatar.previousElementSibling;
  const image = safeHttps(source);
  if (!image || avatar.src === image) return;
  avatar.onload = () => { fallback.hidden = true; };
  avatar.onerror = () => { avatar.hidden = true; fallback.hidden = false; };
  fallback.hidden = false;
  avatar.hidden = false;
  avatar.src = image;
}

function renderProfile(section, channel) {
  if (!channel?.profile) return;
  const { profile } = channel;
  const title = section.querySelector('[data-profile-title]');
  const handle = section.querySelector('[data-profile-handle]');
  const about = section.querySelector('[data-profile-about]');
  if (profile.name && title.textContent !== profile.name) title.textContent = profile.name;
  if (profile.handle && handle.textContent !== profile.handle) handle.textContent = profile.handle;
  const description = typeof profile.description === 'string' ? profile.description.trim() : '';
  if (about.textContent !== description) about.textContent = description;
  about.hidden = !description;

  updateAvatar(section.querySelector('[data-profile-avatar]'), profile.avatar);

  const list = section.querySelector('[data-profile-links]');
  const used = new Set([...section.querySelectorAll('.screen-profile a')]
    .filter(link => !list.contains(link)).map(link => link.href.replace(/\/$/, '')));
  const links = (Array.isArray(profile.links) ? profile.links : []).flatMap(link => {
    const url = safeHttps(link.url);
    if (!url || typeof link.title !== 'string' || !link.title.trim()) return [];
    const key = url.replace(/\/$/, '');
    if (used.has(key)) return [];
    const source = new URL(url);
    const host = source.hostname.replace(/^www\./, '');
    const channelPaths = [`/channel/${section.dataset.youtubeChannel}`, `/${profile.handle}`];
    if (host === 'youtube.com' && source.searchParams.has('sub_confirmation') &&
        channelPaths.some(path => path.toLowerCase() === source.pathname.toLowerCase())) return [];
    used.add(key);
    return [{ url, title: link.title, mark: platformMarks.get(host) }];
  });
  const signature = JSON.stringify(links);
  if (list.dataset.signature !== signature && !list.contains(document.activeElement)) {
    list.replaceChildren(...links.map(link => externalLink(link.mark ? link.title : `${link.title} ↗`, link.url, 'screen-source', link.mark)));
    list.dataset.signature = signature;
    list.hidden = !links.length;
  }
}

function markCurrentChannel() {
  for (const link of directoryLinks) {
    if (link.hash === location.hash) {
      link.setAttribute('aria-current', 'location');
      link.setAttribute('data-current', '');
    } else {
      link.removeAttribute('aria-current');
      link.removeAttribute('data-current');
    }
  }
}

addEventListener('hashchange', markCurrentChannel);
markCurrentChannel();

function renderDirectory(channels) {
  for (const link of directoryLinks) {
    const channel = channels.find(entry => entry.slug === link.dataset.directoryChannel);
    if (!channel?.profile) continue;
    const label = link.querySelector('[data-directory-name]');
    if (channel.profile.name) label.textContent = channel.profile.name;
    updateAvatar(link.querySelector('[data-directory-avatar]'), channel.profile.avatar);
  }
}

function searchTerm(value) {
  return value.normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim();
}

function buildSearchEntries(channels) {
  const matches = [];
  for (const channel of channels) {
    const name = channel.profile?.name || channel.name;
    if (!name || !/^[a-z0-9-]+$/.test(channel.slug)) continue;
    matches.push({ title: name, label: 'Channel', url: `/${channel.slug}/` });
    for (const [field, id, label, path] of [['videos', videoId, 'Video', 'watch?v='], ['playlists', playlistId, 'Playlist', 'playlist?list=']]) {
      for (const item of (channel[field] ?? [])) {
        if (!id.test(item.id) || typeof item.title !== 'string') continue;
        matches.push({ title: item.title, label: `${name} · ${label}`, item, field, url: `${yt}/${path}${item.id}` });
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

function updateContinue() {
  const section = document.querySelector('[data-continue-shelf]');
  if (!section || player?.open) return;
  const items = section.querySelector('[data-continue-items]');
  const history = library.history.slice(0, 8);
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
      const label = [item.channel, history ? `Resume at ${displayTime(item.position)}` : item.field === 'videos' ? 'Video' : 'Playlist'].filter(Boolean).join(' · ');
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
    fill(historyList, library.history, true);
    fill(savedList, library.saved, false);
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
  showPlayer({ ...item, channel: channel.profile?.name || channel.name }, field, youtubeUrl(item, field), document.querySelector('[data-screen-library]'));
}

for (const section of profileSections) {
  const subscription = section.querySelector('[data-subscribe-channel]');
  const fallback = subscription?.querySelector('a');
  if (fallback) subscription.replaceChildren(createYouTubeControl('channel', section.dataset.youtubeChannel, fallback));
}
setupLibrary();
updateContinue();

function render(section, channels) {
  const { screenChannel, screenField: field } = section.dataset;
  const source = channels.find(channel => channel.slug === screenChannel);
  const idPattern = field === 'videos' ? videoId : playlistId;
  const items = (source?.[field] ?? []).filter(item => idPattern.test(item.id) && typeof item.title === 'string')
    .map(item => ({ ...item, channel: source?.profile?.name || source?.name }));
  if (field === 'videos') items.sort((first, second) => (Date.parse(second.published) || 0) - (Date.parse(first.published) || 0));
  const status = section.querySelector('[data-screen-status]');
  const results = section.querySelector('[data-screen-results]');
  const unavailable = !source || source[field] === null || source[`${field}Delayed`];
  const content = items.slice(0, 15);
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
    const response = await fetch('/api/uploads', { signal: AbortSignal.timeout(18000) });
    if (!response.ok) throw new Error('Feed unavailable');
    const { channels } = await response.json();
    catalogue = channels;
    renderShowcase(channels);
    renderDirectory(channels);
    updateSearch(channels);
    sections.forEach(section => render(section, channels));
    profileSections.forEach(section => renderProfile(section, channels.find(channel => channel.slug === section.dataset.screenProfile)));
    showSharedTitle(channels);
    for (const link of document.querySelectorAll('[data-channel-analytics]')) {
      const channel = channels.find(item => item.slug === link.dataset.channelAnalytics);
      if (/^UC[\w-]{22}$/.test(channel?.id ?? '')) link.href = `https://studio.youtube.com/channel/${channel.id}/analytics`;
    }
  } catch {
    updateSearch(null);
    for (const section of sections) {
      const status = section.querySelector('[data-screen-status]');
      status.textContent = 'This feed is temporarily unavailable. Open the channel on YouTube for the latest.';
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
