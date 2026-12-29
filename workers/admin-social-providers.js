const graphOrigin = 'https://graph.facebook.com';
const googleOrigin = 'https://www.googleapis.com';
const metaUploadOrigin = 'https://rupload.facebook.com';
const numericId = /^\d{1,30}$/;

export class ProviderError extends Error {
  constructor(message, uncertain = false) {
    super(message);
    this.uncertain = uncertain;
  }
}

export function socialConnections(env) {
  const meta = typeof env.VARTA_SOCIAL_META_PAGE_TOKEN === 'string' && Boolean(env.VARTA_SOCIAL_META_PAGE_TOKEN.trim());
  const set = name => typeof env[name] === 'string' && Boolean(env[name].trim());
  return {
    youtube: ['CLIENT_ID', 'CLIENT_SECRET', 'REFRESH_TOKEN'].every(key => set('VARTA_UPLOAD_' + key)),
    instagram: meta && numericId.test(env.VARTA_SOCIAL_INSTAGRAM_ID || ''),
    facebook: meta && numericId.test(env.VARTA_SOCIAL_FACEBOOK_PAGE_ID || ''),
  };
}

async function call(url, init, action, { publishing = false, timeout = 25_000 } = {}) {
  let response;
  try {
    response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeout) });
  } catch {
    throw new ProviderError(action + ' did not return a response.', publishing);
  }
  if (!response.ok) {
    const status = response.status;
    await response.body?.cancel().catch(() => {});
    const auth = status === 401 || status === 403 ? ' Check the account permissions in Cloudflare.' : '';
    throw new ProviderError(action + ' returned HTTP ' + status + '.' + auth, publishing && (
      status >= 500 || status === 408 || (status >= 300 && status < 400)
    ));
  }
  return response;
}

async function parse(response, action, uncertain = false) {
  try {
    const data = await response.json();
    if (!data || typeof data !== 'object' || data.error) throw new Error();
    return data;
  } catch {
    throw new ProviderError(action + ' did not confirm the result.', uncertain);
  }
}

export function socialGraphVersion(env) {
  const value = env.VARTA_SOCIAL_GRAPH_VERSION || 'v24.0';
  if (!/^v\d{1,3}\.0$/.test(value)) throw new ProviderError('The Meta API version is invalid.');
  return value;
}

async function graph(env, path, params, action, publishing = false) {
  const url = new URL(graphOrigin + '/' + socialGraphVersion(env) + '/' + path);
  const headers = { Authorization: 'Bearer ' + env.VARTA_SOCIAL_META_PAGE_TOKEN };
  if (!params) url.searchParams.set('fields', 'status_code');
  return parse(await call(url, {
    method: params ? 'POST' : 'GET', headers, body: params ? new URLSearchParams(params) : undefined,
  }, action, { publishing }), action, publishing);
}

function forwardedBody(stream, bytes) {
  return typeof FixedLengthStream === 'function' ? stream.pipeThrough(new FixedLengthStream(bytes)) : stream;
}

async function metaBytes(env, upload, stream, bytes, platform) {
  const action = platform + ' upload';
  const response = await call(upload, {
    method: 'POST', duplex: 'half',
    headers: { Authorization: 'OAuth ' + env.VARTA_SOCIAL_META_PAGE_TOKEN,
      'Content-Type': 'application/octet-stream', 'Content-Length': String(bytes), offset: '0', file_size: String(bytes) },
    body: forwardedBody(stream, bytes),
  }, action, { timeout: 180_000 });
  const result = await parse(response, action);
  if (result.success !== true) throw new ProviderError(action + ' did not confirm receipt.');
}

function requiredId(value, pattern, action, uncertain = false) {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new ProviderError(action + ' did not return a valid ID.', uncertain);
  }
  return value;
}

let youtubeCredential;
export async function youtubeAuthorization(env) {
  const secret = env.VARTA_UPLOAD_REFRESH_TOKEN;
  const client = env.VARTA_UPLOAD_CLIENT_ID;
  const clientSecret = env.VARTA_UPLOAD_CLIENT_SECRET;
  if (youtubeCredential && youtubeCredential.secret === secret && youtubeCredential.client === client &&
      youtubeCredential.clientSecret === clientSecret && youtubeCredential.until > Date.now()) {
    return youtubeCredential.authorization;
  }
  const refresh = await parse(await call('https://oauth2.googleapis.com/token', {
    method: 'POST', body: new URLSearchParams({
      client_id: env.VARTA_UPLOAD_CLIENT_ID, client_secret: env.VARTA_UPLOAD_CLIENT_SECRET,
      refresh_token: env.VARTA_UPLOAD_REFRESH_TOKEN, grant_type: 'refresh_token',
    }),
  }, 'YouTube authorization'), 'YouTube authorization');
  if (typeof refresh.access_token !== 'string' || !refresh.access_token) throw new ProviderError('YouTube authorization was refused.');
  const authorization = 'Bearer ' + refresh.access_token;
  if (Number.isFinite(refresh.expires_in) && refresh.expires_in > 60) {
    youtubeCredential = { secret, client, clientSecret, authorization,
      until: Date.now() + (Math.min(refresh.expires_in, 3600) - 60) * 1000 };
  }
  return authorization;
}

