import { screenIcon } from './screen-icons.js';

const endpoint = '/api/youtube/';
const connectionMessages = new Map([
  ['retry-sign-in', 'The sign-in session expired or was interrupted. Start the connection again in this tab.'],
  ['permission-needed', 'Approve the YouTube permission on Google’s consent screen to connect.'],
  ['client-config', 'Google rejected Screen’s OAuth client credentials. The site administrator needs to check the Google client configuration.'],
  ['api-disabled', 'YouTube Data API v3 is disabled for Screen. The site administrator needs to enable it in Google Cloud.'],
  ['channel-needed', 'Choose a Google account with an active YouTube channel.'],
  ['channel-check-failed', 'Screen could not load your YouTube channel. Open YouTube with the same account to check your channel, then try connecting again.'],
]);
let account = { available: false, connected: false };
const changes = new EventTarget();

async function call(path, body) {
  const init = body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const response = await fetch(endpoint + path, { ...init, signal: AbortSignal.timeout(15000) });
  const data = await response.json();
  if (response.status === 401 && account.connected) setAccount({ available: true, connected: false });
  if (!response.ok) throw new Error(data.error || 'YouTube did not respond.');
  return data;
}

function setAccount(next) {
  account = next;
  changes.dispatchEvent(new Event('change'));
}

export function setupYouTubeAccount(container) {
  const status = container.querySelector('[data-youtube-account-status]');
  const connect = container.querySelector('[data-youtube-connect]');
  const disconnect = container.querySelector('[data-youtube-disconnect]');
  const current = new URL(location.href);
  const feedback = current.searchParams.get('youtube');
  if (feedback) {
    current.searchParams.delete('youtube');
    history.replaceState(null, '', current.href);
  }
  function render() {
    connect.hidden = !account.available || account.connected;
    disconnect.hidden = !account.connected;
    status.textContent = account.connected ? `Connected to ${account.name} on YouTube.`
      : account.available ? 'Connect your YouTube channel to subscribe and like from Screen.'
      : 'Open YouTube to subscribe and like.';
  }
  connect.href = `${endpoint}connect?return=${encodeURIComponent(location.pathname)}`;
  disconnect.addEventListener('click', async () => {
    disconnect.disabled = true;
    try { setAccount(await call('disconnect', {})); }
    catch { status.textContent = 'Could not disconnect. Please try again.'; }
    finally { disconnect.disabled = false; }
  });
  changes.addEventListener('change', render);
  call('session').then(data => {
    setAccount(data);
    if (feedback && !data.connected) {
      status.textContent = connectionMessages.get(feedback) || 'YouTube could not complete the connection. Please try again.';
    }
  }).catch(render);
  return Boolean(feedback);
}

export function createYouTubeControl(kind, id, fallback) {
  const wrapper = document.createElement('span');
  wrapper.className = 'screen-youtube-control';
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'screen-button screen-button--primary';
  const status = document.createElement('span');
  status.className = 'screen-action-status';
  status.setAttribute('role', 'status');
  status.hidden = true;
  const isChannel = kind === 'channel';
  let active = null;
  let stateUnavailable = false;
  let generation = 0;
  function update() {
    const label = isChannel ? (active ? 'Subscribed' : 'Subscribe') : (active ? 'Liked' : 'Like');
    action.replaceChildren(screenIcon(isChannel ? (active ? 'check' : 'bell') : 'like'),
      document.createTextNode(stateUnavailable ? `Retry ${label.toLowerCase()}` : label));
    if (!stateUnavailable) action.setAttribute('aria-pressed', String(active === true));
    else action.removeAttribute('aria-pressed');
    action.title = !stateUnavailable && isChannel && active ? 'Click to unsubscribe' : '';
    action.disabled = !stateUnavailable && active === null;
  }
  async function check() {
    if (!wrapper.isConnected) {
      changes.removeEventListener('change', check);
      return;
    }
    const token = ++generation;
    status.hidden = true;
    status.classList.remove('screen-visually-hidden');
    action.hidden = !account.connected;
    if (!account.connected) return;
    active = null;
    stateUnavailable = false;
    update();
    try {
      const data = await call(`state?${new URLSearchParams({ kind, id })}`);
      if (token !== generation) return;
      active = data.active;
      update();
    } catch {
      if (token !== generation) return;
      stateUnavailable = true;
      status.textContent = isChannel ? 'Could not check your subscription.' : 'Could not check your like.';
      status.hidden = false;
      update();
    }
  }
  action.addEventListener('click', async () => {
    if (stateUnavailable) return check();
    if (active === null) return;
    const token = ++generation;
    action.disabled = true;
    status.hidden = true;
    status.classList.remove('screen-visually-hidden');
    try {
      const result = await call('action', { kind, id, liked: !active });
      if (token !== generation) return;
      active = result.active;
      status.classList.add('screen-visually-hidden');
      status.textContent = isChannel ? (active ? 'Subscribed on YouTube.' : 'Unsubscribed on YouTube.') : active ? 'Liked on YouTube.' : 'Like removed on YouTube.';
    } catch {
      if (token !== generation) return;
      status.textContent = 'YouTube could not save the change. Please try again.';
    }
    status.hidden = false;
    update();
  });
  action.hidden = true;
  wrapper.append(action, fallback, status);
  changes.addEventListener('change', check);
  wrapper.disposeYouTube = () => changes.removeEventListener('change', check);
  queueMicrotask(check);
  return wrapper;
}
