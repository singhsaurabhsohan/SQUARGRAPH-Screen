import channels from '../assets/data/youtube-channels.json' with { type: 'json' };

const site = 'https://watch.squargraph.com';
const callback = `${site}/api/youtube/callback`;
const api = 'https://www.googleapis.com/youtube/v3/';
const scope = 'https://www.googleapis.com/auth/youtube.force-ssl';
const channelIds = new Set(channels.map(channel => channel.id));
const pagePaths = new Set(['/', ...channels.map(channel => `/${channel.slug}/`)]);
const videoId = /^[\w-]{11}$/;
const oauthCookie = '__Host-screen-oauth';
const sessionCookie = '__Host-screen-youtube';
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const cookieFlags = 'Path=/; HttpOnly; Secure; SameSite=Lax';
const expired = new Error('YouTube session expired');

function secureHeaders(headers = {}) {
  return new Headers({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', ...headers });
}

function json(body, status = 200, headers = secureHeaders()) {
  return Response.json(body, { status, headers });
}

function setCookie(headers, name, value, lifetime) {
  headers.append('Set-Cookie', `${name}=${value}; Max-Age=${lifetime}; ${cookieFlags}`);
}

function readCookie(request, name) {
  const value = request.headers.get('Cookie')?.split(/;\s*/).find(pair => pair.startsWith(`${name}=`))?.slice(name.length + 1);
  return value?.length <= 4000 ? value : undefined;
}

function base64(bytes) {
  return btoa(String.fromCharCode(...bytes)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function decode(value) {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
}

async function getKey(secret) {
  const bytes = await crypto.subtle.digest('SHA-256', encoder.encode(secret));
  return crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

async function seal(secret, purpose, payload) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await getKey(secret);
  const cipher = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(purpose) }, key, encoder.encode(JSON.stringify(payload)));
  return `${base64(iv)}.${base64(new Uint8Array(cipher))}`;
}

async function unseal(secret, purpose, value) {
  if (!value) return null;
  try {
    const [iv, content] = value.split('.').map(decode);
    const key = await getKey(secret);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: encoder.encode(purpose) }, key, content);
    const result = JSON.parse(decoder.decode(plain));
    return result.exp > Math.floor(Date.now() / 1000) ? result : null;
  } catch {
    return null;
  }
}

async function provider(url, init = {}) {
  const response = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(10000) });
  if (response.status >= 300 && response.status < 400) throw new Error('Unexpected redirect from Google');
  return response;
}

async function yt(session, endpoint, params = {}, method = 'GET', body) {
  const url = new URL(endpoint, api);
  url.search = new URLSearchParams(params);
  const headers = { Authorization: `Bearer ${session.token}`, Accept: 'application/json' };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await provider(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (response.status === 401) throw expired;
  return response;
}

function returnPath(value) {
  return pagePaths.has(value) ? value : '/';
}

function redirectHome(path, status, headers) {
  const destination = new URL(returnPath(path), site);
  destination.searchParams.set('youtube', status);
  headers.set('Location', destination.href);
  return new Response(null, { status: 303, headers });
}

async function accountFailure(response) {
  const { error } = await response.json().catch(() => ({}));
  const reason = error?.errors?.[0]?.reason;
  const detail = error?.details?.find(item => item.domain === 'googleapis.com')?.reason;
  if (reason === 'accessNotConfigured' || detail === 'SERVICE_DISABLED') return 'api-disabled';
  if (reason === 'insufficientPermissions' || detail === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT') return 'permission-needed';
  if (reason === 'youtubeSignupRequired' || reason === 'NoLinkedYouTubeAccount') return 'channel-needed';
  return 'channel-check-failed';
}

async function begin(url, env) {
  const verifier = base64(crypto.getRandomValues(new Uint8Array(32)));
  const state = base64(crypto.getRandomValues(new Uint8Array(32)));
  const exp = Math.floor(Date.now() / 1000) + 600;
  const path = returnPath(url.searchParams.get('return'));
  const stored = await seal(env.SCREEN_OAUTH_KEY, oauthCookie, { verifier, state, exp, path });
  const challenge = base64(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(verifier))));
  const auth = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  auth.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: callback, response_type: 'code',
    scope, state, code_challenge: challenge, code_challenge_method: 'S256',
    access_type: 'online', prompt: 'select_account consent',
  });
  const headers = secureHeaders({ Location: auth.href });
  setCookie(headers, oauthCookie, stored, 600);
  return new Response(null, { status: 303, headers });
}

