import { viewerState } from './screen-viewer-state.js';

export function showRatings(target, id) {
  const endpoint = `/api/me/ratings?id=${encodeURIComponent(id)}`;
  const group = document.createElement('div');
  group.className = 'screen-varta-ratings';
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', 'VARTA ratings');
  group.hidden = true;
  let current = null;
  let counts = {};
  let pending = false;
  const status = document.createElement('span');
  status.className = 'screen-action-status';
  status.setAttribute('role', 'status');
  const controls = [1, -1].map(value => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'screen-button screen-button--outline';
    button.addEventListener('click', async () => {
      if (pending) return;
      pending = true;
      render();
      try {
        const response = await fetch(endpoint, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ vote: current === value ? null : value }),
          signal: AbortSignal.timeout(10000),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Try again shortly.');
        current = data.vote;
        counts = data;
        status.textContent = current === null ? 'Rating removed.' : 'Rating saved.';
      } catch (error) {
        status.textContent = error.message;
      } finally {
        pending = false;
        render();
      }
    });
    return button;
  });

  function render() {
    for (const [index, button] of controls.entries()) {
      const value = index === 0 ? 1 : -1;
      const count = index === 0 ? counts.up : counts.down;
      const label = index === 0 ? 'Thumbs up' : 'Thumbs down';
      const quantity = Number.isInteger(count) && count > 0 ? ` · ${count}` : '';
      button.textContent = `${label}${quantity}`;
      button.setAttribute('aria-pressed', String(current === value));
      button.disabled = pending || !viewerState.signedIn;
      button.hidden = !viewerState.signedIn && !quantity;
    }
    group.hidden = !viewerState.signedIn && controls.every(button => button.hidden);
  }

  const heading = document.createElement('strong');
  heading.textContent = 'VARTA ratings';
  group.append(heading, ...controls, status);
  target.append(group);
  const request = url => fetch(url, { signal: AbortSignal.timeout(8000) }).then(response => response.ok ? response.json() : {});
  Promise.all([
    request(endpoint), viewerState.signedIn ? request(endpoint + '&mine=1') : null,
  ]).then(([publicData, own]) => {
    if (!publicData.available) return;
    counts = publicData;
    current = own?.vote ?? null;
    render();
  }).catch(() => {});
}
