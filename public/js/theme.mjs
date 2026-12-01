const COOKIE = 'theme';
const YEAR_SECONDS = 365 * 24 * 60 * 60;

// The server puts the theme in every page, so it applies before the first paint and without scripts.
export function currentTheme() {
  return document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
}

export function themeFromCookie(cookies) {
  return cookies.split('; ').includes(`${COOKIE}=light`) ? 'light' : 'dark';
}

export function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${COOKIE}=${theme}; Path=/; Max-Age=${YEAR_SECONDS}; SameSite=Lax${secure}`;
}

// Follows a change made in another tab once this one is looked at. Returns the switch.
export function bindTheme(onChange = () => {}) {
  const sync = () => {
    const theme = themeFromCookie(document.cookie);
    if (document.hidden || theme === currentTheme()) return;
    document.documentElement.dataset.theme = theme;
    onChange(theme);
  };
  window.addEventListener('pageshow', sync);
  window.addEventListener('focus', sync);
  document.addEventListener('visibilitychange', sync);
  onChange(currentTheme());
  return () => {
    setTheme(currentTheme() === 'light' ? 'dark' : 'light');
    onChange(currentTheme());
  };
}
