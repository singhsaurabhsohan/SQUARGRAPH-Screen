import { instagramState, publishInstagram, socialConnections, socialFailure, socialUploaders } from './admin-social-providers.js';

import { directVideoLimit, largeVideoLimit } from '../assets/js/screen-social-limits.js';
import { checkYouTubeUpload, finishFacebookVideo, openUploadSession, sealUploadSession, sendUploadChunk,
  startChunkUpload } from './admin-social-chunks.js';

const day = 24 * 60 * 60;
const platforms = ['youtube', 'instagram', 'facebook'];
const jobId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const now = () => Math.floor(Date.now() / 1000);
const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
const fail = (error, status = 400) => json({ error }, status);

function postDetails(input) {
  const { id, bytes, title, captions, targets, visibility, madeForKids, fingerprint } = input || {};
  if (!jobId.test(id || '') || !Number.isInteger(bytes) || bytes < 12 || bytes > largeVideoLimit ||
      typeof title !== 'string' || !title.trim() || title.length > 100 || /[<>]/.test(title) ||
      !Array.isArray(targets) || !targets.length || targets.length > platforms.length ||
      new Set(targets).size !== targets.length || targets.some(target => !platforms.includes(target))) return null;
  if (bytes > directVideoLimit && (targets.includes('instagram') || !/^[a-f0-9]{64}$/.test(fingerprint || ''))) return null;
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
    ...(bytes > directVideoLimit ? { fingerprint } : {}),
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
  const { results } = await db.prepare(`SELECT j.id, j.created_at, j.bytes, json_extract(j.details, '$.title') AS title, json_extract(j.details, '$.fingerprint') AS fingerprint,
    t.platform, t.status, t.updated_at, t.link, t.note
    FROM (SELECT * FROM admin_social_posts WHERE created_at > ? ORDER BY created_at DESC, id LIMIT 20) j
    JOIN admin_social_targets t ON t.post_id = j.id
    ORDER BY j.created_at DESC, j.id, t.platform`).bind(now() - 30 * day).all();
  const jobs = new Map();
  for (const row of results) {
    if (!jobs.has(row.id)) jobs.set(row.id, { id: row.id, title: row.title, createdAt: row.created_at, bytes: row.bytes, fingerprint: row.fingerprint, targets: [] });
    jobs.get(row.id).targets.push({ platform: row.platform, status: row.status, link: row.link, note: row.note });
  }
  return [...jobs.values()];
}

