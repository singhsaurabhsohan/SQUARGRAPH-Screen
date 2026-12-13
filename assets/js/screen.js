const sections = [...document.querySelectorAll('[data-screen-channel]')];
const profileSections = [...document.querySelectorAll('[data-screen-profile]')];
const numbers = new Intl.NumberFormat(document.documentElement.lang);
const dates = new Intl.DateTimeFormat(document.documentElement.lang, { dateStyle: 'medium' });
const refreshDelay = 5 * 60 * 1000;
const yt = 'https://www.youtube.com';
let requestInProgress = false;
let lastRefresh = 0;
let player;
let lastTrigger;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function externalLink(label, url, className = 'screen-source') {
  const link = element('a', className, label);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function showPlayer(item, type, source, trigger) {
  if (!player) {
    player = element('dialog', 'screen-player');
    player.setAttribute('aria-labelledby', 'screen-player-title');
    player.addEventListener('close', () => {
      player.replaceChildren();
      if (lastTrigger?.isConnected) lastTrigger.focus();
    });
    document.body.append(player);
  }
  lastTrigger = trigger;
  const header = element('div', 'screen-player-header');
  const title = element('h2', '', item.title);
  title.id = 'screen-player-title';
  const close = element('button', 'screen-player-close', 'Close');
  close.type = 'button';
  close.autofocus = true;
  close.addEventListener('click', () => player.close());
  header.append(title, close);
  const embed = element('iframe', 'screen-player-frame');
  embed.src = type === 'videos' ? `${yt}/embed/${item.id}` : `${yt}/embed/videoseries?list=${item.id}`;
  embed.title = `YouTube player for ${item.title}`;
  embed.referrerPolicy = 'strict-origin-when-cross-origin';
  embed.allow = 'encrypted-media; picture-in-picture; fullscreen';
  embed.allowFullscreen = true;
  player.replaceChildren(header, embed, externalLink('Watch on YouTube ↗', source, 'screen-player-source'));
  player.showModal();
}

function renderCard(item, type, headingTag) {
  const video = type === 'videos';
  const source = video ? `${yt}/watch?v=${item.id}` : `${yt}/playlist?list=${item.id}`;
  const article = element('article', 'screen-tile');
  const heading = element(headingTag);
  heading.append(externalLink(item.title, source, 'screen-tile-title'));
  const thumbnail = video ? `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg` : safeHttps(item.thumbnail);
  if (thumbnail) {
    const img = element('img', 'screen-thumbnail');
    img.src = thumbnail;
    img.alt = '';
    img.width = 480;
    img.height = 360;
    img.loading = 'lazy';
    img.decoding = 'async';
    article.append(img);
  }
  const body = element('div', 'screen-tile-body');
  body.append(heading);
  const details = [];
  if (item.published) {
    const date = new Date(item.published);
    if (!Number.isNaN(date.valueOf())) details.push(dates.format(date));
  }
  if (Number.isFinite(item.views)) details.push(`${numbers.format(item.views)} YouTube ${item.views === 1 ? 'view' : 'views'}`);
  if (Number.isFinite(item.count)) details.push(`${numbers.format(item.count)} ${item.count === 1 ? 'video' : 'videos'}`);
  if (details.length) body.append(element('p', 'screen-tile-details', details.join(' · ')));
  const actions = element('div', 'screen-tile-actions');
  if (item.embeddable !== false) {
    const button = element('button', 'axis-button axis-button--primary', video ? 'Open player' : 'Open playlist');
    button.type = 'button';
    button.setAttribute('aria-label', `${button.textContent} for ${item.title}`);
    button.addEventListener('click', () => showPlayer(item, type, source, button));
    actions.append(button);
  }
  actions.append(externalLink(video ? 'Watch on YouTube ↗' : 'View on YouTube ↗', source));
  body.append(actions);
  article.append(body);
  return article;
}

function safeHttps(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port) return url.href;
  } catch {}
  return null;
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

  const avatar = section.querySelector('[data-profile-avatar] img');
  const fallback = avatar.previousElementSibling;
  const image = safeHttps(profile.avatar);
  if (image && avatar.src !== image) {
    avatar.onload = () => { fallback.hidden = true; };
    avatar.onerror = () => { avatar.hidden = true; fallback.hidden = false; };
    fallback.hidden = false;
    avatar.hidden = false;
    avatar.src = image;
  }

  const list = section.querySelector('[data-profile-links]');
  const used = new Set([...list.parentElement.querySelectorAll('a')]
    .filter(link => !list.contains(link)).map(link => link.href));
  const links = (Array.isArray(profile.links) ? profile.links : []).flatMap(link => {
    const url = safeHttps(link.url);
    if (!url || used.has(url) || typeof link.title !== 'string' || !link.title.trim()) return [];
    used.add(url);
    return [{ url, title: link.title }];
  });
  const signature = JSON.stringify(links);
  if (list.dataset.signature !== signature && !list.contains(document.activeElement)) {
    list.replaceChildren(...links.map(link => externalLink(`${link.title} ↗`, link.url)));
    list.dataset.signature = signature;
    list.hidden = !links.length;
  }
}

function render(section, channels) {
  const { screenChannel, screenField: field } = section.dataset;
  const source = channels.find(channel => channel.slug === screenChannel);
  const idPattern = field === 'videos' ? /^[\w-]{11}$/ : /^[\w-]{10,100}$/;
  const items = (source?.[field] ?? []).filter(item => idPattern.test(item.id) && typeof item.title === 'string');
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
  }
  const message = unavailable
    ? `${content.length ? 'Some updates are delayed.' : 'This feed is temporarily unavailable.'} Open the channel on YouTube for the latest.`
    : content.length ? '' : `No public ${field} yet. New ${field} will appear here automatically.`;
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
    sections.forEach(section => render(section, channels));
    profileSections.forEach(section => renderProfile(section, channels.find(channel => channel.slug === section.dataset.screenProfile)));
    for (const link of document.querySelectorAll('[data-channel-analytics]')) {
      const channel = channels.find(item => item.slug === link.dataset.channelAnalytics);
      if (/^UC[\w-]{22}$/.test(channel?.id ?? '')) link.href = `https://studio.youtube.com/channel/${channel.id}/analytics`;
    }
  } catch {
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
