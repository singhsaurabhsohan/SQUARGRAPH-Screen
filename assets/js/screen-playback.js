import { screenIcon } from './screen-icons.js';

export function startAt(value, duration) {
  if (!/^(0|[1-9]\d*)$/.test(value ?? '') || !Number.isFinite(duration) || duration <= 0) return null;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds < duration ? seconds : null;
}

export function shareTime(playhead, knownDuration) {
  const position = playhead?.time;
  if (!Number.isFinite(position) || position < 0) return null;
  return startAt(String(Math.floor(position)), knownDuration || playhead.duration);
}

export function shareAction(url, label, playhead = null, knownDuration) {
  const box = document.createElement('span');
  box.className = 'screen-share-action';
  const button = document.createElement('button');
  const feedback = document.createElement('span');
  feedback.setAttribute('role', 'status');
  feedback.className = 'screen-action-status';
  button.type = 'button';
  button.className = 'screen-button screen-button--outline';
  button.append(screenIcon('link'), document.createTextNode(label));
  button.addEventListener('click', async () => {
    const link = new URL(url, location.origin);
    if (playhead && !Number.isFinite(knownDuration)) {
      feedback.textContent = 'Start-time sharing is unavailable for this title.';
      return;
    }
    const seconds = playhead ? shareTime(playhead(), knownDuration) : null;
    if (playhead && seconds === null) {
      feedback.textContent = 'Play the video to share its current time.';
      return;
    }
    if (seconds !== null) link.searchParams.set('t', String(seconds));
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(link.href);
        feedback.textContent = 'Link copied';
      } else if (navigator.share) await navigator.share({ url: link.href });
      else feedback.textContent = link.href;
    } catch (error) {
      if (error.name !== 'AbortError') feedback.textContent = 'Could not share the link.';
    }
  });
  box.append(button, feedback);
  return box;
}

export function queueEpisode(container, next, playNext) {
  const notice = document.createElement('div');
  notice.className = 'screen-next-episode';
  const heading = document.createElement('p');
  heading.setAttribute('role', 'status');
  heading.textContent = `Next episode in 5 seconds: ${next.title}`;
  const timer = document.createElement('span');
  timer.setAttribute('aria-hidden', 'true');
  let seconds = 5;
  timer.textContent = '5';
  const cancelButton = document.createElement('button');
  cancelButton.type = 'button';
  cancelButton.className = 'screen-button screen-button--outline';
  cancelButton.textContent = 'Cancel';
  const playButton = document.createElement('button');
  playButton.type = 'button';
  playButton.className = 'screen-button screen-button--primary';
  playButton.textContent = 'Play next now';
  let timerId;
  function dispose() {
    clearInterval(timerId);
    document.removeEventListener('visibilitychange', onVisibility);
    document.removeEventListener('keydown', onKey);
    notice.remove();
  }
  function onVisibility() { if (document.hidden) dispose(); }
  function onKey(event) { if (event.key === 'Escape') dispose(); }
  function finish() { dispose(); playNext(); }
  notice.append(heading, timer, cancelButton, playButton);
  container.append(notice);
  timerId = setInterval(() => {
    seconds--;
    timer.textContent = String(seconds);
    if (!seconds) finish();
  }, 1000);
  cancelButton.addEventListener('click', dispose);
  playButton.addEventListener('click', finish);
  document.addEventListener('visibilitychange', onVisibility);
  document.addEventListener('keydown', onKey);
  return dispose;
}
