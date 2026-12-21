import { validAgeRating } from './screen-age.js';

export const videoId = /^[\w-]{11}$/;
export const playlistId = /^[\w-]{10,100}$/;
const seriesId = /^[a-z0-9-]{1,80}$/;
export const vartaChannelId = 'UCwUs6lYQBYzfP1yheQXip4A';
const pending = new Map();
const array = value => Array.isArray(value) ? value : [];
const previewElement = typeof document === 'undefined' ? null : document.getElementById('varta-draft-preview');
export const draftPreview = previewElement ? JSON.parse(previewElement.textContent) : null;
export const previewCover = path => draftPreview &&
  /^\/api\/admin\/(?:staged-artwork\/draft-[0-9a-f-]{36}\.webp|archived-artwork\/[0-9a-f-]{36}\/[\w.-]+\.(?:webp|png|jpg))$/.test(path ?? '') ? path : '';
export function previewUrl(path, query = new URLSearchParams()) {
  if (draftPreview) query.set('revision', draftPreview.revision);
  return `${draftPreview ? '/admin/preview' : ''}${path}?${query}`;
}

export function catalogueResource(path, timeout = 6000) {
  if (draftPreview && path === '/assets/data/covers.json') return Promise.resolve(draftPreview.config);
  if (draftPreview && path === '/assets/data/catalogue.json') return Promise.resolve(draftPreview.catalogue);
  if (!pending.has(path)) {
    const request = fetch(path, { signal: AbortSignal.timeout(timeout) }).then(response => {
      if (!response.ok) throw new Error('Catalogue unavailable');
      return response.json();
    }).finally(() => pending.delete(path));
    pending.set(path, request);
  }
  return pending.get(path);
}

export function vartaFeed() {
  return catalogueResource('/api/uploads', 18000).then(data => {
    const channel = data.channels?.find(entry => entry.id === vartaChannelId);
    if (!channel) throw new Error('VARTA feed unavailable');
    return channel;
  });
}

export function hiddenVideoIds(config, catalogue) {
  return new Set([
    ...(Array.isArray(config?.hiddenVideos) ? config.hiddenVideos : []),
    ...(Array.isArray(catalogue?.titles) ? catalogue.titles.filter(item => item?.published === false).map(item => item.id) : []),
  ]);
}

export function publishedSeries(catalogue, blocked, videos = []) {
  const unavailable = new Set(videos.filter(video => video.embeddable === false).map(video => video.id));
  return (Array.isArray(catalogue?.series) ? catalogue.series : []).filter(item =>
    item?.published !== false && seriesId.test(item?.id ?? '') && typeof item.title === 'string'
  ).map(item => ({
    ...item,
    episodes: (Array.isArray(item.episodes) ? item.episodes : []).filter(episode =>
      videoId.test(episode?.video ?? '') && !blocked.has(episode.video) && !unavailable.has(episode.video)
    ).sort((first, second) => first.season - second.season || first.number - second.number),
  })).filter(item => item.episodes.length);
}

export function browseVideos(videos, config, catalogue) {
  const blocked = hiddenVideoIds(config, catalogue);
  return (Array.isArray(videos) ? videos : []).filter(video =>
    videoId.test(video?.id ?? '') && typeof video.title === 'string' && !blocked.has(video.id)
  );
}

function ownerRating(...values) {
  return values.find(validAgeRating);
}

export function titleEntries(source, config, catalogue) {
  const videos = browseVideos(source?.videos, config, catalogue);
  const blocked = hiddenVideoIds(config, catalogue);
  const metadata = (Array.isArray(catalogue?.titles) ? catalogue.titles : []).filter(item =>
    videoId.test(item?.id ?? '') && typeof item.title === 'string' && !blocked.has(item.id)
  );
  const info = new Map(metadata.map(item => [item.id, item]));
  const series = publishedSeries(catalogue, blocked, videos);
  const coverOverrides = config?.overrides ?? {};
  const episodeInfo = new Map();
  for (const show of series) {
    for (const episode of show.episodes) if (!episodeInfo.has(episode.video)) {
      episodeInfo.set(episode.video, { show, episode });
    }
  }

  const entries = new Map();
  for (const video of [...metadata, ...videos]) {
    const editorial = info.get(video.id) ?? {};
    const { show, episode } = episodeInfo.get(video.id) ?? {};
    entries.set(video.id, {
      ...video,
      published: typeof video.published === 'string' ? video.published : undefined,
      title: editorial.title || video.title,
      description: editorial.description || video.description,
      cover: editorial.cover || coverOverrides[video.id]?.cover || show?.cover,
      year: editorial.year || show?.year,
      genre: editorial.genre || show?.genre,
      duration: editorial.duration || video.duration,
      tags: [...array(editorial.tags), ...array(show?.tags), ...array(video.tags)],
      trailer: editorial.trailer || show?.trailer,
      rating: ownerRating(editorial.rating, episode?.rating, show?.rating),
      show, episode, type: 'video',
    });
  }
  for (const [id, { show, episode }] of episodeInfo) {
    if (!entries.has(id) && episode.title) entries.set(id, {
      id, title: episode.title, cover: show.cover, year: show.year, genre: show.genre,
      tags: show.tags, trailer: show.trailer, rating: ownerRating(episode.rating, show.rating), show, episode, type: 'video',
    });
  }
  for (const show of series) entries.set(`series:${show.id}`, { ...show, show, type: 'series' });
  return { entries, videos, blocked };
}

function normalized(value) {
  return typeof value === 'string' ? value.normalize('NFKC').trim().toLowerCase() : '';
}

const tagsFor = item => new Set((Array.isArray(item.tags) ? item.tags : []).map(normalized).filter(Boolean));

export function relatedTitles(current, entries) {
  const genre = normalized(current.genre);
  const tags = tagsFor(current);
  return [...entries.values()].filter(candidate =>
    candidate.id !== current.id && (!current.show || candidate.show?.id !== current.show.id)
  ).map(candidate => {
    const sharedTags = [...tagsFor(candidate)].filter(tag => tags.has(tag)).length;
    const sameGenre = Boolean(genre && genre === normalized(candidate.genre));
    return { candidate, score: sharedTags >= 2 || (sameGenre && sharedTags >= 1) ? sharedTags + Number(sameGenre) : 0 };
  }).filter(match => match.score > 0).sort((first, second) => second.score - first.score)
    .slice(0, 8).map(match => match.candidate);
}

export function watchRanks(videos) {
  const ranked = videos.filter(item => Number.isFinite(item.views) && item.views >= 0)
    .sort((first, second) => second.views - first.views || (Date.parse(second.published) || 0) - (Date.parse(first.published) || 0));
  return ranked.length ? ranked.map((item, index) => ({ ...item, rank: index + 1 })) : videos;
}

export function titleUrl(id) {
  return previewUrl('/title/', new URLSearchParams({ id }));
}
