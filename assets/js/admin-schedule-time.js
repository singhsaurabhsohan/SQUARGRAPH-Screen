const minute = 60;
const day = 86400;
export const earliestSchedule = 10 * minute;
export const latestSchedule = 60 * day;

export function scheduledTime(value, now) {
  if (!Number.isSafeInteger(value) || value < now + earliestSchedule || value > now + latestSchedule) return null;
  return value;
}

// datetime-local in Publishing is explicitly an IST wall time.
export function fromIst(value) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value ?? '')) return null;
  const instant = Date.parse(value + ':00+05:30');
  if (!Number.isFinite(instant)) return null;
  const roundTrip = new Date(instant + 19800000).toISOString().slice(0, 16);
  return roundTrip === value ? instant / 1000 : null;
}
