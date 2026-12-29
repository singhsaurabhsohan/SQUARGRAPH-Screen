import { setupPlaylistReview, setupSeriesEditor } from './admin-series.js';
import { setupDevicePreview, setupHomepageBuilder } from './admin-homepage.js';
import { setupAdminTools } from './admin-tools.js?v=1';
import { setupAdminAnalytics } from './admin-analytics.js';
import { setupAdminScheduling } from './admin-scheduling.js';
import { setupSocialPublishing } from './admin-social.js';
import { ageRatings } from '/assets/js/screen-age.js';
const $ = id => document.getElementById(id);
const videoIdPattern = /^[\w-]{11}$/;
const MAX_MANUAL = 12;

let challenge = '';
let loginEmail = '';
let adminRole = null;
let adminToolsReady = false;
let publishingEnabled = false;
let publishingState = null;
let publishingBusy = false;
let stagedPaths = new Set();
let mode = 'auto';
let settings = { autoplay: true, interval: 6.5 };
let overrides = {};
let autoRows = [];
let manualRows = [];
let pickTarget = null;
let site = { announcement: {}, social: {}, sections: {}, hidden: new Set(), pinned: [], shade: 100 };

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

function say(node, message, kind = '') {
  node.textContent = message;
  node.className = `ad-msg ${kind ? 'is-' + kind : ''}`;
}

async function api(path, options = {}) {
  const response = await fetch(`/api/admin/${path}`, {
    credentials: 'same-origin',
    ...options,
    headers: {
      ...(options.video ? { 'Content-Type': 'video/mp4' } : options.image ? { 'Content-Type': 'image/webp' } :
        options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
    body: options.video || options.image || (options.body ? JSON.stringify(options.body) : undefined)
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401 && path !== 'verify') { showLogin(); throw new Error('Please sign in again.'); }
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

const homepageBuilder = setupHomepageBuilder({
  el, root: $('homeBuilder'), status: $('homeStatus'), announce: say,
  getPins: () => site.pinned,
  updatePins: pins => { site.pinned = pins; },
  onVisibilityChange: (row, visible) => {
    const control = $(`sec${row[0].toUpperCase() + row.slice(1)}Show`);
    if (control) control.checked = visible;
  },
});
const setDeviceRevision = setupDevicePreview({
  select: $('deviceWidth'), open: $('openDevicePreview'), shell: $('deviceShell'), frame: $('deviceFrame'),
});

function youtubeId(value) {
  const textValue = String(value || '').trim();
  if (videoIdPattern.test(textValue)) return textValue;
  try {
    const url = new URL(textValue);
    const host = url.hostname.replace(/^www\.|^m\./, '');
    const found = host === 'youtu.be' ? url.pathname.slice(1) : host === 'youtube.com' ? (url.searchParams.get('v') || url.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{11})/)?.[1]) : '';
    return videoIdPattern.test(found || '') ? found : '';
  } catch { return ''; }
}

function validLink(value) {
  const textValue = value.trim();
  if (!textValue || youtubeId(textValue)) return true;
  try { return new URL(textValue).protocol === 'https:'; } catch { return false; }
}

// ---- images ----
async function toCover(file) {
  const bitmap = await createImageBitmap(file);
  const width = 1920, height = 1080;
  const canvas = Object.assign(document.createElement('canvas'), { width, height });
  const ratio = Math.max(width / bitmap.width, height / bitmap.height);
  const w = bitmap.width * ratio, h = bitmap.height * ratio;
  canvas.getContext('2d').drawImage(bitmap, (width - w) / 2, (height - h) / 2, w, h);
  for (const quality of [0.86, 0.75, 0.62]) {
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp', quality));
    if (blob && blob.size <= 1024 * 1024) return blob;
  }
  throw new Error('This image is too large even after compression');
}
function artworkSource(path) {
  if (stagedPaths.has(path)) return '/api/admin/staged-artwork/' + path.split('/').pop();
  if (publishingState?.archived?.includes(path)) {
    return '/api/admin/archived-artwork/' + publishingState.revision + '/' + path.split('/').pop();
  }
  return path;
}

async function uploadCover(file) {
  if (!publishingState) throw new Error('Load publishing status before staging artwork.');
  say($('status'), 'Staging cover…');
  const { path } = await api('covers', { method: 'POST', image: await toCover(file) });
  stagedPaths.add(path);
  say($('status'), 'Cover staged. Save the draft to include it in your preview.', 'ok');
  return path;
}

// ---- slides editor ----
function coverBlock(row, index) {
  const shown = artworkSource(row.cover) || row.thumb;
  const stage = el('div', { class: 'ad-stage' }, shown ? el('img', { src: shown, alt: '' }) : el('div', { class: 'ad-empty' }, 'No cover'));
  stage.append(el('div', { class: 'ad-badge' }, ...(row.labelText ? [el('span', {}, row.labelText)] : []), el('b', {}, row.button || 'Watch')));
  const file = el('input', { type: 'file', accept: 'image/*', hidden: true });
  file.addEventListener('change', async () => {
    if (!file.files[0]) return;
    try { row.cover = await uploadCover(file.files[0], row.title || row.id); render(); } catch (error) { say($('status'), error.message, 'error'); }
  });
  const actions = el('div', { class: 'ad-cover-actions' },
    el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick: () => file.click() }, 'Upload'),
    el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick: () => openPicker(row) }, 'Library'),
    file);
  if (row.cover) actions.append(el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick: () => { row.cover = ''; render(); } }, row.kind === 'auto' ? 'Use YouTube cover' : 'Remove'));
  return el('div', { class: 'ad-cover' }, stage, actions);
}

