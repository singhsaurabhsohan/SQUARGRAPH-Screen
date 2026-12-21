const videoId = /^[\w-]{11}$/;

// A wall time entered in IST, compared against the browser's current instant.
export function heroTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  const instant = Date.parse(value + ':00+05:30');
  if (!Number.isFinite(instant)) return null;
  const local = new Date(instant + 330 * 60_000).toISOString().slice(0, 16);
  return local === value ? instant : null;
}

export function slideOptions(slide) {
  const result = {};
  for (const key of ['startsAt', 'endsAt']) {
    if (slide[key] == null || slide[key] === '') continue;
    if (heroTime(slide[key]) === null) throw new Error('Enter a valid hero display time in IST.');
    result[key] = slide[key];
  }
  if (result.startsAt && result.endsAt && result.startsAt >= result.endsAt) {
    throw new Error('The hero end time must be after its start time.');
  }
  if (slide.trailer != null && slide.trailer !== '') {
    if (typeof slide.trailer !== 'string' || !videoId.test(slide.trailer.trim())) {
      throw new Error('Hero trailers must be a VARTA YouTube video ID.');
    }
    result.trailer = slide.trailer.trim();
  }
  return result;
}

export function slideIsActive(slide, now, istDay) {
  if (slide.enabled === false || slide.hidden === true) return false;
  const start = heroTime(slide.startsAt);
  const end = heroTime(slide.endsAt);
  if (slide.startsAt ? start === null || now < start : slide.from && istDay < slide.from) return false;
  return slide.endsAt ? end !== null && now < end : !slide.to || istDay <= slide.to;
}

export function nextHeroBoundary(config, now) {
  let next = Infinity;
  for (const slide of [...(config?.slides ?? []), ...Object.values(config?.overrides ?? {})]) {
    for (const time of [heroTime(slide.startsAt), heroTime(slide.endsAt)]) {
      if (time !== null && time > now && time < next) next = time;
    }
  }
  return next;
}

export function verifiedTrailers(videos) {
  return new Map((Array.isArray(videos) ? videos : []).filter(video => videoId.test(video?.id ?? '') &&
    video.embedVerified === true && video.embeddable === true).map(video => [video.id, video]));
}
