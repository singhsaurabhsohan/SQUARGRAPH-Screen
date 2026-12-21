export const homeRows = [
  ['continue', 'Continue Watching'], ['latest', 'Latest'], ['series', 'Series'],
  ['popular', 'Most Watched'], ['playlists', 'Playlists'], ['my-list', 'My List'], ['coming-soon', 'Coming Soon'],
];

export const maxCustomRows = 12;
export const maxRowItems = 30;
export const rowItemPatterns = {
  videos: /^[\w-]{11}$/, series: /^[a-z0-9-]{1,80}$/, playlists: /^[\w-]{10,100}$/,
};
export const legacyRows = ['latest', 'popular', 'playlists'];

export function homeLayout(value, sections = {}) {
  if (value === undefined) {
    return { order: homeRows.map(([id]) => id), hidden: legacyRows.filter(id => sections[id]?.show === false), rows: [] };
  }
  if (!value || !Array.isArray(value.rows) || value.rows.length > maxCustomRows ||
      !Array.isArray(value.order) || !Array.isArray(value.hidden)) {
    throw new Error('Choose a valid homepage layout with up to 12 custom rows.');
  }
  const keys = new Set(homeRows.map(([id]) => id));
  const rows = value.rows.map(row => {
    const { id, title, items } = row ?? {};
    if (typeof id !== 'string' || !/^row-[a-z0-9-]{1,56}$/.test(id) || keys.has(id) ||
        typeof title !== 'string' || !title.trim() || title.trim().length > 60 || /[\x00-\x1f\x7f]/.test(title) ||
        !Array.isArray(items) || items.length > maxRowItems) {
      throw new Error('Custom rows need a unique ID, a plain-text title up to 60 characters, and up to 30 items.');
    }
    keys.add(id);
    const seen = new Set();
    return { id, title: title.trim(), items: items.map(item => {
      const { type, id: itemId } = item ?? {};
      const ref = type + ':' + itemId;
      if (!Object.hasOwn(rowItemPatterns, type) || typeof itemId !== 'string' || !rowItemPatterns[type].test(itemId) || seen.has(ref)) {
        throw new Error('Choose valid, distinct videos, series, or playlists for each custom row.');
      }
      seen.add(ref);
      return { type, id: itemId };
    }) };
  });
  if ([value.order, value.hidden].some(list => list.length > keys.size ||
      list.some(id => !keys.has(id)) || new Set(list).size !== list.length)) {
    throw new Error('Homepage order and visibility must reference distinct rows.');
  }
  return {
    order: [...new Set([...value.order, ...keys])],
    hidden: [...value.hidden],
    rows,
  };
}

export function curatedItems(row, sources) {
  return row.items.flatMap(({ type, id }) => {
    const item = sources[type]?.get(id);
    return item ? [{ type, item }] : [];
  });
}
