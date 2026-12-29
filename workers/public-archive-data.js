import editorial from '../assets/data/editorial.json' with { type: 'json' };
import library from '../assets/data/library.json' with { type: 'json' };

// These three archived notes carry the studio credit on the public site.
const studioNotes = new Set(['field-note-001', 'field-note-002', 'field-note-003']);
function published(entries) {
  return JSON.stringify(entries.map(entry => {
    if (!studioNotes.has(entry.id)) return entry;
    const publicEntry = { ...entry, author: 'SQUARGRAPH™' };
    delete publicEntry.role;
    return publicEntry;
  }));
}

const archives = new Map([
  ['/assets/data/editorial.json', published(editorial)],
  ['/assets/data/library.json', published(library)],
]);

export function publicArchiveData(request, pathname) {
  const body = archives.get(pathname);
  if (!body) return null;
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  return new Response(request.method === 'HEAD' ? null : body, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
