import { visibleToProfile, viewerState } from './screen-viewer-state.js';
import { startAt } from './screen-playback.js';
import { showRatings } from './screen-ratings.js';
import { library } from './screen-library.js?v=4';
import { element, saveButton, setTitleContext, showPlayer, viewerReady, youtubeUrl } from './screen.js?v=23';
import { catalogueResource, draftPreview, previewCover, previewUrl, relatedTitles, titleEntries, titleUrl, vartaFeed, videoId } from './screen-catalogue.js?v=3';
import { screenIcon } from './screen-icons.js';
import { createYouTubeControl } from './screen-youtube.js?v=5';

const $ = (selector) => document.querySelector(selector);
const params = new URLSearchParams(location.search);
const requested = params.get('id') ?? '';
const status = $('[data-title-status]');
const retry = $('[data-title-retry]');
let busy = false;

function titleStatus(heading, message, canRetry = false) {
  $('[data-title-status-heading]').textContent = heading;
  $('[data-title-message]').textContent = message;
  $('[data-title-placeholder]').hidden = true;
  $('[data-title-recovery]').hidden = false;
  retry.hidden = !canRetry;
  status.hidden = false;
}

function textField(selector, value) {
  const node = $(selector);
  node.textContent = value;
  node.hidden = !value;
}

function imageSource(item, size) {
  const cover = previewCover(item.cover) || (typeof item.cover === 'string' && /^\/assets\/covers\/[\w.-]+\.webp$/.test(item.cover) ? item.cover : '');
  const id = item.type === 'series' ? item.show?.episodes[0]?.video : item.id;
  return cover || (videoId.test(id ?? '') ? `https://i.ytimg.com/vi/${id}/${size}.jpg` : '/assets/images/screen-hero.webp');
}

function showCover(item) {
  const image = $('[data-title-cover]');
  image.src = imageSource(item, 'maxresdefault');
  image.addEventListener('error', () => {
    image.src = '/assets/images/screen-hero.webp';
  }, { once: true });
}

function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return `${seconds} sec`;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return hours ? [`${hours} hr`, minutes ? `${minutes} min` : ''].filter(Boolean).join(' ') : `${minutes} min`;
}

function action(label, icon, handler, primary = false) {
  const button = element('button', `screen-button screen-button--${primary ? 'primary' : 'outline'}`);
  button.type = 'button';
  button.append(screenIcon(icon), document.createTextNode(label));
  button.addEventListener('click', handler);
  return button;
}

function youtubeLink(item, label) {
  const link = element('a', 'screen-button screen-button--outline');
  link.href = youtubeUrl(item, 'videos');
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.append(screenIcon('youtube'), document.createTextNode(label));
  return link;
}

function episodeUrl(show, video, time) {
  const query = new URLSearchParams({ s: show.id, e: video });
  if (time !== null && time !== undefined) query.set('t', String(time));
  return previewUrl('/series/', query);
}

function renderEpisodes(current, entries) {
  const box = $('[data-title-seasons]');
  for (const season of new Set(current.show?.episodes.map(episode => episode.season))) {
    const group = element('details', 'screen-season');
    group.open = season === (current.episode?.season ?? current.show.episodes[0]?.season);
    group.append(element('summary', '', `Season ${season}`));
    const list = element('ul', 'screen-title-episodes');
    for (const episode of current.show.episodes.filter(item => item.season === season)) {
      const entry = entries.get(episode.video);
      const row = element('li');
      if (episode.video === current.id) {
        row.append(element('span', '', `Episode ${episode.number} · ${entry.title}`));
        row.setAttribute('aria-current', 'true');
      } else {
        const link = element('a', '', [`Episode ${episode.number}`, entry?.title].filter(Boolean).join(' · '));
        link.href = entry ? titleUrl(entry.id) : episodeUrl(current.show, episode.video);
        row.append(link);
      }
      list.append(row);
    }
    group.append(list);
    box.append(group);
  }
  $('[data-title-episodes]').hidden = !box.childElementCount;
}

function renderRelated(current, entries) {
  const related = relatedTitles(current, new Map([...entries].filter(([, item]) => visibleToProfile(item))));
  if (!related.length) return;
  const box = $('[data-title-related-items]');
  for (const item of related) {
    const link = element('a', 'screen-related-title');
    link.href = titleUrl(item.id);
    const image = element('img');
    image.alt = '';
    image.width = 480;
    image.height = 270;
    image.loading = 'lazy';
    image.src = imageSource(item, 'hqdefault');
    image.addEventListener('error', () => { image.src = '/assets/images/screen-hero.webp'; }, { once: true });
    link.append(image, element('span', '', item.title));
    box.append(link);
  }
  $('[data-title-related]').hidden = false;
}

