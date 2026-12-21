import { homeLayout, legacyRows } from '../assets/js/screen-home-layout.js';
import { slideOptions } from '../assets/js/screen-hero.js';
import { validAgeRating } from '../assets/js/screen-age.js';
import { catalogueTeasers } from '../assets/js/screen-schedule.js';

const videoId = /^[\w-]{11}$/;
export const localCover = /^\/assets\/covers\/[\w.-]+\.(?:webp|jpg|png)$/;
// ---- settings validation ----
export const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
function link(value) {
  const v = text(value, 500);
  if (!v) return '';
  if (videoId.test(v)) return v;
  try { const url = new URL(v); if (url.protocol === 'https:' && !url.username && !url.password) return url.href; } catch {}
  throw new Error(`Invalid link: ${v.slice(0, 60)}`);
}
const cover = value => { const v = text(value, 200); if (v && !localCover.test(v)) throw new Error('Invalid cover path'); return v; };
const httpsUrl = value => {
  const v = text(value, 300);
  if (!v) return '';
  try { const url = new URL(v); if (url.protocol === 'https:' && !url.username && !url.password) return url.href; } catch {}
  throw new Error(`Invalid link: ${v.slice(0, 60)}`);
};
const focus = value => (['top', 'center', 'bottom'].includes(value) ? value : 'center');
const idList = (value, max) => [...new Set((Array.isArray(value) ? value : []).filter(id => typeof id === 'string' && videoId.test(id)))].slice(0, max);
const day = value => { const v = text(value, 10); if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error('Dates must be YYYY-MM-DD'); return v; };

export function normaliseConfig(input) {
  if (!input || typeof input !== 'object') throw new Error('Invalid settings');
  const interval = Number(input.interval);
  const overrides = {};
  const source = input.overrides && typeof input.overrides === 'object' ? input.overrides : {};
  for (const [id, item] of Object.entries(source).slice(0, 80)) {
    if (!videoId.test(id) || !item || typeof item !== 'object') continue;
    const entry = { cover: cover(item.cover), link: link(item.link), button: text(item.button, 20), hidden: item.hidden === true, focus: focus(item.focus) };
    Object.assign(entry, slideOptions(item));
    if (entry.cover || entry.link || entry.button || entry.hidden || entry.focus !== 'center' ||
        entry.trailer || entry.startsAt || entry.endsAt) overrides[id] = entry;
  }
  const slides = (Array.isArray(input.slides) ? input.slides : []).slice(0, 12).map(slide => {
    const title = text(slide?.title, 120);
    if (!title) throw new Error('Every manual slide needs a title');
    return { title, label: text(slide.label, 40), cover: cover(slide.cover), link: link(slide.link), button: text(slide.button, 20), focus: focus(slide.focus),
      enabled: slide.enabled !== false, from: day(slide.from), to: day(slide.to), ...slideOptions(slide) };
  });
  const note = input.announcement && typeof input.announcement === 'object' ? input.announcement : {};
  const social = input.social && typeof input.social === 'object' ? input.social : {};
  const sections = input.sections && typeof input.sections === 'object' ? input.sections : {};
  const homepage = input.homepage === undefined ? undefined : homeLayout(input.homepage, sections);
  const shade = Number(input.shade);
  return {
    version: 2,
    announcement: { enabled: note.enabled === true, text: text(note.text, 160), link: httpsUrl(note.link), from: day(note.from), to: day(note.to) },
    social: { instagram: httpsUrl(social.instagram), facebook: httpsUrl(social.facebook) },
    sections: Object.fromEntries(legacyRows.map(key => [key, {
      show: homepage ? !homepage.hidden.includes(key) : sections[key]?.show !== false, title: text(sections[key]?.title, 40),
    }])),
    ...(homepage ? { homepage } : {}),
    hiddenVideos: idList(input.hiddenVideos, 200),
    pinnedVideos: idList(input.pinnedVideos, 6),
    shade: Number.isFinite(shade) && shade > 0 ? Math.min(100, Math.max(50, Math.round(shade))) : 100,
    mode: input.mode === 'manual' ? 'manual' : 'auto',
    autoplay: input.autoplay !== false,
    interval: Number.isFinite(interval) && interval > 0 ? Math.min(30, Math.max(3, interval)) : 6.5,
    overrides, slides
  };
}

const slugify = value => text(value, 80).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
function catalogueMetadata(item) {
  const year = Math.round(Number(item.year));
  const duration = item.duration;
  const trailer = typeof item.trailer === 'string' ? item.trailer.trim() : '';
  if ((item.trailer != null && typeof item.trailer !== 'string') || (trailer && !videoId.test(trailer))) throw new Error('Trailer must be a YouTube video ID');
  const rating = item.rating == null || item.rating === '' ? null : item.rating;
  if (rating !== null && !validAgeRating(rating)) throw new Error('Invalid age rating');
  const tags = [...new Set((Array.isArray(item.tags) ? item.tags.slice(0, 20) : [])
    .map(tag => text(tag, 40).toLowerCase()).filter(Boolean))];
  return {
    description: text(item.description, 400), genre: text(item.genre, 30),
    year: year >= 1900 && year <= 2100 ? year : 0,
    cover: cover(item.cover), published: item.published !== false,
    ...(Number.isInteger(duration) && duration > 0 && duration <= 86400 ? { duration } : {}),
    ...(tags.length ? { tags } : {}),
    ...(trailer ? { trailer } : {}),
    ...(rating ? { rating } : {}),
  };
}

export function normaliseCatalogue(input) {
  if (!input || typeof input !== 'object') throw new Error('Invalid catalogue');
  const used = new Set();
  const series = (Array.isArray(input.series) ? input.series : []).slice(0, 40).map(item => {
    const title = text(item?.title, 80);
    if (!title) throw new Error('Every series needs a title');
    let id = slugify(item.id) || slugify(title) || 'series';
    for (let n = 2; used.has(id); n++) id = `${slugify(item.id) || slugify(title) || 'series'}-${n}`;
    used.add(id);
    const seen = new Set();
    const episodes = (Array.isArray(item.episodes) ? item.episodes : []).slice(0, 200).flatMap(ep => {
      const video = typeof ep?.video === 'string' ? ep.video.trim() : '';
      if (!videoId.test(video) || seen.has(video)) return [];
      seen.add(video);
      const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v)) || lo));
      const rating = ep.rating == null || ep.rating === '' ? null : ep.rating;
      if (rating !== null && !validAgeRating(rating)) throw new Error('Invalid episode age rating');
      return [{ video, title: text(ep.title, 120), ...(rating ? { rating } : {}), season: clamp(ep.season, 1, 50), number: clamp(ep.number, 1, 999) }];
    });
    return { id, title, ...catalogueMetadata(item), episodes };
  });
  const titleIds = new Set();
  const titles = (Array.isArray(input.titles) ? input.titles : []).slice(0, 250).map(item => {
    const id = typeof item?.id === 'string' ? item.id.trim() : '';
    const title = text(item?.title, 120);
    if (!videoId.test(id) || !title) throw new Error('Every catalogue title needs a YouTube ID and title');
    if (titleIds.has(id)) throw new Error('Duplicate catalogue title');
    titleIds.add(id);
    return { id, title, ...catalogueMetadata(item) };
  });
  return { version: 1, series, titles, upcoming: catalogueTeasers(input.upcoming) };
}
