const COOKIE = 'theme';
const YEAR_SECONDS = 365 * 24 * 60 * 60;

// Programs often choose colors made for a dark background. In the light theme xterm corrects text that
// would be too pale to read.
export const TERMINAL_THEMES = {
  dark: {
    minimumContrastRatio: 1,
    theme: {
      background: '#0b0c10',
      foreground: '#d5d9df',
      cursor: '#66fcf1',
      selectionBackground: '#285f5c',
    },
  },
  light: {
    minimumContrastRatio: 4.5,
    theme: {
      background: '#ffffff',
      foreground: '#1b1f26',
      cursor: '#0b5f5c',
      cursorAccent: '#ffffff',
      selectionBackground: '#b9dfdc',
      black: '#1b1f26',
      red: '#b3261e',
      green: '#2a7a2e',
      yellow: '#8a6100',
      blue: '#2357c5',
      magenta: '#8e3bb0',
      cyan: '#0d7377',
      white: '#5b6573',
      brightBlack: '#6b7583',
      brightRed: '#c9302c',
      brightGreen: '#2f7d32',
      brightYellow: '#976b00',
      brightBlue: '#2f6bdc',
      brightMagenta: '#a348c6',
      brightCyan: '#117f83',
      brightWhite: '#3b434f',
    },
  },
};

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
