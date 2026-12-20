import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanProfileLibrary, mergeProfileLibrary, profileChanges } from '../assets/js/screen-profile-library.js';
import { ageRatings, permitsTitle } from '../assets/js/screen-age.js';
import { titleEntries } from '../assets/js/screen-catalogue.js';
import { startAt, shareTime } from '../assets/js/screen-playback.js';
import { normaliseCatalogue } from '../workers/admin.js';

const day = 86400_000;
const now = Date.UTC(2027, 1, 1);
const sample = { id: 'abcdefghijk', field: 'videos', title: 'Title', updatedAt: now - 1 };
const deletion = { id: sample.id, field: 'videos', list: 'saved', updatedAt: now };

test('removals last exactly 30 days and older devices cannot restore entries before expiry', () => {
  const current = { removed: [deletion] };
  assert.equal(cleanProfileLibrary(current, now + 30 * day - 1).removed.length, 1);
  assert.equal(cleanProfileLibrary(current, now + 30 * day).removed.length, 0);
  assert.deepEqual(mergeProfileLibrary(current, { saved: [sample] }, now).saved, []);
  assert.equal(mergeProfileLibrary(current, { saved: [{ ...sample, updatedAt: now + 1 }] }, now + 1).saved.length, 1);
  assert.equal(mergeProfileLibrary(current, { removed: [{ ...deletion, updatedAt: now - 2 }] }, now).removed[0].updatedAt, now);
});

test('library caps and sync deltas keep stale changes and search history out of storage', () => {
  const entries = Array.from({ length: 80 }, (_, index) => ({ ...sample, id: String(index).padStart(11, '0'), updatedAt: now - index }));
  const prior = cleanProfileLibrary({ saved: entries, recentSearches: ['private'] }, now);
  assert.equal(prior.saved.length, 60);
  assert.equal(Object.hasOwn(prior, 'recentSearches'), false);
  const next = mergeProfileLibrary(prior, { saved: [sample] }, now);
  assert.deepEqual(profileChanges(prior, next).saved.map(item => item.id), [sample.id]);
  const removals = Array.from({ length: 240 }, (_, index) => ({ ...deletion, id: String(index).padStart(11, '0') }));
  assert.throws(() => mergeProfileLibrary({ removed: removals }, { removed: [deletion] }, now), RangeError);
});

test('India ratings are owner-supplied, and unknown titles are restricted', () => {
  assert.deepEqual(ageRatings, ['U', 'UA 7+', 'UA 13+', 'UA 16+', 'A']);
  const catalogue = normaliseCatalogue({
    series: [{ title: 'Test series', rating: 'UA 7+', episodes: [{ video: sample.id, rating: 'A' }] }],
    titles: [{ id: 'qwertyuiopa', title: 'Test film', rating: 'U' }],
  });
  const { entries } = titleEntries({ videos: [
    { id: sample.id, title: sample.title, rating: 'U' },
    { id: 'zyxwvutsrqp', title: 'Unrated', rating: 'U' },
  ] }, {}, catalogue);
  assert.equal(entries.get(sample.id).rating, 'A');
  assert.equal(permitsTitle('UA 7+', entries.get(sample.id).rating), false);
  assert.equal(permitsTitle('UA 7+', entries.get('zyxwvutsrqp').rating), false);
  assert.equal(permitsTitle('U', entries.get('qwertyuiopa').rating), true);
  assert.equal(permitsTitle(null, null), true);
  assert.throws(() => normaliseCatalogue({ titles: [{ ...sample, rating: 'PG' }] }), /Invalid age rating/);
});

test('shared time accepts whole seconds only within a known duration', () => {
  assert.equal(startAt('0', 10), 0);
  assert.equal(startAt('9', 10), 9);
  for (const input of ['-1', '1.5', '1e0', '01', '10', 'NaN', '99999999999999999999']) {
    assert.equal(startAt(input, 10), null);
  }
  assert.equal(startAt('2', undefined), null);
  assert.equal(shareTime({ time: 9.8, duration: 10 }), 9);
  assert.equal(shareTime({ time: 11, duration: 10 }), null);
});
