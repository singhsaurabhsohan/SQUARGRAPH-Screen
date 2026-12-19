import { library } from './screen-library.js?v=2';

let account = null;
let pushTimer;
let syncing = false;
let pendingWrite = false;
let writeInFlight = false;
let immediateWrite = false;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

async function api(path, options = {}) {
  const response = await fetch(`/api/me/${path}`, {
    credentials: 'same-origin', ...options,
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(15000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || 'Something went wrong. Try again.'), { status: response.status });
  return data;
}

function schedulePush() {
  clearTimeout(pushTimer);
  pushTimer = setTimeout(push, 3000);
}

async function push() {
  clearTimeout(pushTimer);
  if (!account || !pendingWrite || writeInFlight) return;
  pendingWrite = false;
  writeInFlight = true;
  try {
    await api('data', { method: 'PUT', keepalive: true, body: { library: library.snapshot() } });
  } catch {
    // Retain the local library. Retry on the next change or when leaving the page.
    pendingWrite = Boolean(account);
    return;
  } finally {
    writeInFlight = false;
  }
  if (pendingWrite) {
    if (immediateWrite) push();
    else schedulePush();
  }
}

async function pull() {
  syncing = true;
  try {
    const { library: remote } = await api('data');
    library.merge(remote);
    if (JSON.stringify(remote) !== JSON.stringify(library.snapshot())) {
      pendingWrite = true;
      await push();
    }
  } catch {} finally { syncing = false; }
}

export async function setupViewer() {
  const buttons = [...document.querySelectorAll('[data-viewer-button]')];
  if (!buttons.length) return;
  let info;
  try { info = await api('session'); } catch {}
  let trigger;

  const dialog = el('dialog', 'screen-account');
  dialog.setAttribute('aria-labelledby', 'screen-account-title');
  document.body.append(dialog);

  const status = el('p', 'screen-action-status');
  status.setAttribute('role', 'status');
  const close = () => dialog.close();
  dialog.addEventListener('close', () => trigger?.focus());
  const title = text => { const h = el('h2', '', text); h.id = 'screen-account-title'; return h; };
  const closeButton = () => { const b = el('button', 'screen-icon-button screen-dialog-close', '×'); b.type = 'button'; b.setAttribute('aria-label', 'Close'); b.addEventListener('click', close); return b; };
  const say = text => { status.textContent = text; };

  function showSignIn() {
    const email = el('input'); email.type = 'email'; email.required = true; email.autocomplete = 'email'; email.placeholder = 'you@example.com';
    const label = el('label', '', 'Email'); label.append(email);
    const form = el('form', 'screen-account-form');
    const submit = el('button', 'screen-button screen-button--primary', 'Send code'); submit.type = 'submit';
    form.append(label, submit);
    dialog.replaceChildren(closeButton(), title('Sign in to VARTA'),
      el('p', '', 'Keep your saved titles and viewing progress on every device. We email you a one-time code. No password.'), form, status);
    say('');
    form.addEventListener('submit', async event => {
      event.preventDefault();
      submit.disabled = true;
      say('Sending code…');
      try {
        const { challenge } = await api('request-code', { method: 'POST', body: { email: email.value } });
        showCode(challenge, email.value);
      } catch (error) { say(error.message); submit.disabled = false; }
    });
    if (!dialog.open) dialog.showModal();
    email.focus();
  }

  function showCode(challenge, address) {
    const code = el('input'); code.inputMode = 'numeric'; code.autocomplete = 'one-time-code'; code.maxLength = 12; code.required = true;
    const label = el('label', '', '8-digit code'); label.append(code);
    const form = el('form', 'screen-account-form');
    const submit = el('button', 'screen-button screen-button--primary', 'Sign in'); submit.type = 'submit';
    form.append(label, submit);
    dialog.replaceChildren(closeButton(), title('Enter your code'), el('p', '', `We sent a code to ${address}. It works for 10 minutes.`), form, status);
    say('');
    form.addEventListener('submit', async event => {
      event.preventDefault();
      submit.disabled = true;
      say('Checking…');
      try {
        const result = await api('verify', { method: 'POST', body: { challenge, code: code.value } });
        account = { email: result.email };
        render();
        close();
        await pull();
      } catch (error) { say(error.message); submit.disabled = false; }
    });
    code.focus();
  }

  function showAccount() {
    const out = el('button', 'screen-button screen-button--outline', 'Sign out'); out.type = 'button';
    out.addEventListener('click', async () => { try { await api('logout', { method: 'POST' }); } catch {} account = null; render(); close(); });
    const remove = el('button', 'screen-button screen-button--outline', 'Delete account and data'); remove.type = 'button';
    remove.addEventListener('click', async () => {
      if (!confirm('Delete your account and the data stored with it? Titles saved in this browser stay on this device.')) return;
      try { await api('', { method: 'DELETE' }); account = null; render(); close(); } catch (error) { say(error.message); }
    });
    const actions = el('div', 'series-actions'); actions.append(out, remove);
    dialog.replaceChildren(closeButton(), title('Your account'), el('p', '', `Signed in as ${account.email}. Your saved titles and viewing progress sync across your devices.`), actions, status);
    say('');
    dialog.showModal();
  }

  function render() {
    for (const button of buttons) {
      const label = button.querySelector('[data-account-label]') ?? button;
      label.textContent = button.closest('.screen-mobile-nav') || account ? 'Account' : 'Sign in';
      button.setAttribute('aria-haspopup', 'dialog');
      button.toggleAttribute('data-signed-in', Boolean(account));
      button.hidden = false;
    }
  }
  for (const button of buttons) button.addEventListener('click', () => {
    trigger = button;
    if (info?.available) {
      if (account) showAccount();
      else showSignIn();
    } else {
      dialog.replaceChildren(closeButton(), title('Your account'), el('p', '', 'Sign-in is temporarily unavailable. Try again shortly.'), status);
      dialog.showModal();
    }
  });
  document.addEventListener('screen-library-change', event => {
    if (!account || syncing || event.detail === 'sync') return;
    pendingWrite = true;
    if (!immediateWrite) schedulePush();
  });
  document.addEventListener('visibilitychange', () => {
    immediateWrite = document.hidden;
    if (immediateWrite) push();
  });
  window.addEventListener('pagehide', () => {
    immediateWrite = true;
    push();
  });

  if (info?.signedIn) { account = { email: info.email }; render(); pull(); } else render();
}
