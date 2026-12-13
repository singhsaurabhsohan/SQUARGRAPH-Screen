(() => {
  const root = document.documentElement;
  const storageKey = 'sqg-screen-theme';
  let selection;
  try { selection = localStorage.getItem(storageKey); } catch {}
  const getTheme = () => selection === 'light' ? 'light' : 'dark';
  let control;
  function apply() {
    const theme = getTheme();
    root.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#111713' : '#f6f7f3');
    if (control) {
      const label = theme === 'dark' ? 'Light theme' : 'Dark theme';
      control.setAttribute('aria-label', label);
      control.title = label;
      if (control.firstElementChild) control.firstElementChild.textContent = theme === 'dark' ? '☼' : '☾';
      else control.textContent = label;
    }
  }
  apply();
  document.addEventListener('DOMContentLoaded', () => {
    control = document.querySelector('[data-screen-theme]');
    if (!control) return;
    control.hidden = false;
    apply();
    control.addEventListener('click', () => {
      selection = getTheme() === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem(storageKey, selection); } catch {}
      apply();
    });
  });
})();