export function youtubeUploadAddress(value) {
  let destination;
  try { destination = new URL(value); } catch {}
  if (!destination || destination.origin !== googleOrigin || destination.pathname !== '/upload/youtube/v3/videos' ||
      destination.username || destination.password || !destination.searchParams.has('upload_id')) {
    throw new ProviderError('YouTube returned an unexpected upload address.');
  }
  return destination;
}

export async function startYouTubeUpload(details, bytes, authorization) {
  const request = await call(googleOrigin + '/upload/youtube/v3/videos?part=snippet,status&uploadType=resumable', {
    method: 'POST',
    headers: { Authorization: authorization, 'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': 'video/mp4', 'X-Upload-Content-Length': String(bytes) },
    body: JSON.stringify({
      snippet: { title: details.title, description: details.caption, categoryId: '22' },
      status: { privacyStatus: details.visibility, selfDeclaredMadeForKids: details.madeForKids },
    }),
  }, 'YouTube upload setup');
  await request.body?.cancel().catch(() => {});
  return youtubeUploadAddress(request.headers.get('Location'));
}

async function uploadYouTube(env, details, stream, bytes) {
  const authorization = await youtubeAuthorization(env);
  const destination = await startYouTubeUpload(details, bytes, authorization);
  const result = await parse(await call(destination, {
    method: 'PUT', duplex: 'half',
    headers: { Authorization: authorization, 'Content-Type': 'video/mp4', 'Content-Length': String(bytes) },
    body: forwardedBody(stream, bytes),
  }, 'YouTube submission', { publishing: true, timeout: 180_000 }), 'YouTube submission', true);
  return youtubeReceipt(result);
}

export function youtubeReceipt(result) {
  const id = requiredId(result?.id, /^[a-zA-Z0-9_-]{11}$/, 'YouTube submission', true);
  const actual = ['private', 'unlisted', 'public'].includes(result.status?.privacyStatus) ? result.status.privacyStatus : null;
  return { status: 'submitted', remote_id: id, link: 'https://www.youtube.com/watch?v=' + id,
    note: actual ? 'YouTube visibility: ' + actual + '.' : 'Check visibility and processing in YouTube Studio.' };
}

async function uploadInstagram(env, details, stream, bytes) {
  const container = await graph(env, env.VARTA_SOCIAL_INSTAGRAM_ID + '/media', {
    media_type: 'REELS', upload_type: 'resumable', caption: details.caption, share_to_feed: 'true',
  }, 'Instagram upload setup');
  const id = requiredId(container.id, numericId, 'Instagram upload setup');
  const destination = metaUploadOrigin + '/ig-api-upload/' + socialGraphVersion(env) + '/' + id;
  if (container.uri && container.uri !== destination) throw new ProviderError('Instagram returned an unexpected upload address.');
  await metaBytes(env, destination, stream, bytes, 'Instagram');
  return { status: 'processing', container_id: id };
}

async function uploadFacebook(env, details, stream, bytes) {
  const endpoint = env.VARTA_SOCIAL_FACEBOOK_PAGE_ID + '/video_reels';
  const upload = await graph(env, endpoint, { upload_phase: 'start' }, 'Facebook upload setup');
  const id = requiredId(upload.video_id, numericId, 'Facebook upload setup');
  const destination = metaUploadOrigin + '/video-upload/' + socialGraphVersion(env) + '/' + id;
  if (upload.upload_url && upload.upload_url !== destination) throw new ProviderError('Facebook returned an unexpected upload address.');
  await metaBytes(env, destination, stream, bytes, 'Facebook');
  const result = await graph(env, endpoint, {
    upload_phase: 'finish', video_id: id, video_state: 'PUBLISHED', title: details.title, description: details.caption,
  }, 'Facebook submission', true);
  if (result.success !== true) throw new ProviderError('Facebook did not confirm the submission.', true);
  return { status: 'submitted', remote_id: id,
    link: 'https://www.facebook.com/' + env.VARTA_SOCIAL_FACEBOOK_PAGE_ID + '/videos/' + id,
    note: 'Facebook may still be processing this Reel.' };
}

export const socialUploaders = { youtube: uploadYouTube, instagram: uploadInstagram, facebook: uploadFacebook };

export async function instagramState(env, id) {
  const result = await graph(env, requiredId(id, numericId, 'Instagram processing'), null, 'Instagram processing');
  return result.status_code;
}

export async function publishInstagram(env, container) {
  const result = await graph(env, env.VARTA_SOCIAL_INSTAGRAM_ID + '/media_publish',
    { creation_id: requiredId(container, numericId, 'Instagram submission') }, 'Instagram submission', true);
  return { status: 'submitted', remote_id: requiredId(result.id, numericId, 'Instagram submission', true),
    note: 'Instagram confirmed the Reel.' };
}

export function socialFailure(error) {
  return error instanceof ProviderError ? {
    status: error.uncertain ? 'review' : 'failed', note: error.message,
  } : { status: 'review', note: 'The result could not be confirmed. Check the platform before submitting again.' };
}
