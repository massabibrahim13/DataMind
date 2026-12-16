// Applies the saved theme (light, dark or system) before first paint, so the page does not flash the wrong theme.
// Kept as a file because the CSP allows no inline scripts. The key must match src/app/theme.ts.
(() => {
  try {
    const saved = localStorage.getItem('dm-theme');
    const dark = saved === 'dark' || (saved !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    document.documentElement.classList.toggle('dark', dark);
  } catch {
    // Storage may be unavailable (for example, blocked by the browser). The app then follows the system theme.
  }
})();