function field(labelText, input, hint) {
  return el('label', {}, labelText, input, ...(hint ? [el('small', {}, hint)] : []));
}
function bound(row, key, props) {
  const input = el('input', { value: row[key] || '', ...props });
  input.addEventListener('input', () => { row[key] = input.value; if (key === 'button' || key === 'label') updateBadges(); });
  return input;
}
function focusField(row) {
  const select = el('select', {}, ...[['center', 'Centre'], ['top', 'Top'], ['bottom', 'Bottom']].map(([value, name]) => el('option', { value, selected: (row.focus || 'center') === value }, name)));
  select.addEventListener('change', () => { row.focus = select.value; });
  return field('Cover focus', select, 'Which part of the cover stays visible when the screen crops it.');
}
function updateBadges() { render(false); }
function toggle(row, key, labelText, invert = false) {
  const input = el('input', { type: 'checkbox', checked: invert ? !row[key] : row[key] !== false });
  input.addEventListener('change', () => { row[key] = invert ? !input.checked : input.checked; render(); });
  return el('label', { class: 'ad-check' }, input, labelText);
}

let focusKey = null;
function render(keepFocus = true) {
  const rows = $('rows');
  const list = mode === 'auto' ? autoRows : manualRows;
  $('add').hidden = adminRole !== 'owner' || mode !== 'manual' || $('tab-slides').hidden;
  const active = document.activeElement;
  const marker = keepFocus && active?.dataset?.k ? { k: active.dataset.k, start: active.selectionStart } : null;
  if (!list.length) {
    rows.replaceChildren(el('p', { class: 'ad-panel' }, mode === 'auto' ? 'No releases found in the YouTube feed right now.' : adminRole === 'owner' ? 'No slides yet. Click "Add slide".' : 'No slides yet.'));
    return;
  }
  rows.replaceChildren(...list.map((row, index) => {
    row.labelText = mode === 'auto' ? (index === 0 ? 'Latest release' : 'Recent release') : row.label;
    const key = i => `${index}-${i}`;
    const fields = el('div', { class: 'ad-fields' });
    const tag = (node, i) => { node.dataset.k = key(i); return node; };
    if (row.kind === 'auto') {
      fields.append(
        el('div', {}, el('b', {}, `${index + 1}. ${row.title}`)),
        toggle(row, 'hidden', 'Show in hero', true),
        field('Watch button link', tag(bound(row, 'link', { type: 'url', placeholder: 'YouTube link or any https link' }), 'l'), 'Empty = plays this video on the site. A YouTube link plays in the site player; other links open in a new tab.'),
        field('Button text', tag(bound(row, 'button', { type: 'text', maxLength: 20, placeholder: 'Watch' }), 'b')),
        focusField(row));
    } else {
      fields.append(
        toggle(row, 'enabled', 'Slide is on'),
        field('Title', tag(bound(row, 'title', { type: 'text', maxLength: 120, placeholder: 'Slide title (read by screen readers)' }), 't')),
        field('Small label', tag(bound(row, 'label', { type: 'text', maxLength: 40, placeholder: 'e.g. New release (optional)' }), 'a')),
        field('Watch button link', tag(bound(row, 'link', { type: 'url', placeholder: 'YouTube link or any https link' }), 'l'), 'A YouTube link plays in the site player; other links open in a new tab.'),
        field('Button text', tag(bound(row, 'button', { type: 'text', maxLength: 20, placeholder: 'Watch' }), 'b')),
        focusField(row),
        el('div', { class: 'ad-pair' }, field('Show from', tag(bound(row, 'from', { type: 'date' }), 'f')), field('Show until', tag(bound(row, 'to', { type: 'date' }), 'u'))),
        el('div', { class: 'ad-order' },
          el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', disabled: index === 0, onclick: () => { [manualRows[index - 1], manualRows[index]] = [manualRows[index], manualRows[index - 1]]; render(); } }, 'Move up'),
          el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', disabled: index === manualRows.length - 1, onclick: () => { [manualRows[index + 1], manualRows[index]] = [manualRows[index], manualRows[index + 1]]; render(); } }, 'Move down'),
          el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick: () => { if (confirm('Delete this slide?')) { manualRows.splice(index, 1); render(); } } }, 'Delete')));
    }
    fields.append(
      field('Trailer YouTube ID', tag(bound(row, 'trailer', { type: 'text', maxLength: 11 }), 'tr'),
        'Optional. Use a recent VARTA upload that YouTube allows to be embedded.'),
      el('div', { class: 'ad-pair' },
        field('Start time (IST)', tag(bound(row, 'startsAt', { type: 'datetime-local' }), 'st')),
        field('End time (IST)', tag(bound(row, 'endsAt', { type: 'datetime-local' }), 'et'))),
    );
    const off = row.kind === 'auto' ? row.hidden : row.enabled === false;
    return el('div', { class: `ad-row${off ? ' is-off' : ''}` }, coverBlock(row, index), fields);
  }));
  preserveReadOnly();
  if (marker) {
    const node = rows.querySelector(`[data-k="${marker.k}"]`);
    if (node) { node.focus(); try { node.setSelectionRange(marker.start, marker.start); } catch {} }
  }
}

