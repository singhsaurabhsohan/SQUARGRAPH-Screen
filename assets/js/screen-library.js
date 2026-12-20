import { addLibraryEntry, cleanProfileLibrary, emptyProfileLibrary, entryKey, mergeProfileLibrary, removeLibraryEntry } from './screen-profile-library.js';
import { playbackAnalytics } from './screen-analytics.js';

const storageKey = 'sqg-screen-library-v1';
let guest = emptyProfileLibrary();
let state = guest;
let profileActive = false;

try { guest = cleanProfileLibrary(JSON.parse(localStorage.getItem(storageKey) || '{}')); state = guest; } catch {}

function save(reason) {
  if (!profileActive) {
    guest = state;
    try { localStorage.setItem(storageKey, JSON.stringify(guest)); } catch {}
  }
  document.dispatchEvent(new CustomEvent('screen-library-change', { detail: reason }));
}

function entryFor(item, field) {
  return { id: item.id, field, title: item.title, channel: item.channel, embeddable: item.embeddable };
}

function update(next, reason) {
  if (JSON.stringify(state) === JSON.stringify(next)) return;
  state = next;
  save(reason);
}

function mutation(change, reason) {
  try { update(change(), reason); }
  catch (error) { document.dispatchEvent(new CustomEvent('screen-library-error', { detail: error.message })); }
}

export const library = {
  snapshot() {
    const legacy = ({ updatedAt, ...entry }) => entry;
    return { saved: state.saved.map(legacy), history: state.history.map(legacy) };
  },
  profileSnapshot() { return state; },
  useProfile(data) {
    profileActive = true;
    update(cleanProfileLibrary(data), 'sync');
  },
  useGuest() {
    profileActive = false;
    update(guest, 'sync');
  },
  merge(remote) {
    try { update(mergeProfileLibrary(remote, state), 'sync'); } catch {}
  },
  get saved() { return state.saved; },
  get history() { return state.history; },
  has(item, field) { return state.saved.some(entry => entryKey(entry) === entryKey({ id: item.id, field })); },
  position(item) { return state.history.find(entry => entry.id === item.id)?.position ?? 0; },
  watched(item) { return state.watched.some(entry => entry.id === item.id); },
  toggle(item, field) {
    const entry = entryFor(item, field);
    mutation(() => this.has(item, field) ? removeLibraryEntry(state, 'saved', entry) : addLibraryEntry(state, 'saved', entry), 'saved');
    return this.has(item, field);
  },
  progress(item, current, duration) {
    if (!Number.isFinite(current) || !Number.isFinite(duration) || duration <= 0 || current < 8) return;
    if (current / duration >= .97 || duration - current < 4) {
      this.markWatched(item);
      return;
    }
    const entry = { ...entryFor(item, 'videos'), position: Math.floor(current), duration: Math.floor(duration) };
    if (state.history.some(value => value.id === entry.id && value.position === entry.position && value.duration === entry.duration)) return;
    mutation(() => addLibraryEntry(state, 'history', entry), 'history');
  },
  markWatched(item) {
    const entry = entryFor(item, 'videos');
    if (this.watched(item) && !this.position(item)) return;
    const now = Date.now();
    mutation(() => mergeProfileLibrary(state, {
      watched: [{ ...entry, updatedAt: now }],
      removed: [{ list: 'history', id: entry.id, field: entry.field, updatedAt: now }],
    }, now), 'history');
  },
  clear(id) {
    if (!state.history.some(entry => entry.id === id)) return;
    mutation(() => removeLibraryEntry(state, 'history', { id, field: 'videos' }), 'history');
  },
};

let iframeApi;
function loadIframeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (!iframeApi) {
    iframeApi = new Promise((resolve, reject) => {
      const previous = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        previous?.();
        resolve(window.YT);
      };
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      script.onerror = () => {
        iframeApi = null;
        script.remove();
        reject(new Error('YouTube player controls unavailable'));
      };
      document.head.append(script);
    });
  }
  return iframeApi;
}

export function trackPlayback(frame, item, onEnded) {
  let controller;
  let interval;
  let stopped = false;
  let finished = false;
  let hasPlayed = false;
  let lastSaved = 0;
  let playing = false;
  const analytics = playbackAnalytics(item.id, () => ({
    time: controller?.getCurrentTime?.(), rate: controller?.getPlaybackRate?.(),
  }));
  function savePosition() {
    if (finished || !hasPlayed) return;
    lastSaved = Date.now();
    try { library.progress(item, controller?.getCurrentTime?.(), controller?.getDuration?.()); } catch {}
  }
  function saveWhenHidden() {
    if (document.hidden) {
      savePosition();
      analytics?.stop();
    } else if (playing) analytics?.start();
  }
  function onPageHide() {
    savePosition();
    analytics?.stop();
  }
  function onPageShow() {
    if (playing) analytics?.start();
  }
  loadIframeApi().then(YT => {
    if (stopped || !frame.isConnected) return;
    controller = new YT.Player(frame, { events: {
      onStateChange(event) {
        if (stopped) return;
        clearInterval(interval);
        playing = event.data === 1;
        if (playing) analytics?.start();
        else analytics?.stop();
        if (event.data === 0) {
          finished = true;
          library.markWatched(item);
          try { onEnded?.(); } catch {}
        } else if (event.data === 1) {
          finished = false;
          hasPlayed = true;
          interval = setInterval(() => {
            if (Date.now() - lastSaved >= 30_000) savePosition();
          }, 30_000);
        } else if (event.data === 2) savePosition();
      },
    } });
  }).catch(() => {});
  document.addEventListener('visibilitychange', saveWhenHidden, { capture: true });
  window.addEventListener('pagehide', onPageHide, { capture: true });
  window.addEventListener('pageshow', onPageShow);
  function stop() {
    stopped = true;
    onPageHide();
    clearInterval(interval);
    document.removeEventListener('visibilitychange', saveWhenHidden, { capture: true });
    window.removeEventListener('pagehide', onPageHide, { capture: true });
    window.removeEventListener('pageshow', onPageShow);
    try { controller?.destroy(); } catch {}
  }
  stop.playhead = () => {
    try { return { time: controller?.getCurrentTime?.(), duration: controller?.getDuration?.() }; }
    catch { return {}; }
  };
  return stop;
}
