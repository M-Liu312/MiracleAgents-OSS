export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';
/** @deprecated 使用 ThemePreference；保留旧导出以兼容已有引用。 */
export type ThemeMode = ResolvedTheme;

const THEME_KEY = 'ma-ng-theme';
const mediaQuery = () => window.matchMedia?.('(prefers-color-scheme: dark)');

export function getStoredThemePreference(): ThemePreference {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === 'light' || stored === 'dark' || stored === 'system') return stored;
  } catch {}
  return 'system';
}

export function resolveTheme(preference: ThemePreference = getStoredThemePreference()): ResolvedTheme {
  if (preference === 'light' || preference === 'dark') return preference;
  return mediaQuery()?.matches ? 'dark' : 'light';
}

export function applyTheme(theme: ResolvedTheme) {
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
}

export function persistThemePreference(preference: ThemePreference): ResolvedTheme {
  const resolved = resolveTheme(preference);
  applyTheme(resolved);
  try {
    localStorage.setItem(THEME_KEY, preference);
  } catch {}
  return resolved;
}

/** 旧调用兼容：直接在浅色/深色之间切换并持久化具体值。 */
export function persistTheme(theme: ResolvedTheme) {
  return persistThemePreference(theme);
}

export function getStoredTheme(): ResolvedTheme {
  return resolveTheme(getStoredThemePreference());
}

export function toggleTheme(current: ResolvedTheme): ResolvedTheme {
  return current === 'dark' ? 'light' : 'dark';
}

export function watchSystemTheme(onChange: (theme: ResolvedTheme) => void) {
  const query = mediaQuery();
  if (!query) return () => {};
  const listener = () => {
    if (getStoredThemePreference() === 'system') onChange(resolveTheme('system'));
  };
  query.addEventListener?.('change', listener);
  return () => query.removeEventListener?.('change', listener);
}
