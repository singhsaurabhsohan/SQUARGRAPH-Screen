import { playlistId, titleEntries } from './screen-catalogue.js?v=1';

const day = 24 * 60 * 60 * 1000;
const typeLabels = { video: 'Video', episode: 'Episode', series: 'Series', playlist: 'Playlist' };
const durationLabels = { short: 'Under 5 min', medium: '5 to under 20 min', long: '20 min or more' };

function normalise(value) {
  return String(value ?? '').normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function durationBucket(duration) {
  if (!Number.isFinite(duration) || duration <= 0) return '';
  if (duration < 300) return 'short';
  return duration < 1200 ? 'medium' : 'long';
}

export function isNewRelease(published, now = Date.now()) {
  const timestamp = typeof published === 'string' ? Date.parse(published) : NaN;
  return timestamp <= now && now - timestamp < 14 * day;
}

export function searchEntries(source, config, catalogue) {
  const { entries, videos } = titleEntries(source, config, catalogue);
  const recent = new Set(videos.map(item => item.id));
  const current = [...entries.values()].filter(item => item.type === 'series' || item.episode || recent.has(item.id));
  const playlists = (Array.isArray(source?.playlists) ? source.playlists : []).filter(item =>
    playlistId.test(item?.id ?? '') && typeof item.title === 'string'
  ).map(item => ({ ...item, type: 'playlist' }));

  return [...current, ...playlists].map(item => {
    const type = item.episode ? 'episode' : item.type;
    const year = item.year || (item.published ? new Date(item.published).getUTCFullYear() : 0);
    const genre = typeof item.genre === 'string' ? item.genre.trim() : '';
    const name = normalise(item.title);
    return {
      item, type, name, label: typeLabels[type], year: year ? String(year) : '', genre,
      duration: durationBucket(item.duration),
      searchText: normalise([item.title, item.show?.title, item.episode?.title, genre, year || '', typeLabels[type],
        ...(Array.isArray(item.tags) ? item.tags : [])].join(' ')),
    };
  });
}

export function searchFilters(entries) {
  const options = {};
  for (const key of ['genre', 'year', 'type', 'duration']) {
    const values = new Map();
    for (const entry of entries) {
      const label = entry[key];
      const code = key === 'genre' ? normalise(label) : label;
      if (!code || values.has(code)) continue;
      values.set(code, key === 'type' ? typeLabels[label] : key === 'duration' ? durationLabels[label] : label);
    }
    if (values.size >= 2) {
      options[key] = key === 'year' ? [...values].sort(([a], [b]) => Number(b) - Number(a)) :
        key === 'duration' ? Object.keys(durationLabels).filter(value => values.has(value)).map(value => [value, values.get(value)]) :
        [...values].sort(([, a], [, b]) => a.localeCompare(b));
    }
  }
  return options;
}

export function findTitles(entries, value, filters) {
  const query = normalise(value);
  const terms = query.split(' ').filter(Boolean);
  return entries.filter(entry =>
    Object.entries(filters).every(([key, selected]) => !selected ||
      (key === 'genre' ? normalise(entry.genre) : entry[key]) === selected) &&
    terms.every(term => entry.searchText.includes(term))
  ).sort((first, second) => {
    const relevance = entry => (entry.name === query ? 2 : entry.name.includes(query) ? 1 : 0);
    return relevance(second) - relevance(first);
  });
}