async function finish(request, url, env) {
  const state = await unseal(env.SCREEN_OAUTH_KEY, oauthCookie, readCookie(request, oauthCookie));
  const code = url.searchParams.get('code');
  const headers = secureHeaders();
  setCookie(headers, oauthCookie, '', 0);
  if (!state || state.state !== url.searchParams.get('state')) return redirectHome(state?.path, 'retry-sign-in', headers);
  if (url.searchParams.get('error') === 'access_denied') return redirectHome(state.path, 'permission-needed', headers);
  if (!code || code.length > 4096) return redirectHome(state.path, 'not-connected', headers);
  try {
    const exchange = await provider('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
        code, code_verifier: state.verifier, grant_type: 'authorization_code', redirect_uri: callback }),
    });
    const token = await exchange.json();
    if (!exchange.ok) {
      const reason = token?.error;
      if (reason === 'invalid_client' || reason === 'unauthorized_client') return redirectHome(state.path, 'client-config', headers);
      if (reason === 'invalid_grant') return redirectHome(state.path, 'retry-sign-in', headers);
      return redirectHome(state.path, 'not-connected', headers);
    }
    if (typeof token.access_token !== 'string' || !token.access_token) return redirectHome(state.path, 'not-connected', headers);
    if (token.scope !== undefined && !String(token.scope).split(/\s+/).includes(scope)) {
      return redirectHome(state.path, 'permission-needed', headers);
    }
    const lifetime = Math.min(3600, Number(token.expires_in) - 15);
    if (!Number.isFinite(lifetime) || lifetime <= 0) return redirectHome(state.path, 'not-connected', headers);
    const account = await yt({ token: token.access_token }, 'channels', { part: 'snippet', mine: 'true', maxResults: '1' });
    if (!account.ok) return redirectHome(state.path, await accountFailure(account), headers);
    const channel = (await account.json()).items?.[0];
    if (!channel?.snippet?.title) return redirectHome(state.path, 'channel-needed', headers);
    const session = await seal(env.SCREEN_OAUTH_KEY, sessionCookie, {
      token: token.access_token, name: channel.snippet.title.slice(0, 120),
      exp: Math.floor(Date.now() / 1000) + lifetime,
    });
    if (session.length >= 3700) return redirectHome(state.path, 'not-connected', headers);
    setCookie(headers, sessionCookie, session, lifetime);
    return redirectHome(state.path, 'connected', headers);
  } catch {
    return redirectHome(state.path, 'not-connected', headers);
  }
}

async function subscriptionId(session, id) {
  const response = await yt(session, 'subscriptions', { part: 'id', mine: 'true', forChannelId: id, maxResults: '1' });
  if (!response.ok) return null;
  return (await response.json()).items?.[0]?.id ?? '';
}

async function subscription(session, id) {
  const found = await subscriptionId(session, id);
  return found === null ? null : Boolean(found);
}

async function rating(session, id) {
  const response = await yt(session, 'videos/getRating', { id });
  if (!response.ok) return null;
  return (await response.json()).items?.[0]?.rating === 'like';
}

function validItem(kind, id) {
  return kind === 'channel' ? channelIds.has(id) : kind === 'video' && videoId.test(id ?? '');
}

