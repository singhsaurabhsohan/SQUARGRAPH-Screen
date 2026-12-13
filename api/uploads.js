const channels = [
  { slug: 'axis-chronicle', name: 'AxisChronicle', handle: '@Axis.Chronicle', id: 'UCwUs6lYQBYzfP1yheQXip4A' },
  { slug: 'stargazing-lens', name: 'Stargazing Lens', handle: '@StargazingLens', id: 'UCDrnq0pGrWmOD9dsD9UwVBA' },
  { slug: 'verveaevum', name: 'Verveaevum', handle: '@theverveaevum', id: 'UCXbwAzVrTpQ8-w-YKnKs5ag' },
];
const youtube = 'https://www.youtube.com';
const channelIdPattern = /^UC[\w-]{22}$/;
const videoIdPattern = /^[\w-]{11}$/;
const playlistIdPattern = /^[\w-]{10,100}$/;
const lastGood = new Map();
const maxItems = 15;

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
    const published = entry.match(/<published>([^<]+)<\/published>/)?.[1];
    const views = entry.match(/<media:statistics\s+views="(\d+)"/)?.[1];
    if (!videoIdPattern.test(id ?? '') || !title) return [];
    return [{ id, title: decodeXml(title), published, views: views === undefined ? null : Number(views), embeddable: true }];
  });
}

function readChannelPage(html) {
  const payload = html.match(/(?:var ytInitialData|window\["ytInitialData"\])\s*=\s*(\{[\s\S]+?\});\s*<\/script>/)?.[1];
  const data = payload ? JSON.parse(payload) : null;
  const id = data?.metadata?.channelMetadataRenderer?.externalId
    ?? html.match(/<meta\s+itemprop="channelId"\s+content="([\w-]+)"/)?.[1];
  if (!channelIdPattern.test(id ?? '')) throw new Error('YouTube did not identify the channel');
  const tabs = data?.contents?.twoColumnBrowseResultsRenderer?.tabs;
  if (!Array.isArray(tabs)) return { id, playlists: null, hasVideoTabs: null };

  const currentTab = tabs.find(tab => tab.tabRenderer?.selected)?.tabRenderer;
  const hasVideoTabs = tabs.some(({ tabRenderer }) => {
    const url = tabRenderer?.endpoint?.commandMetadata?.webCommandMetadata?.url;
    return /\/(videos|shorts|streams)(?:[/?#]|$)/.test(url ?? '')
      || ['Videos', 'Shorts', 'Live'].includes(tabRenderer?.title);
  });
  const playlists = new Map();
  function collect(value) {
    if (!value || typeof value !== 'object' || playlists.size >= maxItems) return;
    const tile = value.gridPlaylistRenderer ?? value.playlistRenderer;
    const lockup = value.lockupViewModel;
    const playlist = tile ? {
      id: tile.playlistId,
      title: tile.title?.simpleText ?? tile.title?.runs?.map(run => run.text).join(''),
    } : lockup?.contentType === 'LOCKUP_CONTENT_TYPE_PLAYLIST' ? {
      id: lockup.contentId,
      title: lockup.metadata?.lockupMetadataViewModel?.title?.content,
    } : null;
    if (playlistIdPattern.test(playlist?.id ?? '') && typeof playlist.title === 'string') {
      playlists.set(playlist.id, playlist);
    }
    Object.values(value).forEach(collect);
  }
  if (currentTab?.title === 'Playlists') collect(currentTab.content);
  return { id, playlists: [...playlists.values()], hasVideoTabs };
}

async function publicData(channel) {
  const html = await (await fetchYouTube(`${youtube}/channel/${channel.id}/playlists`, 'text/html')).text();
  const { id, playlists, hasVideoTabs } = readChannelPage(html);
  if (id !== channel.id) throw new Error('YouTube returned a different channel');
  const feed = `${youtube}/feeds/videos.xml?channel_id=${id}`;
  const videos = await fetchYouTube(feed, 'application/atom+xml', { allowMissing: true })
    .then(async response => response.status === 404 ? [] : readFeed(await response.text(), id))
    .catch(() => hasVideoTabs === false ? [] : null);
  return { id, playlists, videos };
}

async function apiData(channel, key) {
  async function query(resource, params) {
    const url = new URL(`https://www.googleapis.com/youtube/v3/${resource}`);
    url.search = new URLSearchParams({ ...params, key }).toString();
    return (await fetchYouTube(url, 'application/json')).json();
  }
  const channelResponse = await query('channels', { part: 'contentDetails', id: channel.id });
  const source = channelResponse.items?.[0];
  const id = source?.id;
  const uploads = source?.contentDetails?.relatedPlaylists?.uploads;
  if (id !== channel.id || !playlistIdPattern.test(uploads ?? '')) throw new Error('YouTube did not identify the channel');
  const [videoResult, playlistResult] = await Promise.allSettled([
    query('playlistItems', { part: 'contentDetails', playlistId: uploads, maxResults: String(maxItems) }).then(async results => {
      const ids = (results.items ?? []).map(item => item.contentDetails?.videoId).filter(id => videoIdPattern.test(id ?? ''));
      if (!ids.length) return [];
      const info = await query('videos', { part: 'snippet,statistics,status', id: ids.join(',') });
      return (info.items ?? []).filter(item => item.status?.privacyStatus === 'public').map(item => ({
        id: item.id, title: item.snippet.title, published: item.snippet.publishedAt,
        views: item.statistics?.viewCount === undefined ? null : Number(item.statistics.viewCount),
        embeddable: item.status.embeddable,
      }));
    }),
    query('playlists', { part: 'snippet,contentDetails', channelId: id, maxResults: String(maxItems) }).then(results =>
      (results.items ?? []).map(item => ({ id: item.id, title: item.snippet.title, count: item.contentDetails?.itemCount }))),
  ]);
  return {
    id, videos: videoResult.status === 'fulfilled' ? videoResult.value : null,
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
    return { ...data, videos: data.videos ?? null, playlists: data.playlists ?? null, videosDelayed: true, playlistsDelayed: true };
  }
}

module.exports = async function handler(_request, response) {
  const results = await Promise.all(channels.map(refresh));
  const stale = results.some(channel => channel.videosDelayed || channel.playlistsDelayed);
  response.setHeader('Cache-Control', stale ? 'public, max-age=0, s-maxage=30' : 'public, max-age=0, s-maxage=300, stale-while-revalidate=300');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  return response.status(200).json({ channels: results });
};
