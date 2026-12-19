import { json, fail } from './admin.js';
import { titleEntries } from '../assets/js/screen-catalogue.js';
import { activeProfile } from './viewer-profiles.js';
import { permitsTitle } from '../assets/js/screen-age.js';

const titleKey = /^(?:[\w-]{11}|series:[a-z0-9-]{1,80})$/;
const vartaChannel = 'UCwUs6lYQBYzfP1yheQXip4A';
const uploadFeed = 'https://squargraph-screen.vercel.app/api/uploads';

function unavailableTable(error) {
  return /no such table:\s*(?:main\.)?viewer_(?:votes|vote_totals|vote_limits|profiles)\b/i.test(error?.message ?? '');
}

function countResponse(row) {
  return { ...(row?.thumbs_up > 0 ? { up: row.thumbs_up } : {}), ...(row?.thumbs_down > 0 ? { down: row.thumbs_down } : {}) };
}

async function catalogueTitle(request, env, id) {
  async function asset(path) {
    const response = await env.ASSETS.fetch(new Request(new URL(path, request.url)));
    if (!response.ok) throw new Error('Unavailable');
    return response.json();
  }
  let config, catalogue;
  try {
    [config, catalogue] = await Promise.all([asset('/assets/data/covers.json'), asset('/assets/data/catalogue.json')]);
  } catch { return { unavailable: true }; }
  const local = titleEntries(null, config, catalogue);
  if (local.blocked.has(id)) return {};
  if (local.entries.has(id)) return { title: local.entries.get(id) };
  if (id.startsWith('series:')) return {};
  try {
    const response = await fetch(uploadFeed, { signal: AbortSignal.timeout(8000), cf: { cacheEverything: true, cacheTtl: 300 } });
    if (!response.ok) throw new Error('Unavailable');
    const { channels } = await response.json();
    const source = channels?.find(item => item.id === vartaChannel);
    return source?.videos ? { title: titleEntries(source, config, catalogue).entries.get(id), unavailable: Boolean(source.videosDelayed) } : { unavailable: true };
  } catch { return { unavailable: true }; }
}

export async function handleRatings(request, env, viewer, now) {
  const url = new URL(request.url);
  const id = url.searchParams.get('id') ?? '';
  const mine = url.searchParams.get('mine') === '1';
  if (!titleKey.test(id)) return fail('Invalid title.');
  if (!env.VIEWERS) return json({ available: false });
  try {
    if (request.method === 'GET') {
      if (mine) {
        if (!viewer) return fail('Sign in required', 401);
        const row = await env.VIEWERS.prepare('SELECT vote FROM viewer_votes WHERE user_id = ? AND title_key = ?').bind(viewer.u, id).first();
        return json({ available: true, vote: row?.vote ?? null });
      }
      const key = new Request(new URL(`/api/me/ratings?id=${encodeURIComponent(id)}`, url.origin));
      const cache = globalThis.caches?.default;
      const cached = await cache?.match(key).catch(() => null);
      if (cached) return cached;
      const row = await env.VIEWERS.prepare('SELECT thumbs_up, thumbs_down FROM viewer_vote_totals WHERE title_key = ?').bind(id).first();
      const response = json({ available: true, ...countResponse(row) }, 200, { 'Cache-Control': 'public, max-age=60' });
      await cache?.put(key, response.clone()).catch(() => {});
      return response;
    }
    if (request.method !== 'POST') return fail('Not found', 404);
    if (!viewer) return fail('Sign in required', 401);
    const body = await request.json().catch(() => null);
    if (!body || ![1, -1, null].includes(body.vote)) return fail('Invalid rating.');
    const profile = await activeProfile(request, env, viewer.u);
    if (!profile) return fail('Open your viewer account before rating.', 409);
    const minute = Math.floor(now / 60);
    const allowed = await env.VIEWERS.prepare(`INSERT INTO viewer_vote_limits (user_id, minute, attempts) VALUES (?, ?, 1)
      ON CONFLICT(user_id) DO UPDATE SET minute = excluded.minute, attempts = CASE WHEN minute = excluded.minute THEN attempts + 1 ELSE 1 END
      WHERE minute <> excluded.minute OR attempts < 12 RETURNING attempts`).bind(viewer.u, minute).first();
    if (!allowed) return fail('Too many ratings. Try again shortly.', 429);
    if (body.vote !== null) {
      const resolved = await catalogueTitle(request, env, id);
      if (!resolved.title) return resolved.unavailable ? fail('Ratings are temporarily unavailable. Try again shortly.', 503) : fail('Title not found.', 404);
      if (!permitsTitle(profile.age_limit, resolved.title.rating)) return fail('This title is restricted for this profile.', 403);
      await env.VIEWERS.prepare(`INSERT INTO viewer_votes (user_id, title_key, vote) VALUES (?, ?, ?)
        ON CONFLICT(user_id, title_key) DO UPDATE SET vote = excluded.vote WHERE vote <> excluded.vote`).bind(viewer.u, id, body.vote).run();
    } else {
      await env.VIEWERS.prepare('DELETE FROM viewer_votes WHERE user_id = ? AND title_key = ?').bind(viewer.u, id).run();
    }
    const row = await env.VIEWERS.prepare('SELECT thumbs_up, thumbs_down FROM viewer_vote_totals WHERE title_key = ?').bind(id).first();
    return json({ available: true, vote: body.vote, ...countResponse(row) });
  } catch (error) {
    if (unavailableTable(error) && request.method === 'GET') return json({ available: false });
    throw error;
  }
}
