import { legacyRows } from '../assets/js/screen-home-layout.js';
import { verifiedTrailers } from '../assets/js/screen-hero.js';
import { validateEpisodePositions } from '../assets/js/screen-series-order.js';
import { uploadFeed } from './analytics-catalogue.js';
import { auditEntry, previewSessionId, writeAudit } from './admin-access.js';
import { localCover, normaliseCatalogue, normaliseConfig } from './admin-content.js';
import { BRANCH, gh, gitSha } from './admin-github.js';
import {
  draftStatus, digest, nowSeconds, problem, publishingReady, revision, saveDraft, snapshot, stageArtwork, stagePath,
} from './admin-drafts.js';
import { publish } from './admin-release.js';
import { reviewPlaylist, savePlaylist } from './admin-playlists.js';
import { scheduleStatus, updateSchedule } from './admin-scheduling.js';

export { publishingReady, purgeDrafts } from './admin-drafts.js';

const privateHeaders = {
  'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow',
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
};
const json = (data, status = 200) => Response.json(data, { status, headers: privateHeaders });
const plain = (text, status = 200) => new Response(text, { status, headers: { ...privateHeaders, 'Content-Type': 'text/plain; charset=utf-8' } });

export const artworkUrl = path => '/api/admin/staged-artwork/' + path.split('/').at(-1);