function renderTitle(item, { entries, videos, blocked }) {
  const isSeries = item.type === 'series';
  const allowed = item.show?.episodes.filter(episode => visibleToProfile(entries.get(episode.video)));
  if (item.show) item = { ...item, show: { ...item.show, episodes: allowed } };
  const resumeEpisode = isSeries ? allowed.find(episode => library.position({ id: episode.video }) > 0) : null;
  const startEpisode = isSeries ? resumeEpisode ?? allowed[0] : null;
  const time = startAt(params.get('t'), isSeries ? entries.get(startEpisode.video)?.duration : item.duration);
  document.title = `${item.title} | VARTA by SQUARGRAPH™`;
  $('[data-title-name]').textContent = item.title;
  showCover(item);
  const year = typeof item.published === 'string' ? new Date(item.published).getUTCFullYear() : 0;
  textField('[data-title-meta]', [item.year || year || '', item.genre, item.rating, formatDuration(item.duration)].filter(Boolean).join(' · '));
  textField('[data-title-description]', item.description || '');

  const controls = $('[data-title-actions]');
  const resume = time === null && (isSeries ? Boolean(resumeEpisode) : library.position(item) > 0);
  const watch = { ...item, channel: 'VARTA' };
  if (isSeries) {
    const link = element('a', 'screen-button screen-button--primary');
    link.href = episodeUrl(item.show, startEpisode.video, time);
    link.append(screenIcon('play'), document.createTextNode(resume ? 'Resume' : 'Play'));
    controls.append(link, saveButton({ ...watch, id: item.show.id }, 'series', 'My List'));
  } else {
    const source = youtubeUrl(watch, 'videos');
    if (watch.embeddable === false) controls.append(youtubeLink(watch, 'Watch on YouTube'));
    else controls.append(action(resume ? 'Resume' : 'Play', 'play',
      event => showPlayer(watch, 'videos', source, event.currentTarget, time), true));
    if (!draftPreview) controls.append(saveButton(watch, 'videos', 'My List'), createYouTubeControl('video', item.id, youtubeLink(watch, 'Like on YouTube')));
  }

  if (!draftPreview && (navigator.share || navigator.clipboard?.writeText)) {
    controls.append(action('Share', 'link', async () => {
      const feedback = $('[data-title-share-status]');
      const url = new URL(titleUrl(item.id), location.origin).href;
      try {
        if (navigator.share) await navigator.share({ title: item.title, url });
        else { await navigator.clipboard.writeText(url); feedback.textContent = 'Link copied'; }
      } catch (error) {
        if (error.name !== 'AbortError') feedback.textContent = 'Could not share the link.';
      }
    }));
  }
  const trailer = videos.find(video => video.id === item.trailer && video.embedVerified === true && video.embeddable === true);
  if (trailer && !blocked.has(trailer.id) && trailer.id !== item.id && visibleToProfile(entries.get(trailer.id))) {
    controls.append(action('Trailer', 'play', event =>
      showPlayer(trailer, 'trailer', youtubeUrl(trailer, 'videos'), event.currentTarget)));
  }

  renderEpisodes(item, entries);
  renderRelated(item, entries);
  if (!draftPreview) showRatings($('[data-title-ratings]'), item.id);
  $('[data-title-body]').hidden = false;
  $('[data-title-hero]').hidden = false;
  status.hidden = true;
}

async function load() {
  if (busy) return;
  if (!videoId.test(requested) && !/^series:[a-z0-9-]{1,80}$/.test(requested)) {
    titleStatus('Title unavailable', 'This title is not available in the VARTA catalogue.');
    return;
  }
  busy = true;
  retry.setAttribute('aria-disabled', 'true');
  try {
    const [config, catalogue, source] = await Promise.all([
      catalogueResource('/assets/data/covers.json'),
      catalogueResource('/assets/data/catalogue.json'),
      vartaFeed().catch(() => null),
    ]);
    await viewerReady;
    const titles = titleEntries(source, config, catalogue);
    const current = titles.entries.get(requested);
    setTitleContext(config, catalogue, { ...source, videos: titles.videos });
    if (current && (!visibleToProfile(current) || (viewerState.ageLimit && current.type === 'series' &&
      !current.show.episodes.some(episode => visibleToProfile(titles.entries.get(episode.video)))))) {
      titleStatus('Title locked', 'This title is restricted by the age limit on this VARTA profile.');
    } else if (current) renderTitle(current, titles);
    else if (titles.blocked.has(requested) || requested.startsWith('series:') || (Array.isArray(source?.videos) && !source.videosDelayed)) {
      titleStatus('Title unavailable', 'This title is not available in the VARTA catalogue.');
    } else titleStatus('Catalogue temporarily unavailable', 'We couldn’t check for this title. Try again shortly.', true);
  } catch {
    titleStatus('Catalogue temporarily unavailable', 'We couldn’t check for this title. Try again shortly.', true);
  } finally {
    busy = false;
    retry.removeAttribute('aria-disabled');
  }
}
retry.addEventListener('click', load);
load();