function preserveReadOnly() {
  const readOnly = adminRole !== 'owner' || !publishingEnabled || !publishingState;
  for (const panel of ['slides', 'videos', 'series', 'site', 'media']) {
    for (const input of $(`tab-${panel}`).querySelectorAll('input, select, textarea')) {
      if (readOnly && !input.disabled) {
        input.disabled = true;
        input.dataset.editorDisabled = '';
      } else if (!readOnly && Object.hasOwn(input.dataset, 'editorDisabled')) {
        input.disabled = false;
        delete input.dataset.editorDisabled;
      }
    }
  }
}

// ---- media library ----
async function loadLibrary(into, onPick) {
  into.replaceChildren(el('p', { class: 'ad-msg' }, 'Loading…'));
  try {
    const { covers } = await api(publishingEnabled && publishingState ? 'covers?staged=1' : 'covers');
    for (const item of covers) if (item.staged) stagedPaths.add(item.path);
    if (!covers.length) return into.replaceChildren(el('p', { class: 'ad-msg' }, 'No covers uploaded yet.'));
    into.replaceChildren(...covers.map(item => {
      const image = el('img', { src: artworkSource(item.path), alt: '', loading: 'lazy' });
      const name = item.path.split('/').pop();
      if (onPick) return el('button', { class: 'ad-tile', type: 'button', onclick: () => onPick(item.path) }, image, el('small', {}, name));
      const buttons = [];
      if (publishingEnabled && publishingState) {
        if (item.staged && !publishingState.staged?.includes(item.path)) {
          buttons.push(el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick: () =>
            publishingAction(async () => {
              await changeDraft('include-artwork', { path: item.path });
              await loadLibrary(into);
            }) }, 'Include in draft'));
        }
        buttons.push(el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick: () =>
          publishingAction(async () => {
            if (!confirm(item.staged ? 'Discard this unused staged cover?' : 'Mark this cover for removal in the draft?')) return;
            const result = await api('covers', { method: 'DELETE', body: draftInput({ path: item.path, staged: Boolean(item.staged) }) });
            if (result.revision) acceptDraft(result);
            else stagedPaths.delete(item.path);
            await loadLibrary(into);
          }) }, item.staged ? 'Discard staged cover' : 'Remove in draft'));
      }
      const status = item.staged ? ' · Staged' : publishingState?.removals?.includes(item.path) ? ' · Pending removal' : '';
      return el('div', { class: 'ad-tile' }, image, el('small', {}, `${name} (${Math.round(item.size / 1024)} KB)${status}`), ...buttons);
    }));
  } catch (error) { into.replaceChildren(el('p', { class: 'ad-msg is-error' }, error.message)); }
}
function openPicker(row) {
  pickTarget = row;
  $('picker').showModal();
  loadLibrary($('pickerGrid'), path => { pickTarget.cover = path; $('picker').close(); render(); });
}

// ---- history ----
async function loadHistory() {
  const box = $('history');
  box.replaceChildren(el('p', { class: 'ad-msg' }, 'Loading…'));
  try {
    const { commits } = await api('history');
    box.replaceChildren(...commits.map(c => el('div', { class: 'ad-panel' },
      el('b', {}, c.message), el('small', { class: 'ad-msg' }, new Date(c.date).toLocaleString()),
      el('div', { class: 'ad-actions' },
        ...(publishingEnabled && publishingState ? [el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button',
          onclick: () => publishingAction(async () => {
            await changeDraft('restore', { target: c.sha });
            switchTab('publishing');
          }) }, 'Restore as draft')] : []),
        el('a', { class: 'ad-btn ad-ghost ad-small', href: c.url, target: '_blank', rel: 'noopener' }, 'View on GitHub')))));
  } catch (error) { box.replaceChildren(el('p', { class: 'ad-msg is-error' }, error.message)); }
}

