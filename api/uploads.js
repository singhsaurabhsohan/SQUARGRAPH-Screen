const channels = require('../assets/data/youtube-channels.json');
const youtube = 'https://www.youtube.com';
const channelIdPattern = /^UC[\w-]{22}$/;
const videoIdPattern = /^[\w-]{11}$/;
const playlistIdPattern = /^[\w-]{10,100}$/;
const lastGood = new Map();
const maxItems = 15;

function plainText(value) {
  const text = typeof value === 'string' ? value : value?.content ?? value?.simpleText ?? value?.runs?.map(run => run.text).join('');
  return typeof text === 'string' ? text.trim() : '';
}

function imageUrl(sources) {
  const candidates = Array.isArray(sources) ? sources : Object.values(sources ?? {});
  const source = candidates.find(item => (item.width ?? 0) >= 160) ?? candidates.at(-1);
  try {
    const url = new URL(source?.url, youtube);
    if (url.protocol === 'https:' && ['i.ytimg.com', 'i9.ytimg.com', 'yt3.googleusercontent.com', 'yt3.ggpht.com'].includes(url.hostname)) return url.href;
  } catch {}
  return null;
}

function readInitialData(html) {
  const payload = html.match(/(?:var ytInitialData|window\["ytInitialData"\])\s*=\s*(\{[\s\S]+?\});\s*<\/script>/)?.[1];
  return payload ? JSON.parse(payload) : null;
}

function visit(value, inspect) {
  if (!value || typeof value !== 'object') return;
  inspect(value);
  Object.values(value).forEach(child => visit(child, inspect));
}

function readProfile(data) {
  const metadata = data?.metadata?.channelMetadataRenderer;
  if (!metadata) return null;
  const legacy = data?.header?.c4TabbedHeaderRenderer;
  const header = data?.header?.pageHeaderRenderer?.content?.pageHeaderViewModel;
  const sources = metadata.avatar?.thumbnails ?? legacy?.avatar?.thumbnails
    ?? header?.image?.decoratedAvatarViewModel?.avatar?.avatarViewModel?.image?.sources;
  const handle = metadata.vanityChannelUrl?.match(/\/@([^/?#]+)/)?.[1];
  return {
    name: plainText(metadata.title),
    description: plainText(metadata.description),
    avatar: imageUrl(sources),
    handle: handle ? `@${handle}` : null,
  };
}

function publicUrl(value) {
  if (typeof value !== 'string' || (!/^https:\/\//i.test(value) && !value.startsWith('/redirect?'))) return null;
  try {
    let url = new URL(value, youtube);
    if (url.hostname === 'www.youtube.com' && url.pathname === '/redirect') {
      url = new URL(url.searchParams.get('q') ?? url.searchParams.get('url'));
    }
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port) return url.href;
  } catch {}
  return null;
}

function readAbout(html, expectedId) {
  const data = readInitialData(html);
  const metadata = data?.metadata?.channelMetadataRenderer;
  if (metadata?.externalId !== expectedId) return null;
  const links = new Map();
  let description = plainText(metadata.description);
  function collect(title, value) {
    const url = value && publicUrl(value);
    if (url && title && links.size < 12) links.set(url, { title, url });
  }
  visit(data, ({ aboutChannelViewModel: about, channelExternalLinkViewModel: link, channelAboutFullMetadataRenderer: legacy }) => {
    if (about?.description) description = plainText(about.description);
    if (link) {
      const target = link.link?.commandRuns?.[0]?.onTap?.innertubeCommand?.urlEndpoint?.url ?? plainText(link.link);
      collect(plainText(link.title), target);
    }
    for (const entry of legacy?.primaryLinks ?? []) {
      collect(plainText(entry.title), entry.navigationEndpoint?.urlEndpoint?.url);
    }
  });
  return { description, links: [...links.values()] };
}

async function fetchYouTube(url, accept, { allowMissing = false } = {}) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(5500),
    headers: { Accept: accept, 'Accept-Language': 'en-US,en;q=0.8' },
  });
  if (!response.ok && !(allowMissing && response.status === 404)) {
    throw new Error(`YouTube responded with ${response.status}`);
  }
  return response;
}

function decodeXml(value = '') {
  const special = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return value.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);/gi, (entity, code) => {
    if (!code.startsWith('#')) return special[code] ?? entity;
    const point = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : Number(code.slice(1));
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : entity;
  });
}

