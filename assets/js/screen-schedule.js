const dateTime = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-](\d{2}):(\d{2}))$/;
const coverPath = /^\/assets\/covers\/[\w.-]+\.(?:webp|jpg|png)$/;

export function releaseTime(value) {
  const match = typeof value === 'string' && dateTime.exec(value);
  if (!match) return NaN;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] = [
    ...match.slice(1, 7), ...match.slice(8, 10),
  ].map(part => Number(part ?? 0));
  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 ||
      day > new Date(Date.UTC(year, month, 0)).getUTCDate() || hour > 23 || minute > 59 ||
      second > 59 || offsetHour > 14 || offsetMinute > 59 || (offsetHour === 14 && offsetMinute !== 0)) return NaN;
  return Date.parse(value);
}

export function catalogueTeasers(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 30).flatMap(item => {
    const title = typeof item?.title === 'string' ? item.title.trim().slice(0, 120) : '';
    if (!title || !Number.isFinite(releaseTime(item.releaseAt))) return [];
    const description = typeof item.description === 'string' ? item.description.trim().slice(0, 280) : '';
    const cover = typeof item.cover === 'string' && coverPath.test(item.cover) ? item.cover : '';
    return [{ title, releaseAt: item.releaseAt, description, cover }];
  });
}

export function upcomingTeasers(value, now = Date.now()) {
  return catalogueTeasers(value).map(item => ({ ...item, timestamp: releaseTime(item.releaseAt) }))
    .filter(item => item.timestamp > now).sort((a, b) => a.timestamp - b.timestamp);
}