// ---- data ----
let feed = [];
let feedPlaylists = [];
async function loadFeed() {
  try {
    const response = await fetch('/api/uploads', { signal: AbortSignal.timeout(15000) });
    const { channels } = await response.json();
    const channel = channels.find(c => c.id === 'UCwUs6lYQBYzfP1yheQXip4A');
    feedPlaylists = (channel?.playlists ?? []).filter(item => /^[\w-]{10,100}$/.test(item.id) && item.title);
    feed = (channel?.videos ?? [])
      .filter(v => v.embeddable !== false && videoIdPattern.test(v.id) && v.title)
      .sort((a, b) => (Date.parse(b.published) || 0) - (Date.parse(a.published) || 0));
  } catch { feed = []; feedPlaylists = []; }
}
async function refreshAuto() {
  if (!feed.length) await loadFeed();
  // Hidden releases stay in the list so they can be switched back on; the site fills their place with the next release.
  autoRows = feed.slice(0, 8).map(v => {
    const own = overrides[v.id] || {};
    return { kind: 'auto', id: v.id, title: v.title, thumb: `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`,
      cover: own.cover || '', link: own.link || '', button: own.button || '', hidden: own.hidden === true, focus: own.focus || 'center',
      trailer: own.trailer || '', startsAt: own.startsAt || '', endsAt: own.endsAt || '' };
  });
  render();
}
function applyConfig(config) {
  mode = config.mode === 'manual' ? 'manual' : 'auto';
  settings = { autoplay: config.autoplay !== false, interval: config.interval || 6.5 };
  overrides = config.overrides || {};
  manualRows = (config.slides || []).map(s => ({ kind: 'manual', title: s.title || '', label: s.label || '', link: s.link || '', button: s.button || '',
    cover: s.cover || '', focus: s.focus || 'center', enabled: s.enabled !== false, from: s.from || '', to: s.to || '',
    trailer: s.trailer || '', startsAt: s.startsAt || '', endsAt: s.endsAt || '',
    thumb: youtubeId(s.link) ? `https://i.ytimg.com/vi/${youtubeId(s.link)}/hqdefault.jpg` : '' }));
  document.querySelector(`input[name=mode][value=${mode}]`).checked = true;
  $('autoplay').checked = settings.autoplay;
  $('interval').value = settings.interval;
  $('shade').value = config.shade || 100;
  const note = config.announcement || {};
  $('annOn').checked = note.enabled === true; $('annText').value = note.text || ''; $('annLink').value = note.link || '';
  $('annFrom').value = note.from || ''; $('annTo').value = note.to || '';
  $('socIg').value = config.social?.instagram || ''; $('socFb').value = config.social?.facebook || '';
  for (const key of ['Latest', 'Popular', 'Playlists']) {
    const section = config.sections?.[key.toLowerCase()] || {};
    $(`sec${key}Show`).checked = section.show !== false;
    $(`sec${key}Title`).value = section.title || '';
  }
  site.hidden = new Set(config.hiddenVideos || []);
  site.pinned = [...(config.pinnedVideos || [])];
  homepageBuilder.load(config);
}

// ---- series ----
let seriesList = null;
let seriesBaseline = '';
function applySeries(list) {
  seriesList = list;
  seriesBaseline = JSON.stringify(list);
}
function seriesEditable() {
  return adminRole === 'owner' && publishingEnabled && Boolean(publishingState);
}
function reportSeries(message, kind) {
  say($('status'), message, kind);
}
const playlistReview = setupPlaylistReview({
  el, api, dialog: $('playlistDialog'), form: $('playlistForm'), playlist: $('playlistRef'),
  season: $('playlistSeason'), status: $('playlistStatus'), results: $('playlistResults'),
  submit: $('playlistImport'), close: $('playlistClose'), draftInput, report: reportSeries,
  canImport(item) {
    if (!seriesEditable()) return 'Owner access is required to import a playlist.';
    if (!item.id || JSON.stringify(seriesList) !== seriesBaseline) return 'Save your series edits before reviewing a playlist.';
    return '';
  },
  onSaved(data, focus) {
    acceptDraft(data);
    applySeries(data.catalogue.series);
    renderSeries(focus);
    reportSeries(data.added + ' episodes added to the draft. Preview it from Publishing.', 'ok');
  },
});
const editEpisodes = setupSeriesEditor({
  el, field, ratingField, youtubeId, videoTitle: id => feed.find(item => item.id === id)?.title,
  redraw: renderSeries, report: reportSeries, openImport: playlistReview.open,
});

async function loadSeries() {
  if (!seriesList) {
    try { applySeries((await api('catalogue')).catalogue.series); } catch (error) { return say($('status'), error.message, 'error'); }
  }
  if (!feed.length) await loadFeed();
  $('feedVideos').replaceChildren(...feed.map(v => el('option', { value: v.id, label: v.title })));
  renderSeries();
  preserveReadOnly();
}
function ratingField(item, label = 'Series age rating') {
  const control = el('select', {},
    el('option', { value: '', selected: !item.rating }, 'Unrated'),
    ...ageRatings.map(rating => el('option', { value: rating, selected: rating === item.rating }, rating)));
  control.setAttribute('aria-label', label);
  control.addEventListener('change', () => { item.rating = control.value; });
  return field(label, control);
}
function renderSeries(focus) {
  const box = $('seriesRows');
  if (!seriesList.length) return box.replaceChildren(el('p', { class: 'ad-panel' }, 'No series yet. Click "Add series".'));
  box.replaceChildren(...seriesList.map((item, index) => {
    const input = (key, props) => { const node = el('input', { value: item[key] ?? '', ...props }); node.addEventListener('input', () => { item[key] = node.value; }); return node; };
    const file = el('input', { type: 'file', accept: 'image/*', hidden: true });
    file.addEventListener('change', async () => {
      if (!file.files[0]) return;
      try { item.cover = await uploadCover(file.files[0], item.title || 'series'); renderSeries(); } catch (error) { say($('status'), error.message, 'error'); }
    });
    const published = el('input', { type: 'checkbox', checked: item.published !== false });
    published.addEventListener('change', () => { item.published = published.checked; });
    const cover = el('div', { class: 'ad-cover' },
      el('div', { class: 'ad-stage' }, item.cover ? el('img', { src: artworkSource(item.cover), alt: '' }) : el('div', { class: 'ad-empty' }, 'Uses first episode')),
      el('div', { class: 'ad-cover-actions' },
        el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick: () => file.click() }, 'Upload'),
        el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick: () => openPicker({ get cover() { return item.cover; }, set cover(v) { item.cover = v; renderSeries(); } }) }, 'Library'),
        ...(item.cover ? [el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick: () => { item.cover = ''; renderSeries(); } }, 'Remove')] : []), file));
    return el('div', { class: 'ad-row' }, cover, el('div', { class: 'ad-fields' },
      el('label', { class: 'ad-check' }, published, 'Published'),
      field('Title', input('title', { type: 'text', maxLength: 80 })), field('Genre', input('genre', { type: 'text', maxLength: 30, placeholder: 'e.g. Drama' })),
      ratingField(item), field('Year', input('year', { type: 'number', min: 1900, max: 2100 })), field('Description', input('description', { type: 'text', maxLength: 400 })),
      editEpisodes(item, seriesEditable()),
      el('div', { class: 'ad-order' },
        el('button', { class: 'ad-btn ad-ghost ad-small', type: 'button', onclick: () => { if (confirm(`Delete the series "${item.title || 'Untitled'}"?`)) { seriesList.splice(index, 1); renderSeries(); } } }, 'Delete series'))));
  }));
  preserveReadOnly();
  if (focus) box.querySelector(`[data-series-focus="${CSS.escape(focus)}"]`)?.focus();
}
function draftInput(fields = {}) {
  if (!publishingState) throw new Error('Load publishing status before editing.');
  return { revision: publishingState.revision, base: publishingState.base, ...fields };
}

