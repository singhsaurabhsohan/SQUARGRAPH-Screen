import { permitsTitle } from './screen-age.js';

const marker = 'varta-profile-guard-v1';
let active = null;
let signedIn = false;
let fallbackLimit;
try { fallbackLimit = localStorage.getItem(marker) || null; } catch {}

export const viewerState = {
  get active() { return active; },
  get signedIn() { return signedIn; },
  get ageLimit() { return active?.ageLimit ?? (!active ? fallbackLimit : null); },
  get autoplay() { return active?.autoplay !== false; },
  update(profile, signed, confirmed = true) {
    active = profile;
    signedIn = signed;
    if (!confirmed) return;
    fallbackLimit = profile?.ageLimit || null;
    try {
      if (fallbackLimit) localStorage.setItem(marker, fallbackLimit);
      else localStorage.removeItem(marker);
    } catch {}
  },
};

export const visibleToProfile = item => permitsTitle(viewerState.ageLimit, item?.rating);