async function createPost(request, db, connections) {
  const post = postDetails(await boundedBody(request));
  if (!post) return fail('Choose a supported MP4 up to 2 GB, enter a title, and check the selected platforms.');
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
  if (post.bytes > directVideoLimit) return fail('Use the resumable upload for this file.', 409);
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

const chunkContext = (id, platform) => id + ':' + platform;
const chunkView = ({ start, end }) => json({ start, end, status: 'transferring' });

async function largeTarget(db, id, platform) {
  const row = await db.prepare(`SELECT j.bytes, j.details, t.status, t.link, t.note, s.sealed,
    s.start_byte AS start, s.end_byte AS end, s.lease_until AS lease, s.probe
    FROM admin_social_posts j JOIN admin_social_targets t ON t.post_id = j.id
    LEFT JOIN admin_social_upload_sessions s ON s.post_id = t.post_id AND s.platform = t.platform
    WHERE j.id = ? AND t.platform = ? AND j.created_at > ? AND j.bytes > ?`)
    .bind(id, platform, now() - day, directVideoLimit).first();
  if (!row) return null;
  const details = JSON.parse(row.details);
  return { ...row, details: { ...details, caption: details.captions[platform] } };
}

function discardSession(db, id, platform) {
  return db.prepare('DELETE FROM admin_social_upload_sessions WHERE post_id = ? AND platform = ?')
    .bind(id, platform).run();
}

function setRange(db, id, platform, start, end, probe = 0) {
  return db.prepare(`UPDATE admin_social_upload_sessions SET start_byte = ?, end_byte = ?, lease_until = 0, probe = ?
    WHERE post_id = ? AND platform = ?`).bind(start, end, probe, id, platform).run();
}

async function finishLargeFacebook(env, id, target, session) {
  const db = env.VIEWERS;
  const claimed = await db.prepare(`UPDATE admin_social_targets SET status = 'finishing', updated_at = ?
    WHERE post_id = ? AND platform = 'facebook' AND status = 'transferring' RETURNING post_id`).bind(now(), id).first();
  if (!claimed) return fail('Facebook is already finishing this video. Refresh the result.', 409);
  let result;
  try { result = await finishFacebookVideo(env, session, target.details); }
  catch (error) { result = socialFailure(error); }
  await completeTarget(db, id, 'facebook', 'finishing', result);
  await discardSession(db, id, 'facebook');
  return json({ status: result.status, link: result.link ?? null, note: result.note ?? null });
}

function leaseChunk(db, id, platform, time, start) {
  return db.prepare(`UPDATE admin_social_upload_sessions SET lease_until = ?
    WHERE post_id = ? AND platform = ? AND lease_until <= ? AND start_byte = ? RETURNING post_id`)
    .bind(time + 180, id, platform, time, start).first();
}

async function updateChunkResult(env, id, platform, target, session, result) {
  const db = env.VIEWERS;
  if (result.receipt) {
    await completeTarget(db, id, platform, 'transferring', result.receipt);
    await discardSession(db, id, platform);
    return json({ status: 'submitted', link: result.receipt.link, note: result.receipt.note });
  }
  await setRange(db, id, platform, result.start, result.end);
  if (platform === 'facebook' && result.start === target.bytes) {
    return finishLargeFacebook(env, id, target, session);
  }
  return chunkView(result);
}

async function prepareChunk(request, env, id, platform, target) {
  const db = env.VIEWERS;
  const supplied = await boundedBody(request);
  if (supplied?.fingerprint !== target.details.fingerprint) return fail('Select the original video to resume this upload.', 409);
  if (['submitted', 'review'].includes(target.status)) {
    return json({ status: target.status, link: target.link, note: target.note });
  }
  const context = chunkContext(id, platform);
  if (target.status === 'transferring') {
    if (target.lease > now()) return fail('An upload request is still finishing. Try again shortly.', 409);
    if (!target.probe && !target.lease && target.start < target.bytes) return chunkView(target);
    if (!await leaseChunk(db, id, platform, now(), target.start)) return fail('An upload is already in progress.', 409);
    try {
      const session = await openUploadSession(env, target.sealed, context);
      if (platform === 'youtube') {
        const result = await checkYouTubeUpload(env, session, target.bytes);
        return await updateChunkResult(env, id, platform, target, session, result);
      }
      if (target.start === target.bytes) return await finishLargeFacebook(env, id, target, session);
      // Chunk transfer cannot publish a Page video. A fresh unpublished session is safe.
      await discardSession(db, id, platform);
      await completeTarget(db, id, platform, 'transferring', { status: 'failed',
        note: 'Facebook could not confirm the interrupted range. Retry to restart its unpublished upload.' });
      return fail('Facebook needs a fresh upload session. Retry the failed upload.', 409);
    } catch (error) {
      const result = socialFailure(error);
      await setRange(db, id, platform, target.start, target.end, 1);
      return fail(result.note, 503);
    }
  }
  const current = now();
  const claimed = await db.prepare(`UPDATE admin_social_targets SET status = 'uploading', updated_at = ?, note = NULL
    WHERE post_id = ? AND platform = ? AND status IN ('waiting', 'failed') RETURNING post_id`)
    .bind(current, id, platform).first();
  if (!claimed) return fail('This upload is already in progress. Refresh the result.', 409);
  try {
    const upload = await startChunkUpload(env, platform, target.details, target.bytes);
    const sealed = await sealUploadSession(env, upload.session, context);
    await db.batch([
      db.prepare(`INSERT OR REPLACE INTO admin_social_upload_sessions (post_id, platform, sealed, start_byte, end_byte)
        VALUES (?, ?, ?, ?, ?)`).bind(id, platform, sealed, upload.start, upload.end),
      db.prepare(`UPDATE admin_social_targets SET status = 'transferring', updated_at = ?
        WHERE post_id = ? AND platform = ? AND status = 'uploading'`).bind(current, id, platform),
    ]);
    return chunkView(upload);
  } catch (error) {
    const result = socialFailure(error);
    await completeTarget(db, id, platform, 'uploading', { status: 'failed', note: result.note });
    return fail(result.note, 502);
  }
}

async function transferChunk(request, env, id, platform, target) {
  const db = env.VIEWERS;
  const start = request.headers.get('X-VARTA-Offset');
  const count = target.end - target.start;
  if (target.status !== 'transferring' || target.probe || target.lease ||
      start !== String(target.start) || !count || request.headers.get('Content-Length') !== String(count)) {
    return fail('Refresh the resumable upload range first.', 409);
  }
  if (request.headers.get('X-VARTA-File') !== target.details.fingerprint ||
      request.headers.get('Content-Type') !== 'video/mp4') return fail('Select the original MP4 for this publication.');
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength !== count || (target.start === 0 &&
      (bytes.byteLength < 12 || String.fromCharCode(...new Uint8Array(bytes, 4, 4)) !== 'ftyp'))) return fail('The content is not the expected MP4 range.');
  if (!await leaseChunk(db, id, platform, now(), target.start)) return fail('An upload is already in progress.', 409);
  const context = chunkContext(id, platform);
  try {
    const session = await openUploadSession(env, target.sealed, context);
    const result = await sendUploadChunk(env, platform, session, bytes, target.start, target.bytes);
    if (!result.receipt && (result.start <= target.start || result.start > target.end)) {
      throw new Error('Destination did not acknowledge the requested byte range.');
    }
    return await updateChunkResult(env, id, platform, target, session, result);
  } catch (error) {
    const result = socialFailure(error);
    if (platform === 'youtube') {
      await setRange(db, id, platform, target.start, target.end, 1);
    } else {
      await discardSession(db, id, platform);
      await completeTarget(db, id, platform, 'transferring', { status: 'failed', note: result.note });
    }
    return fail(result.note, 502);
  }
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
  const [base, id, platform, extra] = route.split('/');
  if (base === 'social-publications' && jobId.test(id || '') && extra === undefined) {
    if (request.method === 'PUT' && platform === undefined) return sendVideo(request, env, id);
    if (['youtube', 'facebook'].includes(platform) && ['POST', 'PUT'].includes(request.method)) {
      if (!connections[platform]) return fail('This platform is not configured.', 409);
      const target = await largeTarget(db, id, platform);
      if (!target) return fail('This resumable upload could not be found or has expired.', 404);
      return request.method === 'POST' ? prepareChunk(request, env, id, platform, target) :
        transferChunk(request, env, id, platform, target);
    }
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
      await db.batch([
        db.prepare(`UPDATE admin_social_targets SET status = 'review', updated_at = ?,
          note = 'The resume window ended. Check the destination before starting another submission.'
          WHERE status = 'transferring' AND post_id IN (SELECT id FROM admin_social_posts WHERE created_at < ?)`)
          .bind(time, time - day),
        db.prepare(`DELETE FROM admin_social_upload_sessions WHERE post_id IN
          (SELECT id FROM admin_social_posts WHERE created_at < ?)`).bind(time - day),
        db.prepare('DELETE FROM admin_social_posts WHERE created_at < ?').bind(time - 30 * day),
      ]);
    }
  } catch {
    // A missing migration and temporary social or D1 errors do not block the existing site schedule.
  }
}