function acceptDraft(data) {
  publishingState = { ...publishingState, ...data };
  for (const path of data.staged ?? []) stagedPaths.add(path);
}

async function refreshDraft() {
  const data = await api('drafts');
  stagedPaths = new Set(data.staged);
  acceptDraft(data);
  applyConfig(data.config);
  applySeries(data.catalogue.series);
  await refreshAuto();
  renderPublishing();
}

async function changeDraft(command, fields = {}) {
  const result = await api(`drafts/${command}`, { method: 'POST', body: draftInput(fields) });
  acceptDraft(result);
  if (result.config) {
    applyConfig(result.config);
    applySeries(result.catalogue.series);
    await refreshAuto();
  }
  renderPublishing();
}

const adminScheduling = setupAdminScheduling(api, el, say, () => publishingState, renderPublishing);

function renderPublishing() {
  const current = publishingState;
  const draft = current?.revision;
  const job = current?.job;
  const stale = Boolean(draft && current.base !== current.live);
  const preview = $('previewDraft');
  preview.hidden = !draft;
  $('deviceControls').hidden = !draft;
  setDeviceRevision(draft);
  if (draft) preview.href = `/admin/preview/?revision=${encodeURIComponent(draft)}`;
  $('approveDraft').hidden = !draft || current.approved || Boolean(job) || stale;
  const scheduled = adminScheduling.blocked();
  $('publishDraft').hidden = scheduled || (!job && (!draft || !current.approved || stale));
  $('publishDraft').textContent = job ? 'Retry publication' : 'Publish now';
  $('rebaseDraft').hidden = !stale || Boolean(job);
  $('recoveryPanel').hidden = scheduled || !current?.recovery || Boolean(job);
  $('restoreVersions').textContent = current?.recovery
    ? `Current ${current.live.slice(0, 8)} · Previous ${current.recovery.slice(0, 8)}` : '';
  $('publishVersion').textContent = draft ? `Revision ${draft.slice(0, 8)} · Based on ${current.base.slice(0, 8)}` : '';
  say($('publishingStatus'), !current ? 'Publishing status is unavailable. Refresh to try again.' :
    scheduled ? 'A schedule is pending. Cancel it before publishing immediately.' :
    job ? 'A publication is pending. Retry to finish it.' :
    stale ? 'Live content has changed. Rebase the draft and open a new preview.' :
    !draft ? 'Save changes in Homepage, Hero slides, Videos, Series or Site to start a draft.' :
    current.approved ? 'This revision is approved and ready to publish.' : 'Open the private preview, then approve this revision.');
  adminScheduling.render();
}

async function publishingAction(action) {
  if (publishingBusy) return;
  publishingBusy = true;
  const controls = [...document.querySelectorAll('#tab-publishing button:not([hidden])')]
    .filter(button => !button.closest('#schedulePanel'));
  controls.forEach(button => { button.disabled = true; });
  try { await action(); }
  catch (error) {
    say($('publishingStatus'), error.message, 'error');
    say($('status'), error.message, 'error');
  } finally {
    publishingBusy = false;
    controls.forEach(button => { button.disabled = false; });
  }
}