async function update(request, session) {
  const type = request.headers.get('Content-Type')?.split(';')[0];
  if (type !== 'application/json' || Number(request.headers.get('Content-Length')) > 1024) return json({ error: 'Invalid request' }, 400);
  const payload = await request.json().catch(() => ({}));
  const { kind, id, liked } = payload ?? {};
  if (!validItem(kind, id)) return json({ error: 'Invalid title or channel' }, 400);
  if (kind === 'channel') {
    const existing = await subscriptionId(session, id);
    if (existing === null) return json({ error: 'YouTube could not check the subscription' }, 502);
    if (liked === false) {
      if (!existing) return json({ active: false });
      const removed = await yt(session, 'subscriptions', { id: existing }, 'DELETE');
      return removed.ok || removed.status === 404 ? json({ active: false }) : json({ error: 'YouTube could not remove the subscription' }, 502);
    }
    if (existing) return json({ active: true });
    const result = await yt(session, 'subscriptions', { part: 'snippet' }, 'POST', {
      snippet: { resourceId: { kind: 'youtube#channel', channelId: id } },
    });
    if (result.ok || (result.status === 400 && (await result.json().catch(() => null))?.error?.errors?.some(error => error.reason === 'subscriptionDuplicate'))) {
      return json({ active: true });
    }
    return json({ error: 'YouTube could not add the subscription' }, 502);
  }
  if (typeof liked !== 'boolean') return json({ error: 'Invalid rating' }, 400);
  const video = await yt(session, 'videos', { part: 'snippet', id });
  if (!video.ok) return json({ error: 'YouTube could not find the video' }, 502);
  const channel = (await video.json()).items?.[0]?.snippet?.channelId;
  if (!channelIds.has(channel)) return json({ error: 'This title is outside Screen' }, 404);
  const result = await yt(session, 'videos/rate', { id, rating: liked ? 'like' : 'none' }, 'POST');
  return result.ok ? json({ active: liked }) : json({ error: 'YouTube could not save the rating' }, 502);
}

export async function handleYouTube(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, '');
  const ready = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.SCREEN_OAUTH_KEY?.length >= 32);
  if (url.origin !== site || !ready) return path === '/api/youtube/session'
    ? json({ available: false, connected: false }) : json({ error: 'YouTube connection is unavailable' }, 503);
  if (!['GET', 'POST'].includes(request.method)) return json({ error: 'Method not allowed' }, 405);
  if (request.method === 'POST' && request.headers.get('Origin') !== site) return json({ error: 'Forbidden' }, 403);
  try {
    if (request.method === 'GET' && path === '/api/youtube/connect') return await begin(url, env);
    if (request.method === 'GET' && path === '/api/youtube/callback') return await finish(request, url, env);
    const session = await unseal(env.SCREEN_OAUTH_KEY, sessionCookie, readCookie(request, sessionCookie));
    if (request.method === 'GET' && path === '/api/youtube/session') return json({ available: true, connected: !!session, name: session?.name });
    if (request.method === 'POST' && path === '/api/youtube/disconnect') {
      if (session) {
        await provider('https://oauth2.googleapis.com/revoke', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: session.token }),
        }).catch(() => {});
      }
      const headers = secureHeaders();
      setCookie(headers, sessionCookie, '', 0);
      return json({ available: true, connected: false }, 200, headers);
    }
    if (!session) return json({ error: 'Connect YouTube to continue' }, 401);
    if (request.method === 'POST' && path === '/api/youtube/action') return await update(request, session);
    if (request.method === 'GET' && path === '/api/youtube/state') {
      const kind = url.searchParams.get('kind');
      const id = url.searchParams.get('id');
      if (!validItem(kind, id)) return json({ error: 'Invalid title or channel' }, 400);
      const active = kind === 'channel' ? await subscription(session, id) : await rating(session, id);
      return active === null ? json({ error: 'YouTube could not check the status' }, 502) : json({ active });
    }
    return json({ error: 'Not found' }, 404);
  } catch (error) {
    if (error === expired) {
      const headers = secureHeaders();
      setCookie(headers, sessionCookie, '', 0);
      return json({ error: 'Reconnect YouTube to continue' }, 401, headers);
    }
    return json({ error: 'YouTube did not respond. Please try again.' }, 502);
  }
}
