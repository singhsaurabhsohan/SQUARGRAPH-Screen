export const searchHistoryKey = 'varta-recent-searches-v1';
const maxSearches = 8;
const ttl = 30 * 24 * 60 * 60 * 1000;

export function searchHistory(storage, now = () => Date.now()) {
  function clear() {
    try { storage?.removeItem(searchHistoryKey); } catch {}
  }

  function write(entries) {
    try { storage?.setItem(searchHistoryKey, JSON.stringify(entries)); } catch {}
  }

  function read() {
    try {
      const raw = storage?.getItem(searchHistoryKey);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      const time = now();
      const entries = Array.isArray(parsed) ? parsed.filter(item =>
        typeof item?.query === 'string' && item.query.trim() && item.query.length <= 100 &&
        Number.isFinite(item.at) && item.at <= time && time - item.at < ttl
      ).slice(0, maxSearches) : [];
      if (!entries.length) clear();
      else if (entries.length !== parsed.length) write(entries);
      return entries;
    } catch {
      clear();
      return [];
    }
  }

  return {
    recent: () => read().map(item => item.query),
    remember(value) {
      const query = value.trim().slice(0, 100);
      if (!query) return;
      const existing = read().filter(item => item.query.toLowerCase() !== query.toLowerCase());
      write([{ query, at: now() }, ...existing].slice(0, maxSearches));
    },
    clear,
  };
}
