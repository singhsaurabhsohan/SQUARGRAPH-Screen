const storageKey = 'sqg-screen-library-v1';
const videoId = /^[\w-]{11}$/;
const playlistId = /^[\w-]{10,100}$/;
const seriesId = /^[a-z0-9-]{1,80}$/;
let state = { saved: [], history: [] };

function isTitle(entry) {
  if (!entry || typeof entry.id !== 'string' || typeof entry.title !== 'string') return false;
  return (entry.field === 'videos' && videoId.test(entry.id)) || (entry.field === 'playlists' && playlistId.test(entry.id)) || (entry.field === 'series' && seriesId.test(entry.id));
}

try {
  const raw = JSON.parse(localStorage.getItem(storageKey) || '{}');
  state = {
    saved: (Array.isArray(raw.saved) ? raw.saved : []).filter(isTitle).slice(0, 60),
    history: (Array.isArray(raw.history) ? raw.history : []).filter(entry => isTitle(entry) && entry.field === 'videos' && Number.isFinite(entry.position)).slice(0, 24),
  };
} catch {}

function save(reason) {
  try { localStorage.setItem(storageKey, JSON.stringify(state)); } catch {}
  document.dispatchEvent(new CustomEvent('screen-library-change', { detail: reason }));
}

function entryFor(item, field) {
  return { id: item.id, field, title: item.title.slice(0, 220), channel: item.channel?.slice(0, 100) || '', embeddable: item.embeddable !== false };
}

function mergeUnique(first, second, limit, key) {
  const seen = new Set();
  return [...first, ...second].filter(entry => { const k = key(entry); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, limit);
}

export const library = {
  snapshot() { return { saved: state.saved, history: state.history }; },
  // Merge another copy (from a viewer account) into this device: union, local entries win.
  merge(remote) {
    const saved = (Array.isArray(remote?.saved) ? remote.saved : []).filter(isTitle);
    const history = (Array.isArray(remote?.history) ? remote.history : []).filter(entry => isTitle(entry) && entry.field === 'videos' && Number.isFinite(entry.position));
    state = {
      saved: mergeUnique(state.saved, saved, 60, e => `${e.field}:${e.id}`),
      history: mergeUnique(state.history, history, 24, e => e.id),
    };
    save('sync');
  },
  get saved() { return state.saved; },
  get history() { return state.history; },
  has(item, field) { return state.saved.some(entry => entry.id === item.id && entry.field === field); },
  position(item) { return state.history.find(entry => entry.id === item.id)?.position ?? 0; },
  toggle(item, field) {
    if (!isTitle({ ...item, field })) return false;
    const present = this.has(item, field);
    state.saved = present ? state.saved.filter(entry => !(entry.id === item.id && entry.field === field)) : [entryFor(item, field), ...state.saved].slice(0, 60);
    save('saved');
    return !present;
  },
  progress(item, current, duration) {
    if (!isTitle({ ...item, field: 'videos' }) || !Number.isFinite(current) || !Number.isFinite(duration) || duration <= 0) return;
    if (current < 8) return;
    if (current / duration >= .97 || duration - current < 4) {
      this.clear(item.id);
      return;
    }
    const entry = { ...entryFor(item, 'videos'), position: Math.floor(current), duration: Math.floor(duration) };
    if (state.history.some(value => value.id === entry.id && value.position === entry.position && value.duration === entry.duration)) return;
    state.history = [entry, ...state.history.filter(value => value.id !== item.id)].slice(0, 24);
    save('history');
  },
  clear(id) {
    const previous = state.history.length;
    state.history = state.history.filter(entry => entry.id !== id);
    if (state.history.length !== previous) save('history');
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
  function savePosition() {
    if (finished || !hasPlayed) return;
    lastSaved = Date.now();
    try { library.progress(item, controller?.getCurrentTime?.(), controller?.getDuration?.()); } catch {}
  }
  function saveWhenHidden() {
    if (document.hidden) savePosition();
  }
  loadIframeApi().then(YT => {
    if (stopped || !frame.isConnected) return;
    controller = new YT.Player(frame, { events: {
      onStateChange(event) {
        if (stopped) return;
        clearInterval(interval);
        if (event.data === 0) {
          finished = true;
          library.clear(item.id);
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
  window.addEventListener('pagehide', savePosition, { capture: true });
  return () => {
    stopped = true;
    savePosition();
    clearInterval(interval);
    document.removeEventListener('visibilitychange', saveWhenHidden, { capture: true });
    window.removeEventListener('pagehide', savePosition, { capture: true });
    try { controller?.destroy(); } catch {}
  };
}