$('reloadDraft').addEventListener('click', () => publishingAction(async () => {
  await refreshDraft();
  await adminScheduling.load();
}));
$('approveDraft').addEventListener('click', () => publishingAction(async () => {
  await api('drafts/approve', { method: 'POST', body: draftInput() });
  publishingState.approved = true;
  renderPublishing();
  if (adminScheduling.blocked()) $('reloadDraft').focus();
  else $('publishDraft').focus();
}));
$('rebaseDraft').addEventListener('click', () => publishingAction(() => changeDraft('rebase')));
$('publishDraft').addEventListener('click', () => publishingAction(async () => {
  const job = publishingState.job;
  try {
    const recovery = job?.restore_source;
    let input = job?.revision ? { revision: job.revision } : draftInput();
    if (recovery) input = { target: recovery, base: job.base, confirmation: 'Restore previous live version' };
    await api(recovery ? 'drafts/recover' : 'drafts/publish', { method: 'POST', body: input });
  } catch (error) { await refreshDraft().catch(() => {}); throw error; }
  await refreshDraft();
  say($('publishingStatus'), 'Published to GitHub. The live site will update after its build finishes.', 'ok');
}));
$('recoverLive').addEventListener('click', () => publishingAction(async () => {
  if (!confirm(`Restore the previous live version ${publishingState.recovery.slice(0, 8)} now?`)) return;
  try {
    await api('drafts/recover', { method: 'POST', body: {
      target: publishingState.recovery, base: publishingState.live, confirmation: 'Restore previous live version',
    } });
  } catch (error) { await refreshDraft().catch(() => {}); throw error; }
  await refreshDraft();
  say($('publishingStatus'), 'Previous live version restored. The site will update after its build finishes.', 'ok');
}));

async function saveSeries() {
  if (seriesList.some(item => !item.title?.trim())) return say($('status'), 'Every series needs a title.', 'error');
  $('save').disabled = true;
  say($('status'), 'Saving series…');
  try {
    const data = await api('catalogue', { method: 'PUT', body: draftInput({ content: { series: seriesList.map(item => ({ ...item, year: Number(item.year) || 0 })) } }) });
    acceptDraft(data);
    applySeries(data.catalogue.series);
    renderSeries();
    say($('status'), 'Series draft saved. Preview it from Publishing.', 'ok');
  } catch (error) { say($('status'), error.message, 'error'); } finally { $('save').disabled = false; }
}

function sectionSettings() {
  return Object.fromEntries(['Latest', 'Popular', 'Playlists'].map(key => [
    key.toLowerCase(), { show: $(`sec${key}Show`).checked, title: $(`sec${key}Title`).value },
  ]));
}

async function save() {
  if (activeTab === 'series') return saveSeries();
  const list = mode === 'auto' ? autoRows : manualRows;
  for (const row of list) {
    if (!validLink(row.link || '')) return say($('status'), `Check the link for "${row.title || 'a slide'}". Use a YouTube link or one that starts with https://`, 'error');
  }
  if (manualRows.some(row => !row.title.trim())) return say($('status'), 'Every manual slide needs a title.', 'error');
  if (mode === 'manual' && !manualRows.some(row => row.enabled !== false)) return say($('status'), 'Turn on at least one slide, or switch to Automatic.', 'error');
  const next = { ...overrides };
  for (const row of autoRows) {
    const { cover, link, button, hidden, focus, trailer, startsAt, endsAt } = row;
    next[row.id] = { cover, link: link.trim(), button: button.trim(), hidden, focus, trailer, startsAt, endsAt };
  }
  const sections = sectionSettings();
  $('save').disabled = true;
  say($('status'), 'Saving…');
  try {
    const data = await api('config', { method: 'PUT', body: draftInput({ content: {
      mode, autoplay: $('autoplay').checked, interval: Number($('interval').value) || 6.5, shade: Number($('shade').value) || 100, overrides: next,
      slides: manualRows.map(({ title, label, cover, link, button, focus, enabled, from, to, trailer, startsAt, endsAt }) =>
        ({ title, label, cover, link, button, focus, enabled, from, to, trailer, startsAt, endsAt })),
      announcement: { enabled: $('annOn').checked, text: $('annText').value, link: $('annLink').value, from: $('annFrom').value, to: $('annTo').value },
      social: { instagram: $('socIg').value, facebook: $('socFb').value },
      sections, ...homepageBuilder.content(sections),
      hiddenVideos: [...site.hidden], pinnedVideos: site.pinned
    } }) });
    acceptDraft(data);
    applyConfig(data.config);
    await refreshAuto();
    renderVideos();
    if (activeTab === 'homepage') renderHomepage();
    renderOverview();
    say($('status'), 'Draft saved. Preview it from Publishing.', 'ok');
  } catch (error) {
    say($('status'), error.message, 'error');
  } finally {
    $('save').disabled = false;
  }
}

