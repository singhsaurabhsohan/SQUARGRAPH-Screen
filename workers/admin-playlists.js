import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';
import { hiddenVideoIds, playlistId, vartaChannelId, videoId } from '../assets/js/screen-catalogue.js';
import { episodeLimit, nextEpisodeNumber, numberLimit, validSeason, validateEpisodePositions } from '../assets/js/screen-series-order.js';
import { countAdminAuth, playlistReviewTag, previewSessionId } from './admin-access.js';
import { draftStatus, nowSeconds, problem, saveDraft } from './admin-drafts.js';

const day = 86400;
const dailyLimit = 20;
const cacheSeconds = 3600;
const reviewSeconds = 900;
const maxPages = 4;
const pageSize = 50;
const maxReviewSize = 150_000;
const quotaScope = 'playlist-import:v1';
const youtubeApi = 'https://www.googleapis.com/youtube/v3/';
const unavailable = () => problem('YouTube could not load this playlist. Try again shortly.', 503);

export function playlistReference(value) {
  if (typeof value !== 'string' || value.length > 512) return '';
  const input = value.trim();
  if (playlistId.test(input)) return input;
  try {
    const url = new URL(input);
    const hosts = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'];
    if (url.protocol !== 'https:' || !hosts.includes(url.hostname) || url.username || url.password || url.port) return '';
    if (url.pathname !== '/playlist' && !(url.hostname === 'youtu.be' && videoId.test(url.pathname.slice(1)))) return '';
    // A youtu.be short link can carry its playlist in the list parameter.
    const lists = url.searchParams.getAll('list');
    return lists.length === 1 && playlistId.test(lists[0]) ? lists[0] : '';
  } catch { return ''; }
}

async function youtubeJson(resource, params, key, signal) {
  try {
    const url = new URL(resource, youtubeApi);
    url.search = new URLSearchParams(params);
    const response = await fetch(url, {
      headers: { 'X-Goog-Api-Key': key }, redirect: 'error', signal,
    });
    if (response.status === 404 && resource === 'playlistItems') return null;
    if (!response.ok) throw new Error();
    const body = await response.json();
    if (!Array.isArray(body?.items)) throw new Error();
    return body;
  } catch {
    // Third-party error objects and response bodies can contain request credentials.
    throw unavailable();
  }
}

async function lookupPlaylist(id, key) {
  const signal = AbortSignal.timeout(12000);
  const ordered = new Set();
  let pageToken = '';
  for (let page = 0; page < maxPages; page++) {
    const data = await youtubeJson('playlistItems', {
      part: 'contentDetails', playlistId: id, maxResults: String(pageSize),
      fields: 'nextPageToken,items(contentDetails/videoId)', ...(pageToken ? { pageToken } : {}),
    }, key, signal);
    if (!data) throw problem('YouTube could not find an accessible playlist with this ID.', 404);
    for (const item of data.items.slice(0, pageSize)) {
      const video = item?.contentDetails?.videoId;
      if (typeof video === 'string' && videoId.test(video) && !video.includes(key)) ordered.add(video);
    }
    pageToken = typeof data.nextPageToken === 'string' && data.nextPageToken.length <= 512 &&
      !data.nextPageToken.includes(key) ? data.nextPageToken : '';
    if (!pageToken) break;
  }

  const ids = [...ordered];
  const detailRequests = [];
  for (let start = 0; start < ids.length; start += pageSize) {
    detailRequests.push(youtubeJson('videos', {
      part: 'snippet,status', id: ids.slice(start, start + pageSize).join(','),
      fields: 'items(id,snippet(channelId,title,liveBroadcastContent),status(privacyStatus,embeddable))',
    }, key, signal));
  }
  const verified = new Map();
  for (const result of await Promise.all(detailRequests)) {
    for (const { id: video, snippet, status } of result.items.filter(Boolean)) {
      const title = typeof snippet?.title === 'string' && !snippet.title.includes(key) ? snippet.title.trim().slice(0, 120) : '';
      if (!ordered.has(video) || snippet?.channelId !== vartaChannelId || status?.privacyStatus !== 'public' ||
          status?.embeddable !== true || snippet.liveBroadcastContent === 'upcoming' || !title) continue;
      verified.set(video, { video, title });
    }
  }
  const candidates = ids.flatMap(video => verified.has(video) ? [verified.get(video)] : []);
  return { candidates, skipped: ids.length - candidates.length, truncated: Boolean(pageToken) };
}

async function cachedPlaylist(env, origin, id, key) {
  const cache = globalThis.caches?.default;
  const request = new Request(new URL('/_internal/admin-playlist-v1/' + vartaChannelId + '/' + id, origin));
  if (cache) {
    const hit = await cache.match(request).then(response => response?.json()).catch(() => null);
    if (hit?.expires > nowSeconds()) return hit.data;
  }
  const endOfDay = (Math.floor(nowSeconds() / day) + 1) * day;
  if (!await countAdminAuth(env, quotaScope, endOfDay, dailyLimit)) {
    throw problem('The 20 daily playlist lookups have been used. Try again after midnight UTC.', 429);
  }
  const data = await lookupPlaylist(id, key);
  if (cache) {
    const response = Response.json({ data, expires: nowSeconds() + cacheSeconds }, {
      headers: { 'Cache-Control': 'public, max-age=' + cacheSeconds },
    });
    await cache.put(request, response).catch(() => {});
  }
  return data;
}

