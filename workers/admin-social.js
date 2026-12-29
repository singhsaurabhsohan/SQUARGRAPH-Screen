import { instagramState, publishInstagram, socialConnections, socialFailure, socialUploaders } from './admin-social-providers.js';

const maxBytes = 50 * 1024 * 1024;
const day = 24 * 60 * 60;
const platforms = ['youtube', 'instagram', 'facebook'];
const jobId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const now = () => Math.floor(Date.now() / 1000);
const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const fail = (error, status = 400) => json({ error }, status);

function postDetails(input) {
  const { id, bytes, title, captions, targets, visibility, madeForKids } = input || {};
  if (!jobId.test(id || '') || !Number.isInteger(bytes) || bytes < 12 || bytes > maxBytes ||
      typeof title !== 'string' || !title.trim() || title.length > 100 || /[<>]/.test(title) ||
      !Array.isArray(targets) || !targets.length || targets.length > platforms.length ||
      new Set(targets).size !== targets.length || targets.some(target => !platforms.includes(target))) return null;
  if (targets.includes('youtube') && (!['private', 'unlisted', 'public'].includes(visibility) || typeof madeForKids !== 'boolean')) return null;
  const cleanCaptions = {};
  for (const platform of platforms.filter(key => targets.includes(key))) {
    const caption = captions?.[platform] ?? '';
    if (typeof caption !== 'string' || (platform === 'instagram' && caption.length > 2200) ||
        (platform === 'youtube' && new TextEncoder().encode(caption).length > 5000) ||
        (platform === 'facebook' && caption.length > 5000)) return null;
    cleanCaptions[platform] = caption.trim();
  }
  return { id, bytes, details: {
    title: title.trim(), captions: cleanCaptions, visibility: visibility || 'private', madeForKids: madeForKids === true,
  } };
}

async function boundedBody(request) {
  if (!request.body) return null;
  const reader = request.body.getReader();
  let bytes = 0;
  const chunks = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 32 * 1024) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  try { return JSON.parse(await new Blob(chunks).text()); } catch { return null; }
}

async function history(db) {
  const { results } = await db.prepare(`SELECT j.id, j.created_at, j.bytes, json_extract(j.details, '$.title') AS title,
    t.platform, t.status, t.updated_at, t.link, t.note
    FROM (SELECT * FROM admin_social_posts WHERE created_at > ? ORDER BY created_at DESC, id LIMIT 12) j
    JOIN admin_social_targets t ON t.post_id = j.id
    ORDER BY j.created_at DESC, j.id, t.platform`).bind(now() - 30 * day).all();
  const jobs = new Map();
  for (const row of results) {
    if (!jobs.has(row.id)) jobs.set(row.id, { id: row.id, title: row.title, createdAt: row.created_at, targets: [] });
    jobs.get(row.id).targets.push({ platform: row.platform, status: row.status, link: row.link, note: row.note });
  }
  return [...jobs.values()];
}

async function createPost(request, db, connections) {
  const post = postDetails(await boundedBody(request));
  if (!post) return fail('Choose an MP4 up to 50 MiB, enter a title and check the platform details.');
  const targets = Object.keys(post.details.captions);
  if (targets.some(target => !connections[target])) return fail('Configure every selected platform first.', 409);
  const details = JSON.stringify(post.details);
  const time = now();
  const [job] = await db.batch([
    db.prepare(`INSERT INTO admin_social_posts (id, created_at, bytes, details)
      SELECT ?, ?, ?, ? WHERE (SELECT count(*) FROM admin_social_posts WHERE created_at >= ?) < 15
      ON CONFLICT (id) DO NOTHING RETURNING id`).bind(post.id, time, post.bytes, details, time - day),
    ...targets.map(platform => db.prepare(`INSERT OR IGNORE INTO admin_social_targets (post_id, platform, status, updated_at)
      SELECT id, ?, 'waiting', ? FROM admin_social_posts WHERE id = ? AND bytes = ? AND details = ?`)
      .bind(platform, time, post.id, post.bytes, details)),
  ]);
  if (!job.results.length) {
    const existing = await db.prepare('SELECT bytes, details FROM admin_social_posts WHERE id = ?').bind(post.id).first();
    if (!existing) return fail('The last 24 hours already have 15 social publications. Try again later.', 429);
    if (existing.bytes !== post.bytes || existing.details !== details) return fail('This publication already has different details.', 409);
  }
  return json({ id: post.id }, job.results.length ? 201 : 200);
}

