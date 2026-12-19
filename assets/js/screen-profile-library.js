const videoId = /^[\w-]{11}$/;
const playlistId = /^[\w-]{10,100}$/;
const seriesId = /^[a-z0-9-]{1,80}$/;
const tombstoneLifetime = 30 * 86400_000;
const limits = { saved: 60, history: 24, watched: 120, removed: 240 };
export const emptyProfileLibrary = () => ({ saved: [], history: [], watched: [], removed: [] });

function cleanEntry(entry, list, now) {
  if (!entry || typeof entry.id !== 'string') return null;
  const field = entry.field;
  const video = field === 'videos' && videoId.test(entry.id);
  const saved = field === 'playlists' && playlistId.test(entry.id) || field === 'series' && seriesId.test(entry.id);
  const group = list === 'removed' ? entry.list : list;
  if (!Object.hasOwn(limits, group) || group === 'removed' || (!video && !(group === 'saved' && saved))) return null;
  const updatedAt = Number.isSafeInteger(entry.updatedAt) && entry.updatedAt > 0 ? Math.min(entry.updatedAt, now) : null;
  if (list === 'removed') {
    if (updatedAt === null || now - updatedAt >= tombstoneLifetime) return null;
    return { list: group, id: entry.id, field, updatedAt };
  }
  if (typeof entry.title !== 'string' || !entry.title.trim()) return null;
  const output = {
    id: entry.id, field, title: entry.title.trim().slice(0, 220), channel: String(entry.channel || '').slice(0, 100),
    embeddable: entry.embeddable !== false, updatedAt: updatedAt ?? now,
  };
  if (list === 'history') {
    if (!Number.isFinite(entry.position) || !Number.isFinite(entry.duration) || entry.duration < 1 ||
        entry.duration > 86400 || entry.position < 0 || entry.position >= entry.duration) return null;
    output.position = Math.floor(entry.position);
    output.duration = Math.floor(entry.duration);
  }
  return output;
}

export const entryKey = entry => `${entry.field}:${entry.id}`;
const deletionKey = entry => `${entry.list}:${entryKey(entry)}`;

export function cleanProfileLibrary(input, now = Date.now()) {
  const clean = emptyProfileLibrary();
  for (const list of Object.keys(clean)) {
    const values = Array.isArray(input?.[list]) ? input[list].slice(0, limits[list] * 2) : [];
    const unique = new Map();
    for (const item of values) {
      const entry = cleanEntry(item, list, now);
      if (!entry) continue;
      const key = list === 'removed' ? deletionKey(entry) : entryKey(entry);
      if (!unique.has(key) || unique.get(key).updatedAt <= entry.updatedAt) unique.set(key, entry);
    }
    clean[list] = [...unique.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limits[list]);
  }
  for (const list of ['saved', 'history', 'watched']) {
    const removed = new Map(clean.removed.filter(entry => entry.list === list).map(entry => [entryKey(entry), entry.updatedAt]));
    clean[list] = clean[list].filter(entry => (removed.get(entryKey(entry)) ?? -1) < entry.updatedAt);
  }
  const watched = new Map(clean.watched.map(entry => [entry.id, entry.updatedAt]));
  clean.history = clean.history.filter(entry => (watched.get(entry.id) ?? -1) < entry.updatedAt);
  return clean;
}

export function mergeProfileLibrary(current, incoming, now = Date.now()) {
  const previous = cleanProfileLibrary(current, now);
  const change = cleanProfileLibrary(incoming, now);
  const merged = emptyProfileLibrary();
  for (const list of Object.keys(merged)) merged[list] = [...previous[list], ...change[list]];
  // Preserve every live tombstone within the cap. A full set cannot safely accept
  // new removals until it has space or a more recent re-add supersedes one.
  const removals = new Map();
  for (const entry of merged.removed) {
    const key = deletionKey(entry);
    if (!removals.has(key) || removals.get(key).updatedAt < entry.updatedAt) removals.set(key, entry);
  }
  for (const [key, entry] of removals) {
    if (merged[entry.list].some(item => entryKey(item) === entryKey(entry) && item.updatedAt > entry.updatedAt)) removals.delete(key);
  }
  if (removals.size > limits.removed) throw new RangeError('The library is busy. Try again shortly.');
  merged.removed = [...removals.values()];
  for (const list of ['saved', 'history', 'watched']) merged[list].sort((a, b) => b.updatedAt - a.updatedAt);
  return cleanProfileLibrary(merged, now);
}

export function addLibraryEntry(state, list, entry, now = Date.now()) {
  return mergeProfileLibrary(state, { [list]: [{ ...entry, updatedAt: now }] }, now);
}

export function removeLibraryEntry(state, list, entry, now = Date.now()) {
  return mergeProfileLibrary(state, { removed: [{ list, id: entry.id, field: entry.field, updatedAt: now }] }, now);
}

export function profileChanges(baseline, current) {
  const patch = emptyProfileLibrary();
  for (const list of Object.keys(patch)) {
    const key = list === 'removed' ? deletionKey : entryKey;
    const before = new Map((baseline?.[list] ?? []).map(entry => [key(entry), entry.updatedAt]));
    patch[list] = (current?.[list] ?? []).filter(entry => entry.updatedAt > (before.get(key(entry)) ?? -1));
  }
  return patch;
}