async function readBody(request, max) {
  if (Number(request.headers.get('Content-Length')) > max || !request.body) throw problem('Request exceeds the size limit.', 413);
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > max) {
        await reader.cancel();
        throw problem('Request exceeds the size limit.', 413);
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

async function inputJson(request) {
  const body = await readBody(request, 530_000);
  try {
    const data = JSON.parse(new TextDecoder().decode(body));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data;
  } catch { throw problem('Invalid draft request.'); }
}

async function approve(env, active, id) {
  const db = env.VIEWERS;
  const row = await revision(db, id);
  if (!row) throw problem('Draft revision unavailable.', 404);
  const now = nowSeconds();
  const session = await previewSessionId(env, active.token);
  const record = await auditEntry(env, active.email, 'draft.approve', { kind: 'draft', value: id }, 'completed');
  const result = await db.batch([
    db.prepare(`UPDATE admin_draft_revisions SET approved_at = ? WHERE id = ? AND approved_at IS NULL
      AND EXISTS (SELECT 1 FROM admin_publishing_state WHERE current_draft = ? AND active_publish IS NULL)
      AND EXISTS (SELECT 1 FROM admin_preview_receipts WHERE revision = ? AND session = ?
        AND digest = admin_draft_revisions.digest AND expires_at > ?)
      AND NOT EXISTS (
        SELECT 1 FROM admin_draft_artwork AS ref
        WHERE ref.revision = ? AND NOT EXISTS (SELECT 1 FROM admin_staged_artwork WHERE path = ref.path)
      ) RETURNING id`).bind(now, id, id, id, session, now, id),
    writeAudit(db, record, 'change'),
  ]);
  if (!result[0].results.length) throw problem('Open the current revision preview in this session before approving it.', 409);
  return { approved: true };
}

async function stagedListing(env) {
  const [live, staged] = await Promise.all([
    gh(env, `contents/assets/covers?ref=${BRANCH}`).catch(error => { if (error.status === 404) return []; throw error; }),
    env.VIEWERS.prepare(`SELECT path, length(data) AS size FROM admin_staged_artwork WHERE expires_at > ? OR EXISTS (
      SELECT 1 FROM admin_draft_artwork AS ref JOIN admin_draft_revisions AS draft ON draft.id = ref.revision
      WHERE ref.path = admin_staged_artwork.path AND draft.approved_at IS NOT NULL
    )`).bind(nowSeconds()).all(),
  ]);
  const covers = live.filter(file => file.type === 'file' && localCover.test('/' + file.path))
    .map(file => ({ path: '/' + file.path, size: file.size }));
  const paths = new Set(covers.map(file => file.path));
  return { covers: [...staged.results.filter(row => !paths.has(row.path)).map(row => ({ ...row, staged: true })), ...covers] };
}

async function stagedImage(db, path) {
  if (!stagePath.test(path)) return plain('Not found.', 404);
  const row = await db.prepare(`SELECT data FROM admin_staged_artwork WHERE path = ? AND (expires_at > ? OR EXISTS (
    SELECT 1 FROM admin_draft_artwork AS ref JOIN admin_draft_revisions AS draft ON draft.id = ref.revision
    WHERE ref.path = admin_staged_artwork.path AND draft.approved_at IS NOT NULL
  ))`).bind(path, nowSeconds()).first();
  if (!row) return plain('Artwork unavailable.', 404);
  return new Response(new Uint8Array(row.data), { headers: { ...privateHeaders, 'Content-Type': 'image/webp' } });
}

async function archivedImage(env, id, filename) {
  const path = '/assets/covers/' + filename;
  const row = await revision(env.VIEWERS, id);
  if (!row || !localCover.test(path) || await digest(row.content) !== row.digest) return plain('Not found.', 404);
  const image = JSON.parse(row.content).archivedArt?.find(item => item.path === path);
  if (!image || !gitSha.test(image.sha)) return plain('Not found.', 404);
  const blob = await gh(env, 'git/blobs/' + image.sha);
  if (blob.encoding !== 'base64' || typeof blob.content !== 'string' || blob.size > 2 * 1024 * 1024) return plain('Artwork unavailable.', 404);
  const bytes = Uint8Array.from(atob(blob.content.replace(/\s/g, '')), char => char.charCodeAt(0));
  const mime = path.endsWith('.webp') ? 'image/webp' : path.endsWith('.png') ? 'image/png' : 'image/jpeg';
  return new Response(bytes, { headers: { ...privateHeaders, 'Content-Type': mime } });
}

async function removeArtwork(env, active, input) {
  const path = input.path;
  if (typeof path !== 'string' || !localCover.test(path)) throw problem('Invalid artwork path.');
  if (input.staged !== true) {
    return saveDraft(env, active.email, input, next => {
      next.removals = [...new Set([...next.removals, path])];
      next.extras = next.extras.filter(item => item !== path);
    });
  }
  const db = env.VIEWERS;
  const record = await auditEntry(env, active.email, 'artwork.discard', { kind: 'cover', value: path }, 'completed');
  const result = await db.batch([
    db.prepare(`DELETE FROM admin_staged_artwork WHERE path = ? AND NOT EXISTS (
      SELECT 1 FROM admin_draft_artwork WHERE path = ?
    ) RETURNING path`).bind(path, path),
    writeAudit(db, record, 'change'),
  ]);
  if (!result[0].results.length) throw problem('This staged cover is unavailable or in use by a saved revision.', 409);
  return { ok: true };
}

function trailerIds(config) {
  return new Set([...(config?.slides ?? []), ...Object.values(config?.overrides ?? {})]
    .map(slide => slide.trailer).filter(Boolean));
}

async function verifyNewTrailers(previous, config, origin) {
  const existing = trailerIds(previous);
  const newIds = [...trailerIds(config)].filter(id => !existing.has(id));
  if (!newIds.length) return;
  let channel;
  try {
    const response = await fetch(uploadFeed, { headers: { Origin: origin }, signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error();
    const feed = await response.json();
    channel = feed.channels?.find(item => item.id === 'UCwUs6lYQBYzfP1yheQXip4A');
    if (!Array.isArray(channel?.videos) || channel.videosDelayed) throw new Error();
  } catch {
    throw problem('The VARTA feed is temporarily unavailable. Try saving again shortly.', 503);
  }
  const available = verifiedTrailers(channel.videos);
  if (newIds.some(id => !available.has(id))) {
    throw problem('Choose a recent VARTA upload that the YouTube feed confirms can be embedded.');
  }
}

export async function handlePublishing(request, env, active, route, url) {
  try {
    if (!await publishingReady(env) || !active.ready) return json({ error: 'Apply migration 0004 to enable draft publishing.' }, 503);
    if (request.method === 'GET' && route === 'drafts/schedule') return json(await scheduleStatus(env.VIEWERS));
    if (request.method === 'POST' && (route === 'drafts/schedule/pause' || route === 'drafts/schedule/cancel')) {
      return json(await updateSchedule(env, active.email, route.slice('drafts/'.length), await inputJson(request)));
    }
    if (!env.GITHUB_TOKEN) return json({ error: 'Configure GITHUB_TOKEN with repository Contents read and write.' }, 503);
    if (request.method === 'GET') {
      if (route === 'drafts') return json(await draftStatus(env));
      if (route === 'covers' && url.searchParams.has('staged')) return json(await stagedListing(env));
      if (route.startsWith('staged-artwork/')) return stagedImage(env.VIEWERS, '/assets/covers/' + route.slice(15));
      if (route.startsWith('archived-artwork/')) {
        const [, id, file, extra] = route.split('/');
        if (extra !== undefined) return plain('Not found.', 404);
        return await archivedImage(env, id, file);
      }
    }
    if (route === 'covers' && request.method === 'POST') {
      if (request.headers.get('Content-Type') !== 'image/webp') throw problem('Choose a valid WebP image.');
      const bytes = await readBody(request, 1024 * 1024);
      return json(await stageArtwork(env, active.email, bytes.buffer), 201);
    }
    if (route === 'covers' && request.method === 'DELETE') return json(await removeArtwork(env, active, await inputJson(request)));
    if (request.method === 'PUT' && (route === 'config' || route === 'catalogue')) {
      const input = await inputJson(request);
      if (!input.content || typeof input.content !== 'object' || Array.isArray(input.content)) throw problem('Invalid draft content.');
      return json(await saveDraft(env, active.email, input, async next => {
        if (route === 'catalogue') {
          if (Array.isArray(input.content.series)) {
            try {
              for (const series of input.content.series) {
                if (Array.isArray(series?.episodes)) validateEpisodePositions(series.episodes.map(episode => ({
                  season: episode?.season === undefined ? 1 : episode.season,
                  number: episode?.number === undefined ? 1 : episode.number,
                })));
              }
            } catch (error) { throw problem(error.message); }
          }
          next.catalogue = { ...next.catalogue, ...input.content };
          return;
        }
        const candidate = { ...input.content };
        if (candidate.homepage === undefined && next.config.homepage) {
          const hidden = new Set(next.config.homepage.hidden);
          for (const row of legacyRows) {
            if (candidate.sections?.[row]?.show === true) hidden.delete(row);
            if (candidate.sections?.[row]?.show === false) hidden.add(row);
          }
          candidate.homepage = { ...next.config.homepage, hidden: [...hidden] };
        }
        let config;
        try { config = normaliseConfig(candidate); } catch (error) { throw problem(error.message); }
        await verifyNewTrailers(next.config, config, url.origin);
        next.config = config;
      }));
    }
    if (request.method === 'POST' && route.startsWith('drafts/')) {
      const input = await inputJson(request);
      if (route === 'drafts/playlist-review') return json(await reviewPlaylist(env, active, input, url.origin));
      if (route === 'drafts/playlist-import') return json(await savePlaylist(env, active, input));
      if (route === 'drafts/schedule') {
        return json(await updateSchedule(env, active.email, route.slice('drafts/'.length), input));
      }
      if (route === 'drafts/approve') return json(await approve(env, active, input.revision));
      if (route === 'drafts/publish') return json(await publish(env, active.email, input));
      if (route === 'drafts/recover') return json(await publish(env, active.email, input, true));
      if (route === 'drafts/rebase') return json(await saveDraft(env, active.email, { ...input, rebase: true }, () => {}));
      if (route === 'drafts/include-artwork') {
        if (!stagePath.test(input.path ?? '')) throw problem('Invalid staged artwork.');
        return json(await saveDraft(env, active.email, input, next => {
          next.extras = [...new Set([...next.extras, input.path])];
        }));
      }
      if (route === 'drafts/restore') {
        if (!gitSha.test(input.target ?? '')) throw problem('Choose a historical commit.');
        return json(await saveDraft(env, active.email, input, async next => {
          Object.assign(next, await snapshot(env, input.target), { historical: input.target });
        }, 'draft.restore'));
      }
    }
    return plain('Not found.', 404);
  } catch (error) {
    if (error.exposed) return json({ error: error.message }, error.status);
    if ([401, 403, 404, 422].includes(error.status)) {
      return json({ error: 'GitHub denied publishing access. Check GITHUB_TOKEN Contents read/write permissions and the main branch rules. Your draft is preserved.' }, 502);
    }
    return json({ error: 'Publishing is temporarily unavailable. Your draft is preserved. Try again shortly.' }, 503);
  }
}

function previewContent(row) {
  const raw = JSON.parse(row.content);
  const media = new Map(raw.artwork.map(image => [image.path, artworkUrl(image.path)]));
  for (const image of raw.archivedArt ?? []) {
    media.set(image.path, `/api/admin/archived-artwork/${row.id}/${image.path.split('/').at(-1)}`);
  }
  const safe = { config: normaliseConfig(raw.config), catalogue: normaliseCatalogue(raw.catalogue), revision: row.id };
  for (const item of [...Object.values(safe.config.overrides), ...safe.config.slides, ...safe.catalogue.series,
    ...safe.catalogue.titles, ...safe.catalogue.upcoming]) {
    if (media.has(item.cover)) item.cover = media.get(item.cover);
  }
  return JSON.stringify(safe).replaceAll('&', '\\u0026').replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
}

const previewPages = new Map([
  ['/admin/preview/', '/'], ['/admin/preview/title/', '/title/'], ['/admin/preview/series/', '/series/'],
]);

export async function handleDraftPreview(request, env, active) {
  if (active.role !== 'owner') return plain('Owner sign-in required.', active.role ? 403 : 401);
  if (request.method !== 'GET') return plain('Method not allowed.', 405);
  const url = new URL(request.url);
  const page = previewPages.get(url.pathname);
  if (!page || !await publishingReady(env)) return plain('Preview unavailable.', 404);
  const db = env.VIEWERS;
  const row = await revision(db, url.searchParams.get('revision'));
  if (!row || await digest(row.content) !== row.digest) return plain('Draft revision unavailable.', 404);
  const [asset, session] = await Promise.all([
    env.ASSETS.fetch(new Request(new URL(page, url.origin))), previewSessionId(env, active.token),
  ]);
  if (!asset.ok) return plain('Preview is temporarily unavailable.', 503);
  const marker = '<script type="module"';
  const template = await asset.text();
  if (!template.includes(marker)) return plain('Preview is temporarily unavailable.', 503);
  const payload = previewContent(row);
  const html = template.replace(marker, () => `<meta name="robots" content="noindex,nofollow"><script type="application/json" id="varta-draft-preview">${payload}</script>\n  ${marker}`)
    .replace(/<body([^>]*)>/, '<body$1 data-draft-preview>\n  <p class="screen-draft-banner">Private draft preview <a href="/admin/">Back to admin</a></p>');
  await db.prepare(`INSERT INTO admin_preview_receipts (revision, session, digest, expires_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (revision, session) DO UPDATE SET digest = excluded.digest, expires_at = excluded.expires_at`)
    .bind(row.id, session, row.digest, nowSeconds() + 86400).run();
  const headers = new Headers(asset.headers);
  for (const name of ['Content-Length', 'Content-Encoding', 'ETag', 'Last-Modified']) headers.delete(name);
  for (const [name, value] of Object.entries(privateHeaders)) headers.set(name, value);
  headers.set('Content-Type', 'text/html; charset=utf-8');
  return new Response(html, { headers });
}
