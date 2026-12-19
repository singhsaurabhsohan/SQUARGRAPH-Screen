import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { titleEntries, relatedTitles, watchRanks } from '../assets/js/screen-catalogue.js';
import uploadFeed from '../api/uploads.js';

const film = { id: 'abcdefghijk', title: 'Film', published: '2025-09-01', views: 45, tags: ['History', 'Archives'] };
const second = { id: 'zyxwvutsrqp', title: 'Second', views: 0, tags: ['Archives', 'History'] };
const third = { id: 'ABCD1234567', title: 'Third', views: null, tags: ['History'] };

test('hidden titles stay unavailable regardless of their source', () => {
  const source = { videos: [film, second, third] };
  const conf = { hiddenVideos: [film.id] };
  const catalogue = {
    titles: [{ ...film, genre: 'Drama' }, { ...second, published: false }],
    series: [{ id: 'show', title: 'A show', episodes: [{ video: film.id, title: film.title }, { video: third.id, title: third.title }] }],
  };
  const { entries, videos } = titleEntries(source, conf, catalogue);
  assert.equal(entries.has(film.id), false);
  assert.equal(entries.has(second.id), false);
  assert.deepEqual(videos.map(item => item.id), [third.id]);
  assert.deepEqual(entries.get('series:show').episodes.map(episode => episode.video), [third.id]);
});

test('recommendations require two shared tags or genre plus a shared tag', () => {
  const tagsOnly = { ...second, type: 'video' };
  const genreOnly = { ...third, tags: ['new tag'], genre: 'Drama' };
  const tagOnly = { ...third, id: 'only-one-tag' };
  const genreAndTag = { id: 'genre-and-tag', tags: ['history'], genre: ' drama ' };
  const entries = new Map([tagsOnly, genreOnly, tagOnly, genreAndTag].map(item => [item.id, item]));
  assert.deepEqual(relatedTitles({ ...film, genre: 'Drama' }, entries).map(item => item.id), [tagsOnly.id, genreAndTag.id]);
  assert.deepEqual(relatedTitles(film, new Map([[tagOnly.id, tagOnly]])), []);
});

test('Most Watched numbers actual counts, including zero, and keeps an unranked fallback', () => {
  assert.deepEqual(watchRanks([third, second, film]).map(({ id, rank }) => [id, rank]), [[film.id, 1], [second.id, 2]]);
  assert.deepEqual(watchRanks([third]), [third]);
});

test('feed uses the existing video batch for tags, duration, counts and verified embedding', async t => {
  const channelId = 'UCwUs6lYQBYzfP1yheQXip4A';
  const uploadsId = 'UUwUs6lYQBYzfP1yheQXip4A';
  const originalKey = process.env.YOUTUBE_API_KEY;
  process.env.YOUTUBE_API_KEY = 'test';
  t.after(() => {
    if (originalKey === undefined) delete process.env.YOUTUBE_API_KEY;
    else process.env.YOUTUBE_API_KEY = originalKey;
  });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async value => {
    const url = new URL(value);
    requests.push(url);
    switch (url.pathname.split('/').at(-1)) {
      case 'channels': return Response.json({ items: [{ id: channelId, snippet: {}, contentDetails: { relatedPlaylists: { uploads: uploadsId } } }] });
      case 'playlistItems': return Response.json({ items: [{ contentDetails: { videoId: film.id } }, { contentDetails: { videoId: second.id } }] });
      case 'playlists': return Response.json({ items: [] });
      case 'videos': return Response.json({ items: [
        { id: film.id, snippet: film, contentDetails: { duration: 'PT1H2M3S' }, statistics: { viewCount: '0' }, status: { privacyStatus: 'public', embeddable: true } },
        { id: second.id, snippet: second, contentDetails: { duration: 'PT' }, status: { privacyStatus: 'public', embeddable: false } },
      ] });
      default: return new Response('');
    }
  });
  const response = { setHeader() {}, status() { return this; }, json(value) { return value; } };
  const result = await uploadFeed({}, response);
  const [video, unembeddable] = result.channels[0].videos;
  assert.equal(video.duration, 3723);
  assert.equal(video.views, 0);
  assert.deepEqual(video.tags, film.tags);
  assert.equal(video.embedVerified, true);
  assert.equal(unembeddable.embedVerified, false);
  assert.equal(unembeddable.duration, undefined);
  assert.equal(unembeddable.views, null);
  assert.equal(requests.filter(url => url.pathname.endsWith('/videos')).length, 1);
});

test('title pages are noindex and excluded from the sitemap', async () => {
  const get = path => readFile(new URL(path, import.meta.url), 'utf8');
  assert.match(await get('../title/index.html'), /name="robots" content="noindex"/);
  assert.match(await get('../_headers'), /\/title\/\*\s+X-Robots-Tag: noindex/);
  assert.doesNotMatch(await get('../sitemap.xml'), /\/title\//);
});
