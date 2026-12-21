import test from 'node:test';
import assert from 'node:assert/strict';
import { normaliseConfig } from '../workers/admin-content.js';
import { curatedItems, homeLayout, homeRows } from '../assets/js/screen-home-layout.js';
import { heroTime, nextHeroBoundary, slideIsActive, verifiedTrailers } from '../assets/js/screen-hero.js';

const row = { id: 'row-new', title: 'Stories & films', items: [{ type: 'videos', id: 'abcdefghijk' }] };
const homepage = { order: ['row-new', 'popular'], hidden: ['popular', 'playlists'], rows: [row] };

test('home order, row data, visibility and legacy section flags round-trip together', () => {
  const old = normaliseConfig({ sections: { latest: { show: false } } });
  assert.equal(old.homepage, undefined);
  assert.deepEqual(homeLayout(undefined, old.sections), { order: homeRows.map(([id]) => id), rows: [], hidden: ['latest'] });
  const next = normaliseConfig({ homepage, sections: { popular: { title: 'Popular' } } });
  assert.deepEqual(next.homepage.order.slice(0, 2), homepage.order);
  assert.deepEqual(next.homepage.rows, homepage.rows);
  assert.deepEqual(next.sections.popular, { show: false, title: 'Popular' });
  assert.deepEqual(normaliseConfig(JSON.parse(JSON.stringify(next))), next);
});

test('home config rejects over-limit, malformed, and duplicate row data', () => {
  const rows = Array.from({ length: 12 }, (_, index) => ({ ...row, id: 'row-' + index }));
  const items = Array.from({ length: 30 }, (_, index) => ({ type: 'videos', id: String(index).padStart(11, '0') }));
  assert.equal(homeLayout({ rows, order: [], hidden: [] }).rows.length, 12);
  assert.equal(homeLayout({ ...homepage, rows: [{ ...row, items }] }).rows[0].items.length, 30);
  for (const bad of [
    { ...homepage, order: ['missing'] }, { ...homepage, hidden: ['popular', 'popular'] },
    { ...homepage, rows: [{ ...row, title: 'a'.repeat(61) }] },
    { ...homepage, rows: [{ ...row, title: 'line\nbreak' }] },
    { ...homepage, rows: [{ ...row, items: [row.items[0], row.items[0]] }] },
    { ...homepage, rows: [{ ...row, items: [{ type: 'constructor', id: 'abcdefghijk' }] }] },
    { ...homepage, rows: [{ ...row, items: [...items, { type: 'series', id: 'one' }] }] },
    { ...homepage, rows: [...rows, row] },
  ]) assert.throws(() => normaliseConfig({ homepage: bad }));
});

test('curated rows preserve curated order and omit missing or filtered items', () => {
  const real = { id: 'abcdefghijk', title: 'Available' };
  const series = { id: 'one', title: 'Published series' };
  const curated = { items: [{ type: 'videos', id: '12345678901' },
    { type: 'series', id: 'one' }, ...row.items, { type: 'playlists', id: '12345678901' }] };
  assert.deepEqual(curatedItems(curated, {
    videos: new Map([[real.id, real]]), series: new Map([[series.id, series]]), playlists: new Map(),
  }), [{ type: 'series', item: series }, { type: 'videos', item: real }]);
});

test('hero schedule validates real times and respects exact IST boundaries and legacy dates', () => {
  const slide = { title: 'Scheduled', startsAt: '2027-02-28T23:59', endsAt: '2027-03-01T00:00', trailer: 'abcdefghijk' };
  const config = normaliseConfig({ slides: [slide], overrides: { abcdefghijk: slide } });
  assert.deepEqual(normaliseConfig(JSON.parse(JSON.stringify(config))), config);
  const start = Date.parse('2027-02-28T18:29:00Z');
  assert.equal(heroTime(slide.startsAt), start);
  assert.equal(heroTime('2027-02-29T10:00'), null);
  assert.equal(heroTime('2027-02-28T24:00'), null);
  assert.equal(nextHeroBoundary(config, start - 1), start);
  assert.equal(nextHeroBoundary(config, start), start + 60_000);
  assert.equal(nextHeroBoundary(config, start + 60_000), Infinity);
  assert.equal(slideIsActive(slide, start - 1, '2027-02-28'), false);
  assert.equal(slideIsActive(slide, start, '2027-02-28'), true);
  assert.equal(slideIsActive(slide, start + 60_000, '2027-03-01'), false);
  assert.equal(slideIsActive({ from: '2027-02-01', to: '2027-02-28' }, start, '2027-02-28'), true);
  assert.equal(slideIsActive({ from: '2027-02-01', to: '2027-02-28' }, start, '2027-03-01'), false);
  assert.throws(() => normaliseConfig({ slides: [{ ...slide, endsAt: slide.startsAt }] }));
  assert.throws(() => normaliseConfig({ slides: [{ ...slide, trailer: 'https://youtu.be/abcdefghijk' }] }));
});

test('hero playback falls back when an upload is missing verification or not embeddable', () => {
  const sample = [
    { id: 'abcdefghijk', embeddable: true, embedVerified: true },
    { id: '12345678901', embeddable: false, embedVerified: true },
    { id: '12345678902', embeddable: true },
  ];
  assert.deepEqual([...verifiedTrailers(sample)], [['abcdefghijk', sample[0]]]);
  assert.equal(verifiedTrailers(null).size, 0);
});
