import { viewerState, visibleToProfile } from './screen-viewer-state.js';
import { findTitles, isNewRelease, searchEntries, searchFilters } from './screen-discovery.js?v=2';
import { searchHistory } from './screen-search-history.js?v=1';
import { titleUrl } from './screen-catalogue.js?v=3';
import { enablePreview, stopPreview, verifiedPreview } from './screen-preview.js?v=2';

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function resultImage(item, type) {
  const cover = item.cover;
  if (typeof cover === 'string' && /^\/assets\/covers\/[\w.-]+\.(?:webp|jpg|png)$/.test(cover)) return cover;
  const thumbnail = item.thumbnail;
  if (typeof thumbnail === 'string' && /^https:\/\/(?:i|i9)\.ytimg\.com\//.test(thumbnail)) return thumbnail;
  const id = type === 'series' ? item.show.episodes[0]?.video : item.id;
  return type === 'playlist' ? '/assets/images/screen-hero.webp' : `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
}

export function setupSearch(openPlaylist, isPlayerOpen) {
  const toggle = document.querySelector('[data-screen-search]');
  const dialog = document.querySelector('[data-search-dialog]');
  if (!toggle || !dialog) return () => {};

  const mobile = document.querySelector('[data-mobile-search]');
  const input = dialog.querySelector('[data-search-input]');
  const form = dialog.querySelector('[data-search-form]');
  const list = dialog.querySelector('[data-search-results]');
  const status = dialog.querySelector('[data-search-status]');
  const filters = [...dialog.querySelectorAll('[data-search-filter]')];
  const recent = dialog.querySelector('[data-search-recent]');
  const recentItems = dialog.querySelector('[data-search-recent-items]');
  const clearRecent = dialog.querySelector('[data-search-clear]');
  const resetFilters = dialog.querySelector('[data-search-reset]');
  let storage;
  try { storage = window.localStorage; } catch {}
  const history = searchHistory(storage);
  let trigger = toggle;
  let state;
  let entries = [];
  let videos = [];
  let inputTimer;
  let isComposing = false;

  function updateRecent(show) {
    const stored = show ? history.recent() : [];
    recent.hidden = !stored.length;
    const signature = JSON.stringify(stored);
    if (recentItems.dataset.signature === signature) return;
    recentItems.dataset.signature = signature;
    recentItems.replaceChildren(...stored.map(query => {
      const button = element('button', 'screen-button screen-button--outline', query);
      button.type = 'button';
      button.addEventListener('click', () => {
        input.value = query;
        history.remember(query);
        input.focus();
        render();
      });
      return button;
    }));
  }

  function renderFilters() {
    const options = searchFilters(entries);
    for (const select of filters) {
      const key = select.dataset.searchFilter;
      const label = select.closest('label');
      const selected = select.value;
      const previous = select.dataset.options;
      const items = options[key] ?? [];
      const signature = JSON.stringify(items);
      if (previous === signature) continue;
      select.dataset.options = signature;
      label.hidden = !items.length;
      if (!items.length && select === document.activeElement) input.focus();
      select.replaceChildren(new Option('Any', ''), ...items.map(([value, text]) => new Option(text, value)));
      if (items.some(([value]) => value === selected)) select.value = selected;
    }
  }

  function resultRow(entry) {
    const { item, type, label, year, genre } = entry;
    const row = element('li');
    const playlist = type === 'playlist';
    const control = element(playlist && item.embeddable !== false ? 'button' : 'a', 'screen-search-result');
    control.dataset.searchResult = `${type}:${item.id}`;
    const text = element('span', 'screen-search-result-title', item.title);
    const metadata = [label, year, genre].filter(Boolean);
    if (type === 'series') metadata.push(`${item.show.episodes.length} ${item.show.episodes.length === 1 ? 'episode' : 'episodes'}`);
    if (type === 'episode' && item.show?.title) metadata.push(item.show.title);
    if (isNewRelease(item.published)) text.append(element('span', 'screen-badge', 'New'));
    const thumbnail = element('img', 'screen-search-thumbnail');
    thumbnail.alt = '';
    thumbnail.width = 144;
    thumbnail.height = 81;
    thumbnail.loading = 'lazy';
    thumbnail.src = resultImage(item, type);
    thumbnail.addEventListener('error', () => { thumbnail.src = '/assets/images/screen-hero.webp'; }, { once: true });
    const copy = element('span', 'screen-search-copy');
    copy.append(text, element('small', '', metadata.join(' · ')));
    control.append(thumbnail, copy);
    if (control.tagName === 'A') {
      control.href = playlist ? `https://www.youtube.com/playlist?list=${item.id}` : titleUrl(item.id);
      control.addEventListener('click', () => history.remember(input.value));
      control.addEventListener('auxclick', event => { if (event.button === 1) history.remember(input.value); });
    } else {
      control.type = 'button';
      control.addEventListener('click', () => {
        history.remember(input.value);
        dialog.close();
        openPlaylist(item, trigger);
      });
    }
    if (!playlist) enablePreview(control, verifiedPreview(videos, item.trailer, item.id), item.title);
    row.append(control);
    return row;
  }

  function render() {
    clearTimeout(inputTimer);
    stopPreview();
    const focusedResult = document.activeElement?.dataset.searchResult;
    const selected = Object.fromEntries(filters.filter(select => !select.closest('label').hidden)
      .map(select => [select.dataset.searchFilter, select.value]));
    const filtered = Object.values(selected).some(Boolean);
    const hasQuery = Boolean(input.value.trim());
    const searching = hasQuery || filtered;
    const results = searching ? findTitles(entries, input.value, selected) : [];
    const visible = results.slice(0, 30);
    const partial = state?.delayed && entries.length > 0;
    resetFilters.hidden = !filtered;
    updateRecent(!searching);
    list.replaceChildren(...visible.map(resultRow));
    if (focusedResult) {
      const match = [...list.querySelectorAll('[data-search-result]')].find(node => node.dataset.searchResult === focusedResult);
      (match ?? input).focus();
    }
    let message = '';
    if (searching) {
      if (!state) message = 'Loading the catalogue…';
      else if (!entries.length && state.delayed) message = 'The catalogue is temporarily unavailable. Try again shortly.';
      else if (!results.length) message = '0 results. No titles match your search.';
      else if (visible.length < results.length) message = `Showing ${visible.length} of ${results.length} results.`;
      else message = `${results.length} ${results.length === 1 ? 'result' : 'results'}.`;
      if (partial) message += ' Some uploads or playlists are temporarily unavailable.';
    }
    if (status.textContent !== message) status.textContent = message;
  }

  const visibleTrigger = () => [trigger, toggle, mobile].find(button => button?.getClientRects().length);
  function open(button) {
    trigger = button;
    renderFilters();
    render();
    if (!dialog.open) dialog.showModal();
    input.focus();
  }

  toggle.hidden = false;
  toggle.addEventListener('click', () => open(toggle));
  mobile?.addEventListener('click', event => {
    event.preventDefault();
    open(mobile);
  });

  function queueSearch() {
    clearTimeout(inputTimer);
    if (!isComposing) inputTimer = setTimeout(render, 180);
  }
  input.addEventListener('input', queueSearch);
  input.addEventListener('compositionstart', () => {
    isComposing = true;
    clearTimeout(inputTimer);
  });
  input.addEventListener('compositionend', () => {
    isComposing = false;
    queueSearch();
  });
  form.addEventListener('submit', event => {
    event.preventDefault();
    history.remember(input.value);
    render();
  });
  for (const select of filters) select.addEventListener('change', render);
  resetFilters.addEventListener('click', () => {
    for (const select of filters) select.value = '';
    input.focus();
    render();
  });
  clearRecent.addEventListener('click', () => {
    history.clear();
    input.focus();
    render();
  });

  // showModal keeps everything outside the dialog inert. Explicit wrapping
  // keeps Tab on the search controls at either end of the dialog as well.
  dialog.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      dialog.close();
      return;
    }
    if (event.key !== 'Tab') return;
    const stops = [...dialog.querySelectorAll('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled])')]
      .filter(node => node.getClientRects().length);
    const first = stops[0];
    const last = stops.at(-1);
    if (event.shiftKey && event.target === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && event.target === last) {
      event.preventDefault();
      first.focus();
    }
  });
  dialog.addEventListener('close', () => {
    clearTimeout(inputTimer);
    stopPreview();
    if (!isPlayerOpen()) visibleTrigger()?.focus();
  });

  if (new URLSearchParams(location.search).has('search')) open(visibleTrigger());
  return (source, config, catalogue) => {
    // If the page lost its feed, don't expose titles with an unknown hide state.
    state = { delayed: !source || source.videosDelayed || source.playlistsDelayed };
    entries = source ? searchEntries(source, config, catalogue).filter(entry =>
      !viewerState.ageLimit || (entry.type !== 'playlist' && visibleToProfile(entry.item))) : [];
    videos = source?.videos ?? [];
    if (dialog.open) {
      renderFilters();
      render();
    }
  };
}