// ---- views ----
const ownerTabs = new Set(['editors', 'viewers', 'audit']);
const tabs = [...document.querySelectorAll('[data-tab]')];
const adminTools = setupAdminTools(api);
const adminAnalytics = setupAdminAnalytics(api, el, say);
const socialPublishing = setupSocialPublishing(api, el, say);
for (const tab of tabs) {
  tab.id = `open-${tab.dataset.tab}`;
  tab.setAttribute('aria-controls', `tab-${tab.dataset.tab}`);
  const panel = $(`tab-${tab.dataset.tab}`);
  panel.setAttribute('role', 'tabpanel');
  panel.setAttribute('aria-labelledby', tab.id);
}
let activeTab = 'overview';
function switchTab(name) {
  if (activeTab === 'social' && name !== 'social') socialPublishing.hide();
  activeTab = name;
  if (name === 'social' && location.hash !== '#social') history.replaceState(null, '', '#social');
  else if (name !== 'social' && location.hash === '#social') {
    history.replaceState(null, '', location.pathname + location.search);
  }
  for (const tab of tabs) {
    const current = tab.dataset.tab === name;
    tab.setAttribute('aria-selected', String(current));
    tab.tabIndex = current ? 0 : -1;
    $(`tab-${tab.dataset.tab}`).hidden = !current;
  }
  const editable = adminRole === 'owner' && publishingEnabled && Boolean(publishingState) && ['slides', 'videos', 'series', 'site', 'homepage'].includes(name);
  $('bar').hidden = !editable;
  $('add').hidden = !editable || name !== 'slides' || mode !== 'manual';
  if (name === 'overview') renderOverview();
  if (name === 'videos') renderVideos();
  if (name === 'homepage') renderHomepage();
  if (name === 'series') loadSeries();
  if (name === 'social') socialPublishing.load();
  if (name === 'media') loadLibrary($('library'));
  if (name === 'history') loadHistory();
  if (name === 'publishing') {
    renderPublishing();
    adminScheduling.load();
  }
  if (adminRole === 'owner' && adminToolsReady && ownerTabs.has(name)) adminTools.load(name);
  preserveReadOnly();
}

const numberFormat = new Intl.NumberFormat('en-IN');
function renderOverview() {
  const withViews = feed.filter(v => Number.isFinite(v.views));
  const total = withViews.reduce((sum, v) => sum + v.views, 0);
  const latest = feed[0];
  const stat = (value, name) => el('div', { class: 'ad-stat' }, el('b', {}, value), el('span', {}, name));
  $('stats').replaceChildren(
    stat(String(feed.length), 'Videos in the feed'),
    stat(withViews.length ? numberFormat.format(total) : '—', 'YouTube views (feed)'),
    stat(latest?.published ? new Date(latest.published).toLocaleDateString() : '—', 'Latest upload'),
    stat(mode === 'auto' ? 'Automatic' : 'Manual', 'Hero mode'),
    stat(String(site.hidden.size), 'Hidden videos'),
    stat(String(site.pinned.length), 'Pinned videos'),
    stat($('annOn').checked ? 'On' : 'Off', 'Announcement bar'));
  const top = [...withViews].sort((a, b) => b.views - a.views).slice(0, 5);
  $('topVideos').replaceChildren(...(top.length ? top.map(v => el('div', {}, el('b', {}, v.title), el('span', {}, `${numberFormat.format(v.views)} views`)))
    : [el('p', { class: 'ad-msg' }, feed.length ? 'View counts are not available in the feed.' : 'The video feed is not available right now.')]));
  if (adminRole === 'owner') adminAnalytics.load();
}

function renderHomepage() {
  homepageBuilder.syncVisibility(sectionSettings());
  homepageBuilder.syncChoices({
    videos: feed.filter(item => !site.hidden.has(item.id)), playlists: feedPlaylists,
    series: (seriesList ?? []).filter(item => item.published !== false && item.id),
  });
  homepageBuilder.render();
}

function renderVideos() {
  const box = $('videoRows');
  if (!feed.length) return box.replaceChildren(el('p', { class: 'ad-panel' }, 'The video feed is not available right now.'));
  box.replaceChildren(...feed.map(v => {
    const hide = el('input', { type: 'checkbox', checked: site.hidden.has(v.id) });
    hide.addEventListener('change', () => { if (hide.checked) { site.hidden.add(v.id); site.pinned = site.pinned.filter(id => id !== v.id); } else site.hidden.delete(v.id); renderVideos(); });
    const pin = el('input', { type: 'checkbox', checked: site.pinned.includes(v.id), disabled: site.hidden.has(v.id) });
    pin.addEventListener('change', () => {
      if (pin.checked) { if (site.pinned.length >= 6) { pin.checked = false; return say($('status'), 'You can pin up to 6 videos.', 'error'); } site.pinned.push(v.id); }
      else site.pinned = site.pinned.filter(id => id !== v.id);
      renderVideos();
    });
    const meta = [v.published ? new Date(v.published).toLocaleDateString() : '', Number.isFinite(v.views) ? `${numberFormat.format(v.views)} views` : ''].filter(Boolean).join(' · ');
    return el('div', { class: 'ad-vid' }, el('img', { src: `https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`, alt: '', loading: 'lazy' }),
      el('div', {}, el('b', {}, v.title), el('br'), el('small', {}, meta),
        el('div', { class: 'ad-actions' }, el('label', { class: 'ad-check' }, hide, 'Hide from site'), el('label', { class: 'ad-check' }, pin, site.pinned.includes(v.id) ? `Pinned (#${site.pinned.indexOf(v.id) + 1})` : 'Pin to top'))));
  }));
}

