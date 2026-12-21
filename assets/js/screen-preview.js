import { videoId } from './screen-catalogue.js?v=2';

const hoverDelay = 700;
const previewLifetime = 12_000;
let pending;
let ending;
let overlay;
let inputMode;

export function stopPreview() {
  clearTimeout(pending);
  clearTimeout(ending);
  overlay?.remove();
  overlay = undefined;
}

export function verifiedPreview(videos, ...ids) {
  return ids.find(id => typeof id === 'string' && videoId.test(id) && videos.some(video =>
    video.id === id && video.embeddable === true && video.embedVerified === true));
}

export function enablePreview(target, id, title) {
  if (!id) return;
  if (!inputMode) {
    inputMode = matchMedia('(min-width: 681px) and (hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)');
    inputMode.addEventListener('change', stopPreview);
    document.addEventListener('visibilitychange', stopPreview);
    document.addEventListener('pointerdown', stopPreview, { passive: true });
    document.addEventListener('keydown', stopPreview);
    window.addEventListener('scroll', stopPreview, { capture: true, passive: true });
    window.addEventListener('resize', stopPreview, { passive: true });
    window.addEventListener('blur', stopPreview);
  }
  target.addEventListener('pointerenter', event => {
    if (event.pointerType !== 'mouse' || !inputMode.matches || document.hidden || navigator.connection?.saveData) return;
    stopPreview();
    pending = setTimeout(() => {
      if (!target.isConnected || !inputMode.matches || document.hidden || navigator.connection?.saveData) return;
      const rect = target.getBoundingClientRect();
      const width = 360;
      const height = 205;
      if (innerHeight < height + 16) return;
      const overlayLeft = Math.max(8, Math.min(rect.left, innerWidth - width - 8));
      const overlayTop = Math.max(8, Math.min(rect.top, innerHeight - height - 8));
      const url = new URL(`https://www.youtube-nocookie.com/embed/${id}`);
      url.search = new URLSearchParams({ autoplay: '1', mute: '1', playsinline: '1', end: '10', controls: '0' });
      overlay = document.createElement('iframe');
      overlay.src = url.href;
      overlay.title = `Muted preview of ${title}`;
      overlay.className = 'screen-hover-preview';
      overlay.tabIndex = -1;
      overlay.setAttribute('aria-hidden', 'true');
      overlay.referrerPolicy = 'strict-origin-when-cross-origin';
      overlay.allow = 'autoplay';
      overlay.style.left = `${overlayLeft}px`;
      overlay.style.top = `${overlayTop}px`;
      (target.closest('dialog[open]') ?? document.body).append(overlay);
      ending = setTimeout(stopPreview, previewLifetime);
    }, hoverDelay);
  });
  target.addEventListener('pointerleave', stopPreview);
}