function reviewError() {
  return problem('This playlist review is invalid or has expired. Review the playlist again.', 400);
}

async function signReview(env, active, draft, series, season, candidates) {
  const expires = nowSeconds() + reviewSeconds;
  const body = Buffer.from(JSON.stringify({
    expires, channel: vartaChannelId, session: await previewSessionId(env, active.token),
    revision: draft.revision, base: draft.base, series, season, candidates,
  })).toString('base64url');
  return { token: body + '.' + await playlistReviewTag(env, body), expires };
}

async function openReview(env, active, token) {
  if (typeof token !== 'string' || token.length > maxReviewSize) throw reviewError();
  const [body, tag, extra] = token.split('.');
  if (!/^[\w-]+$/.test(body) || !/^[a-f0-9]{64}$/.test(tag ?? '') || extra !== undefined) throw reviewError();
  const expected = await playlistReviewTag(env, body);
  if (!timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(tag, 'hex'))) throw reviewError();
  let review;
  try { review = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { throw reviewError(); }
  if (review?.expires <= nowSeconds() || review?.channel !== vartaChannelId ||
      review.session !== await previewSessionId(env, active.token)) throw reviewError();
  return review;
}

export async function reviewPlaylist(env, active, input, origin) {
  const key = typeof env.YOUTUBE_API_KEY === 'string' ? env.YOUTUBE_API_KEY.trim() : '';
  if (!key) throw problem('Playlist import needs the YOUTUBE_API_KEY Cloudflare secret. You can still edit series manually.', 503);
  const id = playlistReference(input.playlist);
  if (!id || id.includes(key)) throw problem('Enter a YouTube playlist ID or a youtube.com or youtu.be playlist link.');
  if (!validSeason(input.season)) throw problem('Choose a season from 1 to 50.');
  const draft = await draftStatus(env);
  if (draft.revision !== input.revision || draft.base !== input.base) {
    throw problem('The working draft changed. Reload it and review the playlist again.', 409);
  }
  const series = draft.catalogue.series.find(item => item.id === input.series);
  if (!series) throw problem('Save the series as a draft before reviewing a playlist.');

  const data = await cachedPlaylist(env, origin, id, key);
  const existing = new Set(series.episodes.map(episode => episode.video));
  const blocked = hiddenVideoIds(draft.config, draft.catalogue);
  const others = new Set();
  for (const show of draft.catalogue.series) {
    if (show.id === series.id) continue;
    for (const { video } of show.episodes) others.add(video);
  }
  const visible = data.candidates.filter(item => !blocked.has(item.video) && !item.title.includes(key));
  const alreadyInSeries = visible.filter(item => existing.has(item.video));
  const candidates = visible.filter(item => !existing.has(item.video)).map(item => ({
    ...item, otherSeries: others.has(item.video),
  }));
  const review = candidates.length ? await signReview(env, active, draft, series.id, input.season, candidates) : {};
  return { ...review, candidates, alreadyInSeries, skipped: data.skipped + data.candidates.length - visible.length, truncated: data.truncated };
}

export async function savePlaylist(env, active, input) {
  const review = await openReview(env, active, input.token);
  const offered = new Set(review.candidates.map(item => item.video));
  const selected = new Set(Array.isArray(input.selected) ? input.selected : []);
  if (!selected.size || selected.size > offered.size || selected.size !== input.selected?.length ||
      [...selected].some(id => !offered.has(id))) throw problem('Choose videos from the current playlist review.');

  let added = 0;
  const saved = await saveDraft(env, active.email, { revision: review.revision, base: review.base }, next => {
    const series = next.catalogue.series.find(item => item.id === review.series);
    if (!series) throw problem('The working draft changed. Reload it and review the playlist again.', 409);
    try { validateEpisodePositions(series.episodes); } catch (error) { throw problem(error.message); }
    const existing = new Set(series.episodes.map(episode => episode.video));
    const blocked = hiddenVideoIds(next.config, next.catalogue);
    const append = review.candidates.filter(item => selected.has(item.video) && !existing.has(item.video) && !blocked.has(item.video));
    const first = nextEpisodeNumber(series.episodes, review.season);
    if (!append.length) throw problem('All selected videos are already in this series or unavailable.');
    if (series.episodes.length + append.length > episodeLimit || first + append.length - 1 > numberLimit) {
      throw problem('This selection exceeds the series episode limit or the remaining numbers in this season.');
    }
    series.episodes.push(...append.map(({ video, title }, index) => ({ video, title, season: review.season, number: first + index })));
    added = append.length;
  }, 'draft.playlist-import');
  return { ...saved, added };
}
