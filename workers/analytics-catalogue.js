import { hiddenVideoIds, titleEntries } from '../assets/js/screen-catalogue.js';

export const uploadFeed = 'https://squargraph-screen.vercel.app/api/uploads';
const vartaChannel = 'UCwUs6lYQBYzfP1yheQXip4A';
const pending = new Map();
const freshSeconds = 300;
const retrySeconds = 60;

async function readJson(response) {
  if (!response.ok) throw new Error('Public catalogue unavailable');
  return response.json();
}

async function refreshTitles(cache, key, env) {
  let titles = [];
  let maxAge = freshSeconds;
  try {
    const asset = path => env.ASSETS.fetch(new Request(new URL(path, key.url))).then(readJson);
    const [config, catalogue, feed] = await Promise.all([
      asset('/assets/data/covers.json'), asset('/assets/data/catalogue.json'),
      fetch(uploadFeed, {
        headers: { Origin: new URL(key.url).origin },
        signal: AbortSignal.timeout(4500),
      }).then(readJson).catch(() => null),
    ]);
    if (!config || !catalogue || typeof config !== 'object' || typeof catalogue !== 'object') throw new Error('Missing catalogue');
    const feedChannel = feed?.channels?.find(channel => channel.id === vartaChannel);
    if (!feedChannel || feedChannel.videosDelayed) maxAge = retrySeconds;
    const source = { videos: Array.isArray(feedChannel?.videos) ? feedChannel.videos : [] };
    const unavailable = new Set(source.videos.filter(video => video.embeddable === false).map(video => video.id));
    const hidden = hiddenVideoIds(config, catalogue);
    const { entries } = titleEntries(source, config, catalogue);
    titles = [...entries.values()].filter(item => item.type === 'video' && !hidden.has(item.id) &&
      !unavailable.has(item.id) && typeof item.title === 'string')
      .map(item => [item.id, item.title.slice(0, 220)]);
  } catch {
    maxAge = retrySeconds;
  }
  await cache.put(key, Response.json(titles, { headers: { 'Cache-Control': `public, max-age=${maxAge}` } }));
  return titles;
}

// Cache hits use only the cached public list. Coalesce misses in an isolate and
// cache empty/partial lists briefly during an outage.
export async function analyticsTitles(env, origin) {
  const cache = globalThis.caches?.default;
  if (!cache || !env.ASSETS) return new Map();
  const key = new Request(new URL('/_internal/analytics-titles-v1', origin));
  try {
    const cached = await cache.match(key);
    if (cached) return new Map(await cached.json());
    if (!pending.has(key.url)) {
      pending.set(key.url, refreshTitles(cache, key, env).finally(() => pending.delete(key.url)));
    }
    return new Map(await pending.get(key.url));
  } catch {
    return new Map();
  }
}
