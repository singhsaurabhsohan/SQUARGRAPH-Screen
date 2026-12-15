const OWNER = 'singhsaurabhsohan';
const REPO = 'SQUARGRAPH-Screen';
const BRANCH = 'main';
const CONFIG_PATH = 'assets/data/covers.json';
const API = `https://api.github.com/repos/${OWNER}/${REPO}/contents/`;
const MAX_MANUAL = 12;
const $ = id => document.getElementById(id);
const videoIdPattern = /^[\w-]{11}$/;

let token = '';
let config = { mode: 'auto', covers: {}, links: {}, slides: [] };
let autoRows = [];
let manualRows = [];
let mode = 'auto';

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node[key] = value;
  }
  node.append(...children);
  return node;
}

function say(node, text, kind = '') {
  node.textContent = text;
  node.className = `ad-msg ${kind ? 'is-' + kind : ''}`;
}

function store() {
  try { return $('remember').checked ? localStorage : sessionStorage; } catch { return sessionStorage; }
}

async function gh(path, options = {}) {
  const response = await fetch(API + path + (options.method ? '' : `?ref=${BRANCH}`), {
    ...options,
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, ...(options.body ? { 'Content-Type': 'application/json' } : {}) }
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    const error = new Error(detail.message || `GitHub error ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

const decode = b64 => new TextDecoder().decode(Uint8Array.from(atob(b64.replace(/\n/g, '')), c => c.charCodeAt(0)));
const encode = text => { let binary = ''; new TextEncoder().encode(text).forEach(b => { binary += String.fromCharCode(b); }); return btoa(binary); };

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function toCover(file) {
  const bitmap = await createImageBitmap(file);
  const width = 1920, height = 1080;
  const canvas = Object.assign(document.createElement('canvas'), { width, height });
  const ratio = Math.max(width / bitmap.width, height / bitmap.height);
  const w = bitmap.width * ratio, h = bitmap.height * ratio;
  canvas.getContext('2d').drawImage(bitmap, (width - w) / 2, (height - h) / 2, w, h);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', 0.86));
  if (!blob) throw new Error('This image could not be converted');
  return blob;
}

function youtubeId(value) {
  const text = String(value || '').trim();
  if (videoIdPattern.test(text)) return text;
  try {
    const url = new URL(text);
    const host = url.hostname.replace(/^www\.|^m\./, '');
    const found = host === 'youtu.be' ? url.pathname.slice(1) : host === 'youtube.com' ? (url.searchParams.get('v') || url.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{11})/)?.[1]) : '';
    return videoIdPattern.test(found || '') ? found : '';
  } catch { return ''; }
}

function validLink(value) {
  const text = value.trim();
  if (!text) return true;
  if (youtubeId(text)) return true;
  try { return new URL(text).protocol === 'https:'; } catch { return false; }
}

function coverBlock(row, rerender) {
  const shown = row.preview || (row.cover ? row.cover : row.thumb);
  const picture = shown ? el('img', { src: shown, alt: '' }) : el('div', { class: 'ad-empty' }, 'No cover');
  const input = el('input', { type: 'file', accept: 'image/*', hidden: true });
  input.addEventListener('change', async () => {
    const file = input.files[0];
    if (!file) return;
    try {
      row.file = await toCover(file);
      if (row.preview) URL.revokeObjectURL(row.preview);
      row.preview = URL.createObjectURL(row.file);
      rerender();
    } catch (error) { say($('status'), error.message, 'error'); }
  });
  const actions = el('div', { class: 'ad-cover-actions' },
    el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick: () => input.click() }, row.cover || row.file ? 'Replace cover' : 'Upload cover'),
    input);
  if (row.cover || row.file) actions.append(el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick: () => { row.cover = ''; row.file = null; row.preview = ''; rerender(); } }, row.kind === 'auto' ? 'Use YouTube cover' : 'Remove'));
  return el('div', { class: 'ad-cover' }, picture, actions);
}

function linkField(row, hint) {
  const input = el('input', { type: 'url', value: row.link || '', placeholder: 'https://www.youtube.com/watch?v=… or any https link' });
  input.addEventListener('input', () => { row.link = input.value; });
  return el('label', {}, 'Watch button link', input, el('small', {}, hint));
}

function render() {
  const rows = $('rows');
  const list = mode === 'auto' ? autoRows : manualRows;
  $('add').hidden = mode !== 'manual';
  if (!list.length) {
    rows.replaceChildren(el('p', { class: 'ad-panel' }, mode === 'auto' ? 'No releases found in the YouTube feed right now.' : 'No slides yet. Click "Add slide".'));
    return;
  }
  rows.replaceChildren(...list.map((row, index) => {
    const fields = el('div', { class: 'ad-fields' });
    if (row.kind === 'auto') {
      fields.append(el('div', {}, el('b', {}, `${index + 1}. ${row.title}`), el('br'), el('small', {}, index === 0 ? 'Latest release' : 'Recent release')),
        linkField(row, 'Leave empty to play this video on the site. A YouTube link plays in the site player; any other https link opens in a new tab.'));
    } else {
      const title = el('input', { type: 'text', value: row.title, maxLength: 120, placeholder: 'Slide title (read by screen readers)' });
      title.addEventListener('input', () => { row.title = title.value; });
      const label = el('input', { type: 'text', value: row.label, maxLength: 40, placeholder: 'e.g. New release (optional small label)' });
      label.addEventListener('input', () => { row.label = label.value; });
      fields.append(el('label', {}, 'Title', title), el('label', {}, 'Small label', label),
        linkField(row, 'A YouTube link plays in the site player; any other https link opens in a new tab.'),
        el('div', { class: 'ad-order' },
          el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', disabled: index === 0, onclick: () => { [manualRows[index - 1], manualRows[index]] = [manualRows[index], manualRows[index - 1]]; render(); } }, 'Move up'),
          el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', disabled: index === manualRows.length - 1, onclick: () => { [manualRows[index + 1], manualRows[index]] = [manualRows[index], manualRows[index + 1]]; render(); } }, 'Move down'),
          el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick: () => { manualRows.splice(index, 1); render(); } }, 'Delete')));
    }
    return el('div', { class: 'ad-row' }, coverBlock(row, render), fields);
  }));
}

async function loadFeed() {
  try {
    const response = await fetch('/api/uploads', { signal: AbortSignal.timeout(15000) });
    const { channels } = await response.json();
    const videos = (channels.find(c => c.id === 'UCwUs6lYQBYzfP1yheQXip4A')?.videos ?? [])
      .filter(v => v.embeddable !== false && videoIdPattern.test(v.id) && v.title)
      .sort((a, b) => (Date.parse(b.published) || 0) - (Date.parse(a.published) || 0)).slice(0, 5);
    return videos;
  } catch { return []; }
}

async function open() {
  say($('status'), 'Loading…');
  let sha;
  try {
    const file = await gh(CONFIG_PATH);
    sha = file.sha;
    config = { mode: 'auto', covers: {}, links: {}, slides: [], ...JSON.parse(decode(file.content)) };
  } catch (error) {
    if (error.status === 401 || error.status === 403) throw error;
  }
  mode = config.mode === 'manual' ? 'manual' : 'auto';
  document.querySelector(`input[name=mode][value=${mode}]`).checked = true;
  const videos = await loadFeed();
  autoRows = videos.map(v => ({ kind: 'auto', id: v.id, title: v.title, thumb: `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`,
    cover: config.covers?.[v.id] || '', link: config.links?.[v.id] || '', file: null, preview: '' }));
  manualRows = (config.slides || []).map(s => ({ kind: 'manual', title: s.title || '', label: s.label || '', link: s.link || '', cover: s.cover || '', file: null, preview: '', thumb: youtubeId(s.link) ? `https://i.ytimg.com/vi/${youtubeId(s.link)}/hqdefault.jpg` : '' }));
  $('login').hidden = true;
  $('app').hidden = false;
  $('signOut').hidden = false;
  say($('status'), '');
  render();
}

async function putFile(path, contentB64, message) {
  let sha;
  try { sha = (await gh(path)).sha; } catch (error) { if (error.status !== 404) throw error; }
  return gh(path, { method: 'PUT', body: JSON.stringify({ message, content: contentB64, branch: BRANCH, ...(sha ? { sha } : {}) }) });
}

async function save() {
  const list = mode === 'auto' ? autoRows : manualRows;
  for (const row of list) {
    if (!validLink(row.link || '')) return say($('status'), `Check the link for "${row.title || 'a slide'}". It must be a YouTube link or start with https://`, 'error');
    if (row.kind === 'manual' && !row.title.trim()) return say($('status'), 'Every manual slide needs a title.', 'error');
  }
  if (mode === 'manual' && !manualRows.length) return say($('status'), 'Add at least one slide, or switch back to Automatic.', 'error');
  $('save').disabled = true;
  try {
    for (const row of [...autoRows, ...manualRows]) {
      if (!row.file) continue;
      say($('status'), `Uploading cover for "${row.title}"…`);
      const slug = (row.title || row.id || 'cover').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'cover';
      const name = `assets/covers/${slug}-${Date.now().toString(36)}.webp`;
      await putFile(name, await blobToBase64(row.file), `Admin: add hero cover ${slug}`);
      row.cover = '/' + name;
      row.file = null;
    }
    const covers = { ...config.covers };
    const links = { ...config.links };
    for (const row of autoRows) {
      if (row.cover) covers[row.id] = row.cover; else delete covers[row.id];
      if (row.link.trim()) links[row.id] = row.link.trim(); else delete links[row.id];
    }
    const next = {
      mode,
      covers, links,
      slides: manualRows.map(r => ({ title: r.title.trim(), label: r.label.trim(), cover: r.cover, link: r.link.trim() }))
    };
    say($('status'), 'Saving slide settings…');
    await putFile(CONFIG_PATH, encode(JSON.stringify(next, null, 2) + '\n'), 'Admin: update hero slides');
    config = next;
    say($('status'), 'Saved. The site rebuilds in about 1 to 2 minutes, then the hero updates.', 'ok');
    render();
  } catch (error) {
    say($('status'), error.status === 401 || error.status === 403 ? 'GitHub refused the change. Check the token has Contents: Read and write on this repository.' : `Could not save: ${error.message}`, 'error');
  } finally {
    $('save').disabled = false;
  }
}

function signOut() {
  try { localStorage.removeItem('varta-admin-token'); sessionStorage.removeItem('varta-admin-token'); } catch {}
  token = '';
  $('app').hidden = true;
  $('signOut').hidden = true;
  $('login').hidden = false;
  $('token').value = '';
  say($('loginMsg'), '');
}

async function signIn(value) {
  token = value.trim();
  if (!token) return say($('loginMsg'), 'Paste your GitHub token first.', 'error');
  say($('loginMsg'), 'Checking…');
  try {
    const repo = await (await fetch(`https://api.github.com/repos/${OWNER}/${REPO}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json' } })).json();
    if (!repo.permissions?.push) throw Object.assign(new Error('no push'), { status: 403 });
    try { store().setItem('varta-admin-token', token); } catch {}
    await open();
  } catch (error) {
    token = '';
    say($('loginMsg'), error.status === 403 || error.status === 401 || !error.status ? 'That token cannot write to this repository. Create a fine-grained token with Contents: Read and write.' : error.message, 'error');
  }
}

$('signIn').addEventListener('click', () => signIn($('token').value));
$('token').addEventListener('keydown', event => { if (event.key === 'Enter') signIn($('token').value); });
$('signOut').addEventListener('click', signOut);
$('save').addEventListener('click', save);
$('add').addEventListener('click', () => {
  if (manualRows.length >= MAX_MANUAL) return say($('status'), `Up to ${MAX_MANUAL} slides.`, 'error');
  manualRows.push({ kind: 'manual', title: '', label: '', link: '', cover: '', file: null, preview: '', thumb: '' });
  render();
});
document.querySelectorAll('input[name=mode]').forEach(input => input.addEventListener('change', () => { mode = input.value; render(); }));

try {
  const saved = localStorage.getItem('varta-admin-token') || sessionStorage.getItem('varta-admin-token');
  if (saved) signIn(saved);
} catch {}
