import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../workers/screen.js';
import editorial from '../assets/data/editorial.json' with { type: 'json' };
import library from '../assets/data/library.json' with { type: 'json' };

const studioIds = new Set(['field-note-001', 'field-note-002', 'field-note-003']);
const archives = { editorial, library };
const env = { ASSETS: { fetch() { throw new Error('An archive route reached the raw asset binding'); } } };

test('public archive responses preserve studio credits and retain the rest of the catalogue', async () => {
  for (const [name, entries] of Object.entries(archives)) {
    const request = new Request('https://watch.squargraph.com/assets/data/' + name + '.json');
    const response = await worker.fetch(request, env);
    assert.equal(response.status, 200);
    const expected = entries.map(entry => {
      if (!studioIds.has(entry.id)) return entry;
      const { role, ...publicEntry } = entry;
      return { ...publicEntry, author: 'SQUARGRAPH™' };
    });
    assert.deepEqual(await response.json(), expected);
  }
});

test('archive HEAD responses and method checks use the public route', async () => {
  const url = 'https://watch.squargraph.com/assets/data/editorial.json';
  const head = await worker.fetch(new Request(url, { method: 'HEAD' }), env);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  const refused = await worker.fetch(new Request(url, { method: 'POST' }), env);
  assert.equal(refused.status, 405);
  assert.equal(refused.headers.get('Allow'), 'GET, HEAD');
});