function readFeed(xml, channelId) {
  if (!/<feed\b/.test(xml) || !xml.includes(`<yt:channelId>${channelId}</yt:channelId>`)) {
    throw new Error('YouTube returned an unexpected feed');
  }
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].slice(0, maxItems).flatMap(([, entry]) => {
    const id = entry.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)?.[1];
    const title = entry.match(/<title>([\s\S]*?)<\/title>/)?.[1];
    const description = entry.match(/<media:description>([\s\S]*?)<\/media:description>/)?.[1];
    const published = entry.match(/<published>([^<]+)<\/published>/)?.[1];
    const views = entry.match(/<media:statistics\s+views="(\d+)"/)?.[1];
    if (!videoIdPattern.test(id ?? '') || !title) return [];
    return [{ id, title: decodeXml(title), description: decodeXml(description), published, views: views === undefined ? null : Number(views), embeddable: true }];
  });
}

function readChannelPage(html) {
  const data = readInitialData(html);
  const id = data?.metadata?.channelMetadataRenderer?.externalId
    ?? html.match(/<meta\s+itemprop="channelId"\s+content="([\w-]+)"/)?.[1];
  if (!channelIdPattern.test(id ?? '')) throw new Error('YouTube did not identify the channel');
  const tabs = data?.contents?.twoColumnBrowseResultsRenderer?.tabs;
  const profile = readProfile(data);
  if (!Array.isArray(tabs)) return { id, profile, playlists: null, hasVideoTabs: null };

  const currentTab = tabs.find(tab => tab.tabRenderer?.selected)?.tabRenderer;
  const hasVideoTabs = tabs.some(({ tabRenderer }) => {
    const url = tabRenderer?.endpoint?.commandMetadata?.webCommandMetadata?.url;
    return /\/(videos|shorts|streams)(?:[/?#]|$)/.test(url ?? '')
      || ['Videos', 'Shorts', 'Live'].includes(tabRenderer?.title);
  });
  const playlists = new Map();
  function collect(value) {
    if (playlists.size >= maxItems) return;
    const tile = value.gridPlaylistRenderer ?? value.playlistRenderer;
    const lockup = value.lockupViewModel;
    const playlist = tile ? {
      id: tile.playlistId,
      title: plainText(tile.title),
      thumbnail: imageUrl(tile.thumbnail?.thumbnails ?? tile.thumbnailRenderer?.playlistVideoThumbnailRenderer?.thumbnail?.thumbnails),
    } : lockup?.contentType === 'LOCKUP_CONTENT_TYPE_PLAYLIST' ? {
      id: lockup.contentId,
      title: plainText(lockup.metadata?.lockupMetadataViewModel?.title),
      thumbnail: imageUrl(lockup.contentImage?.collectionThumbnailViewModel?.primaryThumbnail?.thumbnailViewModel?.image?.sources),
    } : null;
    if (playlistIdPattern.test(playlist?.id ?? '') && playlist.title) {
      playlists.set(playlist.id, playlist);
    }
  }
  if (currentTab?.title === 'Playlists') visit(currentTab.content, collect);
  return { id, profile, playlists: [...playlists.values()], hasVideoTabs };
}

async function publicData(channel) {
  const home = `${youtube}/channel/${channel.id}`;
  const feed = `${youtube}/feeds/videos.xml?channel_id=${channel.id}`;
  const [page, videos, about] = await Promise.all([
    fetchYouTube(`${home}/playlists`, 'text/html').then(r => r.text()).then(readChannelPage),
    fetchYouTube(feed, 'application/atom+xml', { allowMissing: true })
      .then(async response => response.status === 404 ? [] : readFeed(await response.text(), channel.id))
      .catch(() => null),
    fetchYouTube(`${home}/about`, 'text/html').then(r => r.text()).then(html => readAbout(html, channel.id)).catch(() => null),
  ]);
  if (page.id !== channel.id) throw new Error('YouTube returned a different channel');
  const profile = page.profile ? { ...page.profile, ...(about ?? {}) } : null;
  return { id: page.id, profile, playlists: page.playlists, videos: videos ?? (page.hasVideoTabs === false ? [] : null) };
}

function durationSeconds(value) {
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(value ?? '');
  if (!match) return undefined;
  const [, hours = 0, minutes = 0, seconds = 0] = match;
  const duration = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
  return Number.isSafeInteger(duration) && duration > 0 ? duration : undefined;
}

async function apiData(channel, key) {
  async function query(resource, params) {
    const url = new URL(`https://www.googleapis.com/youtube/v3/${resource}`);
    url.search = new URLSearchParams({ ...params, key }).toString();
    return (await fetchYouTube(url, 'application/json')).json();
  }
  const channelResponse = await query('channels', { part: 'snippet,contentDetails', id: channel.id });
  const source = channelResponse.items?.[0];
  const id = source?.id;
  const uploads = source?.contentDetails?.relatedPlaylists?.uploads;
  if (id !== channel.id || !playlistIdPattern.test(uploads ?? '')) throw new Error('YouTube did not identify the channel');
  const [videoResult, playlistResult, aboutResult] = await Promise.allSettled([
    query('playlistItems', { part: 'contentDetails', playlistId: uploads, maxResults: '50' }).then(async results => {
      const ids = (results.items ?? []).map(item => item.contentDetails?.videoId).filter(id => videoIdPattern.test(id ?? ''));
      if (!ids.length) return [];
      const info = await query('videos', { part: 'snippet,statistics,status,contentDetails', id: ids.join(',') });
      return (info.items ?? []).filter(item => item.status?.privacyStatus === 'public').map(item => ({
        id: item.id, title: item.snippet.title, description: item.snippet.description, published: item.snippet.publishedAt, thumbnail: imageUrl(item.snippet.thumbnails),
        views: item.statistics?.viewCount === undefined ? null : Number(item.statistics.viewCount),
        embeddable: item.status.embeddable,
        embedVerified: item.status.embeddable === true,
        duration: durationSeconds(item.contentDetails?.duration),
        tags: Array.isArray(item.snippet.tags) ? item.snippet.tags.slice(0, 20) : undefined,
      }));
    }),
    query('playlists', { part: 'snippet,contentDetails', channelId: id, maxResults: String(maxItems) }).then(results =>
      (results.items ?? []).map(item => ({ id: item.id, title: item.snippet.title, count: item.contentDetails?.itemCount, thumbnail: imageUrl(item.snippet.thumbnails) }))),
    fetchYouTube(`${youtube}/channel/${id}/about`, 'text/html').then(r => r.text()).then(html => readAbout(html, id)),
  ]);
  const profile = source.snippet ? {
    name: source.snippet.title,
    description: source.snippet.description,
    avatar: imageUrl(source.snippet.thumbnails),
    handle: source.snippet.customUrl?.startsWith('@') ? source.snippet.customUrl : null,
    links: aboutResult.status === 'fulfilled' ? aboutResult.value?.links : undefined,
  } : null;
  return {
    id, profile, videos: videoResult.status === 'fulfilled' ? videoResult.value : null,
    playlists: playlistResult.status === 'fulfilled' ? playlistResult.value : null,
  };
}

async function refresh(channel) {
  const key = process.env.YOUTUBE_API_KEY;
  const previous = lastGood.get(channel.slug);
  try {
    const data = await (key ? apiData(channel, key).catch(() => publicData(channel)) : publicData(channel));
    const usePrevious = previous && Date.now() - previous.storedAt < 3600_000;
    const result = {
      ...channel, ...data,
      profile: data.profile ?? (usePrevious ? previous.result.profile : null),
      videos: data.videos ?? (usePrevious ? previous.result.videos : null),
      playlists: data.playlists ?? (usePrevious ? previous.result.playlists : null),
      videosDelayed: data.videos === null,
      playlistsDelayed: data.playlists === null,
    };
    if (!result.videosDelayed && !result.playlistsDelayed) {
      lastGood.set(channel.slug, { result, storedAt: Date.now() });
    }
    return result;
  } catch {
    const data = previous && Date.now() - previous.storedAt < 3600_000 ? previous.result : channel;
    return { ...data, profile: data.profile ?? null, videos: data.videos ?? null, playlists: data.playlists ?? null, videosDelayed: true, playlistsDelayed: true };
  }
}

module.exports = async function handler(_request, response) {
  const results = await Promise.all(channels.map(refresh));
  const stale = results.some(channel => channel.videosDelayed || channel.playlistsDelayed);
  response.setHeader('Cache-Control', stale ? 'public, max-age=0, s-maxage=30' : 'public, max-age=0, s-maxage=300, stale-while-revalidate=300');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  return response.status(200).json({ channels: results });
};
