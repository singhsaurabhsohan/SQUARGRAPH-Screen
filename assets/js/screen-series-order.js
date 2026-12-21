export const seasonLimit = 50;
export const numberLimit = 999;
export const episodeLimit = 200;

export function validSeason(value) {
  return Number.isInteger(value) && value >= 1 && value <= seasonLimit;
}

export function validateEpisodePositions(episodes) {
  if (episodes.length > episodeLimit) throw new Error('A series can have up to 200 episodes.');
  const positions = new Set();
  for (const { season, number } of episodes) {
    if (!validSeason(season) || !Number.isInteger(number) || number < 1 || number > numberLimit) {
      throw new Error('Use whole numbers from 1 to 50 for seasons and 1 to 999 for episodes.');
    }
    const position = `${season}:${number}`;
    if (positions.has(position)) throw new Error(`Season ${season} has two episodes numbered ${number}.`);
    positions.add(position);
  }
}

export function seriesSeasons(episodes, emptySeasons = []) {
  const groups = new Map(emptySeasons.map(season => [season, []]));
  for (const episode of episodes) {
    if (!groups.has(episode.season)) groups.set(episode.season, []);
    groups.get(episode.season).push(episode);
  }
  return [...groups].sort(([a], [b]) => a - b).map(([season, entries]) => ({
    season, entries: entries.sort((a, b) => a.number - b.number),
  }));
}

export function nextEpisodeNumber(episodes, season) {
  return 1 + Math.max(0, ...episodes.filter(episode => episode.season === season).map(episode => episode.number));
}

// Keep the occupied season or episode numbers while changing their display order.
export function reorderEntries(entries, from, to, numberOf) {
  const numbers = entries.map(numberOf);
  const ordered = [...entries];
  ordered.splice(to, 0, ...ordered.splice(from, 1));
  return ordered.map((entry, index) => [entry, numbers[index]]);
}
