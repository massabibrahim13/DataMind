import { useSyncExternalStore } from 'react';

export type ThemePreference = 'light' | 'dark' | 'system';

/** Must match public/theme-init.js, which applies the theme before first paint. */
const STORAGE_KEY = 'dm-theme';

const media = globalThis.matchMedia?.('(prefers-color-scheme: dark)');
const listeners = new Set<() => void>();

function readPreference(): ThemePreference {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved === 'light' || saved === 'dark' ? saved : 'system';
  } catch {
    return 'system';
  }
}

let preference: ThemePreference = readPreference();

function apply(): void {
  const dark = preference === 'dark' || (preference === 'system' && media?.matches === true);
  document.documentElement.classList.toggle('dark', dark);
}

media?.addEventListener('change', () => {
  if (preference === 'system') apply();
});

export function setThemePreference(next: ThemePreference): void {
  preference = next;
  try {
    if (next === 'system') localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Storage blocked: the choice still applies for this page view.
  }
  apply();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useThemePreference(): ThemePreference {
  return useSyncExternalStore(subscribe, () => preference);
}
