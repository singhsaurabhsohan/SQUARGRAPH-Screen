import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { findTitles, isNewRelease, searchEntries, searchFilters } from '../assets/js/screen-discovery.js';
import { searchHistory, searchHistoryKey } from '../assets/js/screen-search-history.js';
import { catalogueTeasers, releaseTime, upcomingTeasers } from '../assets/js/screen-schedule.js';
import { verifiedPreview } from '../assets/js/screen-preview.js';
import { library } from '../assets/js/screen-library.js';
import { cleanLibrary } from '../workers/viewer.js';

const film = { id: 'abcdefghijk', title: 'Café under the stars', duration: 290, published: '2025-08-01T00:00:00Z' };
const second = { id: 'ABCDEFGHIJK', title: 'The coast', duration: 1200, published: '2026-08-01T00:00:00Z' };
const hidden = { id: 'private0012', title: 'Hidden video' };
const recent = { videos: [film, second, hidden], playlists: [{ id: 'PLabcdefghijk', title: 'Coast collection' }] };
const data = {
  series: [
    { id: 'coastal-series', title: 'Coastal series', genre: 'Travel', episodes: [{ video: second.id, season: 1, number: 1 }] },
    { id: 'unpublished', title: 'Unpublished series', published: false, episodes: [{ video: film.id }] },
  ],
  titles: [
    { id: film.id, title: film.title, genre: 'Documentary', tags: ['Night Sky'] },
    { id: 'archive0001', title: 'Outside the recent upload feed', published: true },
  ],
};

test('search covers recent uploads, published series and episodes, and playable catalogue playlists', () => {
  const entries = searchEntries(recent, { hiddenVideos: [hidden.id] }, data);
  assert.deepEqual(entries.map(entry => entry.type), ['video', 'episode', 'series', 'playlist']);
  assert.deepEqual(findTitles(entries, 'cafe', {}).map(entry => entry.item.id), [film.id]);
  assert.deepEqual(findTitles(entries, 'night sky', {}).map(entry => entry.item.id), [film.id]);
  assert.deepEqual(findTitles(entries, 'coastal', { type: 'episode' }).map(entry => entry.item.id), [second.id]);
  assert.deepEqual(findTitles(entries, 'coast', { genre: 'travel', year: '2026', duration: 'long' }).map(entry => entry.item.id), [second.id]);
  assert.deepEqual(findTitles(entries, '', { genre: 'travel', duration: 'short' }), []);
  assert.deepEqual(findTitles(entries, 'hidden', {}), []);
  assert.deepEqual(findTitles(entries, 'unpublished', {}), []);
  assert.deepEqual(findTitles(entries, 'outside', {}), []);
  assert.deepEqual(searchFilters(entries).genre, [['documentary', 'Documentary'], ['travel', 'Travel']]);
  assert.deepEqual(searchFilters(entries).year, [['2026', '2026'], ['2025', '2025']]);
});

test('missing metadata and repeated values do not produce invented options or one-value filters', () => {
  const entries = searchEntries({ videos: [film, { ...second, duration: 50, published: film.published }] }, {}, {});
  assert.deepEqual(searchFilters(entries), {});
  assert.deepEqual(searchFilters(searchEntries({ videos: [film, second] }, {}, { titles: [
    { ...film, genre: 'Travel' }, { ...second, genre: ' travel ' },
  ] })).genre, undefined);
  assert.equal(searchEntries({ videos: [film] }, {}, {})[0].genre, '');
});

test('New only covers the previous fourteen days and excludes future or unknown dates', () => {
  const now = Date.parse('2026-12-15T00:00:00Z');
  assert.equal(isNewRelease('2026-12-01T00:00:00Z', now), false);
  assert.equal(isNewRelease('2026-12-01T00:00:01Z', now), true);
  assert.equal(isNewRelease('2026-12-15T00:00:00Z', now), true);
  assert.equal(isNewRelease('2026-12-15T00:00:01Z', now), false);
  assert.equal(isNewRelease('unknown', now), false);
});

test('recent searches expire at thirty days, deduplicate, cap at eight and are removable', () => {
  let now = Date.UTC(2026, 0, 1);
  const values = new Map();
  const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
  const recent = searchHistory(storage, () => now);
  for (let i = 0; i < 10; i++) recent.remember(`query ${i}`);
  recent.remember('  Query 7   ');
  assert.deepEqual(recent.recent(), ['Query 7', 'query 9', 'query 8', 'query 6', 'query 5', 'query 4', 'query 3', 'query 2']);
  recent.remember(''); // Empty submissions do not change history.
  assert.equal(recent.recent().length, 8);
  now += 30 * 86400_000 - 1;
  assert.equal(recent.recent().length, 8);
  now++;
  assert.deepEqual(recent.recent(), []);
  assert.equal(values.has(searchHistoryKey), false);
  recent.remember('local');
  recent.clear();
  assert.equal(values.has(searchHistoryKey), false);
  assert.doesNotThrow(() => searchHistory({ getItem() { throw new Error('blocked'); } }).remember('query'));
});

test('new search data cannot appear in library.snapshot or the D1-normalized library', () => {
  const queries = ['a private search'];
  const values = new Map();
  const recent = searchHistory({ getItem: key => values.get(key), setItem: (key, item) => values.set(key, item) });
  recent.remember(queries[0]);
  assert.deepEqual(recent.recent(), queries);
  assert.deepEqual([...values.keys()], [searchHistoryKey]);
  assert.deepEqual(library.snapshot(), { saved: [], history: [] });
  assert.deepEqual(cleanLibrary({ ...library.snapshot(), recentSearches: queries }), { saved: [], history: [] });
});

test('scheduled teasers expire at the release instant and invalid dates never appear', async () => {
  const releaseAt = '2028-02-29T18:30+05:30';
  const now = Date.parse('2028-02-29T13:00:00Z');
  assert.equal(releaseTime(releaseAt), now);
  assert.equal(releaseTime('2028-02-29T13:00:00.123Z'), now + 123);
  const invalid = ['2027-02-29T12:00Z', '2028-04-31T12:00Z', '2028-02-29T24:00Z', '2028-02-29T10:60Z',
    '2028-02-29T10:30', '2028-02-29', '2028-02-29T10:30+14:01', 'unknown'];
  const records = invalid.map(releaseAt => ({ title: 'Invalid', releaseAt }));
  records.push({ title: 'Scheduled test title', releaseAt, cover: 'javascript:alert(1)', video: film.id });
  assert.ok(invalid.every(value => Number.isNaN(releaseTime(value))));
  assert.deepEqual(catalogueTeasers(records), [{ title: 'Scheduled test title', releaseAt, cover: '', description: '' }]);
  assert.equal(upcomingTeasers(records, now - 1).length, 1);
  assert.equal(upcomingTeasers(records, now).length, 0);
  assert.equal(upcomingTeasers(records, now + 1).length, 0);
  const shipped = JSON.parse(await readFile(new URL('../assets/data/catalogue.json', import.meta.url), 'utf8'));
  assert.deepEqual(shipped.upcoming, []);
});

test('previews only choose IDs verified by the existing YouTube feed', () => {
  const videos = [film, { ...second, embeddable: true, embedVerified: true }];
  assert.equal(verifiedPreview(videos, film.id), undefined);
  assert.equal(verifiedPreview(videos, 'javascript:', film.id, second.id), second.id);
  assert.equal(verifiedPreview([{ ...second, embeddable: false, embedVerified: true }], second.id), undefined);
});
