(() => {
  const root = document.documentElement;
  const preference = matchMedia('(prefers-color-scheme: dark)');
  const storageKey = 'sqg-screen-theme';
  let selection;
  try { selection = localStorage.getItem(storageKey); } catch {}
  const getTheme = () => ['dark', 'light'].includes(selection) ? selection : preference.matches ? 'dark' : 'light';
  let control;
  function apply() {
    const theme = getTheme();
    root.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#171d18' : '#f5f2ea');
    if (control) control.textContent = theme === 'dark' ? 'Light theme' : 'Dark theme';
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
  preference.addEventListener('change', apply);
})();