async function mp4Stream(body) {
  const reader = body.getReader();
  const header = new Uint8Array(12);
  const chunks = [];
  let consumed = 0;
  while (consumed < header.length) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value.length) continue;
    chunks.push(value);
    const part = value.subarray(0, header.length - consumed);
    header.set(part, consumed);
    consumed += part.length;
  }
  if (consumed < 12 || String.fromCharCode(...header.subarray(4, 8)) !== 'ftyp') {
    await reader.cancel();
    return null;
  }
  return new ReadableStream({
    async pull(controller) {
      if (chunks.length) {
        controller.enqueue(chunks.shift());
        return;
      }
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}

function completeTarget(db, id, platform, expected, result) {
  return db.prepare(`UPDATE admin_social_targets SET status = ?, updated_at = ?, container_id = ?,
    remote_id = ?, link = ?, note = ? WHERE post_id = ? AND platform = ? AND status = ?`)
    .bind(result.status, now(), result.container_id ?? null, result.remote_id ?? null,
      result.link ?? null, result.note ?? null, id, platform, expected).run();
}

// A slow platform applies backpressure to the browser upload. Each branch has
// only a stream buffer, even when another destination drops out midway.
async function fanOut(source, targets, transfer) {
  if (targets.length === 1) {
    try { return [await transfer(targets[0], source)]; }
    finally { await source.cancel().catch(() => {}); }
  }
  const channels = targets.map(target => {
    let controller;
    const { readable, writable } = new TransformStream({ start(value) { controller = value; } });
    return { target, readable, writer: writable.getWriter(), controller, active: true };
  });
  const deliveries = channels.map(async channel => {
    try { return await transfer(channel.target, channel.readable); }
    finally {
      channel.active = false;
      // Unblock a write when platform setup failed before its stream was read.
      try { channel.controller.error(new Error('Upload branch finished.')); } catch {}
    }
  });
  const completed = Promise.allSettled(deliveries);
  const reader = source.getReader();
  try {
    while (channels.some(channel => channel.active)) {
      const { done, value } = await reader.read();
      if (done) break;
      await Promise.all(channels.filter(channel => channel.active).map(channel =>
        channel.writer.write(value).catch(() => { channel.active = false; })));
    }
    await Promise.all(channels.filter(channel => channel.active).map(channel => channel.writer.close().catch(() => {})));
  } catch (error) {
    for (const channel of channels.filter(item => item.active)) channel.controller.error(error);
  } finally {
    await reader.cancel().catch(() => {});
  }
  const outcomes = await completed;
  return outcomes.map(outcome => {
    if (outcome.status === 'rejected') throw outcome.reason;
    return outcome.value;
  });
}

async function sendVideo(request, env, id) {
  const db = env.VIEWERS;
  const post = await db.prepare('SELECT bytes, details FROM admin_social_posts WHERE id = ? AND created_at > ?')
    .bind(id, now() - day).first();
  if (!post) return fail('This upload could not be found or has expired.', 404);
  if (!request.body || request.headers.get('Content-Type') !== 'video/mp4' ||
      request.headers.get('Content-Length') !== String(post.bytes)) {
    return fail('Select the original MP4 for this publication.');
  }
  const details = JSON.parse(post.details);
  const connections = socialConnections(env);
  const enabled = Object.keys(details.captions).filter(platform => connections[platform]);
  if (!enabled.length) return fail('The selected platforms are not configured.', 409);
  const stream = await mp4Stream(request.body);
  if (!stream) return fail('The file is not an MP4 video.');
  const placeholders = enabled.map(() => '?').join(', ');
  const claimed = await db.prepare(`UPDATE admin_social_targets SET status = 'uploading', updated_at = ?, note = NULL
    WHERE post_id = ? AND platform IN (${placeholders}) AND status IN ('waiting', 'failed') RETURNING platform`)
    .bind(now(), id, ...enabled).all();
  if (!claimed.results.length) {
    await stream.cancel().catch(() => {});
    return fail('This video already has submissions or needs review.', 409);
  }
  const results = await fanOut(stream, claimed.results.map(row => row.platform), async (platform, body) => {
    let result;
    try {
      result = await socialUploaders[platform](env, { ...details, caption: details.captions[platform] }, body, post.bytes);
    } catch (error) {
      result = socialFailure(error);
    }
    await completeTarget(db, id, platform, 'uploading', result);
    return { platform, status: result.status, link: result.link ?? null, note: result.note ?? null };
  });
  return json({ targets: results });
}

export async function handleSocialPublishing(request, env, route) {
  const db = env.VIEWERS;
  const connections = socialConnections(env);
  if (route === 'social-publications' && request.method === 'GET') {
    try { return json({ ready: true, connections, jobs: await history(db) }); }
    catch { return json({ ready: false, connections, jobs: [] }); }
  }
  if (!db) return fail('Apply the social publishing migration first.', 503);
  if (route === 'social-publications' && request.method === 'POST') return createPost(request, db, connections);
  const [base, id, extra] = route.split('/');
  if (request.method === 'PUT' && base === 'social-publications' && jobId.test(id || '') && extra === undefined) {
    return sendVideo(request, env, id);
  }
  return fail('Not found.', 404);
}

export async function runSocialPublishing(env, time = now()) {
  const db = env.VIEWERS;
  if (!db) return;
  const canPublish = socialConnections(env).instagram;
  const hasCredentials = Object.values(socialConnections(env)).some(Boolean);
  if (!hasCredentials && time % day >= 300) return;
  try {
    const { results } = await db.prepare(`SELECT post_id, container_id, updated_at FROM admin_social_targets
      WHERE status = 'processing' AND platform = 'instagram' ORDER BY updated_at LIMIT 4`).all();
    for (const row of results) {
      if (row.updated_at < time - 60 * 60) {
        await completeTarget(db, row.post_id, 'instagram', 'processing',
          { status: 'failed', note: 'Instagram did not finish processing within an hour.' });
        continue;
      }
      if (!canPublish) continue;
      let state;
      try { state = await instagramState(env, row.container_id); } catch { continue; }
      if (['EXPIRED', 'ERROR'].includes(state)) {
        await completeTarget(db, row.post_id, 'instagram', 'processing',
          { status: 'failed', note: 'Instagram could not process this video. Check the Reel format before retrying.' });
        continue;
      }
      if (state !== 'FINISHED') continue;
      const claimed = await db.prepare(`UPDATE admin_social_targets SET status = 'finishing', updated_at = ?
        WHERE post_id = ? AND platform = 'instagram' AND status = 'processing' RETURNING post_id`).bind(time, row.post_id).first();
      if (!claimed) continue;
      let result;
      try { result = await publishInstagram(env, row.container_id); }
      catch (error) { result = socialFailure(error); }
      await completeTarget(db, row.post_id, 'instagram', 'finishing', result);
    }
    // Expire interrupted operations without resending to a platform that may have accepted them.
    await db.prepare(`UPDATE admin_social_targets SET status = 'review', updated_at = ?, container_id = NULL,
      note = 'Submission was interrupted. Check the platform before posting again.'
      WHERE status IN ('uploading', 'finishing') AND updated_at < ?`).bind(time, time - 20 * 60).run();
    if (time % day < 300) {
      await db.prepare('DELETE FROM admin_social_posts WHERE created_at < ?').bind(time - 30 * day).run();
    }
  } catch {
    // A missing migration and temporary social or D1 errors do not block the existing site schedule.
  }
}
