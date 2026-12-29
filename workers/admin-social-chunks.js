import { largeVideoChunk } from '../assets/js/screen-social-limits.js';
import { ProviderError, socialGraphVersion, startYouTubeUpload, youtubeAuthorization, youtubeReceipt,
  youtubeUploadAddress } from './admin-social-providers.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const metaId = /^\d{1,30}$/;

async function sessionKey(env) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode('varta-social-upload/v1:' + env.ADMIN_SECRET));
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

const base64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const unbase64 = value => Uint8Array.from(atob(value), char => char.charCodeAt(0));

export async function sealUploadSession(env, session, context) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(context) },
    await sessionKey(env), encoder.encode(JSON.stringify(session)));
  return base64(iv) + '.' + base64(data);
}

export async function openUploadSession(env, sealed, context) {
  const [iv, data] = sealed.split('.');
  const clear = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unbase64(iv), additionalData: encoder.encode(context) },
    await sessionKey(env), unbase64(data));
  return JSON.parse(decoder.decode(clear));
}

function facebookWindow(result, total) {
  const start = Number(result.start_offset);
  const end = Number(result.end_offset);
  if (result.start_offset == null || result.end_offset == null || !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) || start < 0 || end > total || end < start ||
      end - start > 32 * 1024 * 1024 || (start === end && end !== total)) {
    throw new ProviderError('Facebook returned an unsupported upload range.');
  }
  return { start, end };
}

async function facebookCall(env, body, phase) {
  let response;
  try {
    response = await fetch('https://graph-video.facebook.com/' + socialGraphVersion(env) + '/' +
      env.VARTA_SOCIAL_FACEBOOK_PAGE_ID + '/videos', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(150_000),
      headers: { Authorization: 'Bearer ' + env.VARTA_SOCIAL_META_PAGE_TOKEN }, body,
    });
  } catch {
    throw new ProviderError('Facebook did not confirm ' + phase + '.', phase === 'publication');
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ProviderError('Facebook returned HTTP ' + response.status + ' during ' + phase + '.',
      phase === 'publication' && (response.status >= 500 || response.status === 408));
  }
  try { return await response.json(); }
  catch { throw new ProviderError('Facebook did not return a valid receipt.', phase === 'publication'); }
}

export async function startChunkUpload(env, platform, details, total) {
  if (platform === 'youtube') {
    const address = await startYouTubeUpload(details, total, await youtubeAuthorization(env));
    return { session: { address: address.href }, start: 0, end: Math.min(largeVideoChunk, total) };
  }
  const result = await facebookCall(env, new URLSearchParams({
    upload_phase: 'start', file_size: String(total),
  }), 'upload setup');
  if (!metaId.test(result.upload_session_id || '') || !metaId.test(result.video_id || '')) {
    throw new ProviderError('Facebook did not return valid upload IDs.');
  }
  return { session: { id: String(result.upload_session_id), video: String(result.video_id) },
    ...facebookWindow(result, total) };
}

async function youtubeChunk(env, session, range, bytes, total) {
  let response;
  try {
    response = await fetch(youtubeUploadAddress(session.address), {
      method: 'PUT', redirect: 'manual', duplex: 'half', signal: AbortSignal.timeout(150_000),
      headers: { Authorization: await youtubeAuthorization(env), 'Content-Type': 'video/mp4',
        'Content-Range': range, 'Content-Length': String(bytes?.byteLength ?? 0) },
      body: bytes,
    });
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError('YouTube did not confirm the upload range.', true);
  }
  if (response.status === 308) {
    const value = response.headers.get('Range');
    const accepted = value ? /^bytes=0-(\d+)$/.exec(value) : null;
    const start = accepted ? Number(accepted[1]) + 1 : 0;
    await response.body?.cancel().catch(() => {});
    if ((value && !accepted) || !Number.isSafeInteger(start) || start >= total) {
      throw new ProviderError('YouTube returned an invalid upload range.', true);
    }
    return { start, end: Math.min(start + largeVideoChunk, total) };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ProviderError('YouTube returned HTTP ' + response.status + ' for this upload session.', true);
  }
  return { receipt: youtubeReceipt(await response.json().catch(() => null)) };
}

export function checkYouTubeUpload(env, session, total) {
  return youtubeChunk(env, session, 'bytes */' + total, undefined, total);
}

export async function sendUploadChunk(env, platform, session, bytes, start, total) {
  if (platform === 'youtube') {
    return youtubeChunk(env, session, 'bytes ' + start + '-' + (start + bytes.byteLength - 1) + '/' + total, bytes, total);
  }
  const form = new FormData();
  form.set('upload_phase', 'transfer');
  form.set('upload_session_id', session.id);
  form.set('start_offset', String(start));
  form.set('video_file_chunk', new Blob([bytes], { type: 'application/octet-stream' }), 'video-part.mp4');
  return facebookWindow(await facebookCall(env, form, 'video transfer'), total);
}

export async function finishFacebookVideo(env, session, details) {
  const result = await facebookCall(env, new URLSearchParams({
    upload_phase: 'finish', upload_session_id: session.id, title: details.title,
    description: details.caption, published: 'true',
  }), 'publication');
  if (result.success !== true && !metaId.test(result.id || '')) {
    throw new ProviderError('Facebook did not confirm publication.', true);
  }
  return { status: 'submitted', remote_id: session.video, link: 'https://www.facebook.com/' +
    env.VARTA_SOCIAL_FACEBOOK_PAGE_ID + '/videos/' + session.video, note: 'Facebook Page video. Processing may still be pending.' };
}