function showLogin() {
  playlistReview.dismiss();
  setDeviceRevision(null);
  homepageBuilder.clear();
  adminScheduling.clear();
  adminTools.clear();
  adminAnalytics.clear();
  socialPublishing.clear();
  seriesList = null;
  adminRole = null;
  adminToolsReady = false;
  publishingEnabled = false;
  publishingState = null;
  stagedPaths.clear();
  loginEmail = '';
  $('app').hidden = true;
  $('signOut').hidden = true;
  $('login').hidden = false;
  $('emailForm').hidden = false;
  $('codeForm').hidden = true;
}
async function showApp(info) {
  adminScheduling.clear();
  adminTools.clear();
  adminAnalytics.clear();
  socialPublishing.clear();
  for (const input of document.querySelectorAll('[data-editor-disabled]')) {
    input.disabled = false;
    delete input.dataset.editorDisabled;
  }
  adminRole = info.role;
  adminToolsReady = Boolean(info.adminToolsReady);
  publishingEnabled = adminRole === 'owner' && Boolean(info.publishingReady);
  publishingState = null;
  stagedPaths.clear();
  $('app').dataset.role = adminRole;
  $('adminAccess').textContent = adminRole === 'editor' ? 'Editor · Read-only access' :
    adminToolsReady ? 'Owner' : 'Owner · Apply migration 0002 to enable Editors, viewer data tools, and audit.';
  for (const tab of tabs) if (ownerTabs.has(tab.dataset.tab)) tab.hidden = adminRole !== 'owner' || !adminToolsReady;
  $('open-publishing').hidden = !publishingEnabled;
  $('open-social').hidden = adminRole !== 'owner';
  $('open-homepage').hidden = !publishingEnabled;
  $('save').hidden = !publishingEnabled;
  $('addSeries').hidden = !publishingEnabled;
  $('libUploadBtn').hidden = !publishingEnabled;
  if (adminRole === 'owner' && adminToolsReady && !publishingEnabled) {
    $('adminAccess').textContent = 'Owner · Apply migration 0004 to enable draft publishing.';
  }
  $('libUpload').hidden = true;
  say($('status'), 'Loading…');
  $('login').hidden = true;
  $('app').hidden = false;
  $('signOut').hidden = false;
  if (publishingEnabled) await refreshDraft().catch(error => say($('publishingStatus'), error.message, 'error'));
  if (!publishingState) {
    const { config } = await api('config');
    applyConfig(config);
    await refreshAuto();
  }
  switchTab(adminRole === 'owner' && location.hash === '#social' ? 'social' : 'overview');
  say($('status'), '');
}

$('emailForm').addEventListener('submit', async event => {
  event.preventDefault();
  say($('loginMsg'), 'Sending code…');
  try {
    loginEmail = $('email').value.trim();
    ({ challenge } = await api('request-code', { method: 'POST', body: { email: loginEmail } }));
    $('emailForm').hidden = true;
    $('codeForm').hidden = false;
    $('code').focus();
    say($('loginMsg'), 'If that address is allowed, a code is on its way.');
  } catch (error) { say($('loginMsg'), error.message, 'error'); }
});
$('codeForm').addEventListener('submit', async event => {
  event.preventDefault();
  say($('loginMsg'), 'Checking…');
  try {
    const info = await api('verify', { method: 'POST', body: { challenge, email: loginEmail, code: $('code').value } });
    $('code').value = '';
    say($('loginMsg'), '');
    await showApp(info);
  } catch (error) { say($('loginMsg'), error.message, 'error'); }
});
$('back').addEventListener('click', showLogin);
$('signOut').addEventListener('click', async () => { try { await api('logout', { method: 'POST' }); } catch {} showLogin(); });
$('save').addEventListener('click', save);
$('addSeries').addEventListener('click', () => { seriesList.push({ id: '', title: '', description: '', genre: '', year: 0, cover: '', published: true, episodes: [] }); renderSeries(); });
$('add').addEventListener('click', () => {
  if (manualRows.length >= MAX_MANUAL) return say($('status'), `Up to ${MAX_MANUAL} slides.`, 'error');
  manualRows.push({ kind: 'manual', title: '', label: '', link: '', button: '', cover: '', enabled: true, from: '', to: '', thumb: '' });
  render();
});
document.querySelectorAll('input[name=mode]').forEach(input => input.addEventListener('change', () => { mode = input.value; render(false); }));
for (const tab of tabs) {
  tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  tab.addEventListener('keydown', event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const visible = tabs.filter(item => !item.hidden);
    const index = visible.indexOf(tab);
    const direction = event.key === 'ArrowLeft' ? -1 : 1;
    const next = event.key === 'Home' ? visible[0] : event.key === 'End' ? visible.at(-1) :
      visible[(index + direction + visible.length) % visible.length];
    event.preventDefault();
    switchTab(next.dataset.tab);
    next.focus();
  });
}
$('pickerClose').addEventListener('click', () => $('picker').close());
$('libUploadBtn').addEventListener('click', () => $('libUpload').click());
$('libUpload').addEventListener('change', async event => {
  const file = event.target.files[0];
  if (!file) return;
  try { await uploadCover(file); loadLibrary($('library')); } catch (error) { say($('status'), error.message, 'error'); }
  event.target.value = '';
});

try {
  const info = await (await fetch('/api/admin/session', { credentials: 'same-origin' })).json();
  $('setup').hidden = info.ready === true;
  if (info.signedIn) await showApp(info);
} catch { say($('loginMsg'), 'Could not reach the admin service.', 'error'); }
