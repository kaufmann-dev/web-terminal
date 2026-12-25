const COOKIE = 'theme';
const YEAR_SECONDS = 365 * 24 * 60 * 60;

// xterm needs plain colors. Backgrounds and text are those of css/theme.css with the teal accent, the cursor
// has the color of the text, and the selection has the color that Claude Code gives its own. Red, green,
// yellow, and blue have the hues of the theme's states. Programs often choose colors made for a dark background, so in the light theme
// xterm corrects text that would be too pale to read.
export const TERMINAL_THEMES = {
  dark: {
    minimumContrastRatio: 1,
    theme: {
      background: '#0b0f10',
      foreground: '#e7eced',
      cursor: '#e7eced',
      cursorAccent: '#0b0f10',
      selectionBackground: '#194c7f',
      black: '#313535',
      red: '#f9635e',
      green: '#38c789',
      yellow: '#efb146',
      blue: '#6ca1f8',
      magenta: '#d186e2',
      cyan: '#4fccd9',
      white: '#c3c8c9',
      brightBlack: '#828788',
      brightRed: '#ff8e86',
      brightGreen: '#5de5a5',
      brightYellow: '#f9d46b',
      brightBlue: '#91bcff',
      brightMagenta: '#e3a7f1',
      brightCyan: '#7de8f3',
      brightWhite: '#f6fbfc',
    },
  },
  light: {
    minimumContrastRatio: 4.5,
    theme: {
      background: '#ffffff',
      foreground: '#151919',
      cursor: '#151919',
      cursorAccent: '#ffffff',
      selectionBackground: '#bfdcff',
      black: '#151919',
      red: '#c51d28',
      green: '#03734a',
      yellow: '#825b0c',
      blue: '#1f5dc2',
      magenta: '#8e35a1',
      cyan: '#00707f',
      white: '#5c6061',
      brightBlack: '#6e7273',
      brightRed: '#d4212d',
      brightGreen: '#098356',
      brightYellow: '#916508',
      brightBlue: '#236ade',
      brightMagenta: '#a23db8',
      brightCyan: '#007d8f',
      brightWhite: '#373b3c',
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

function setTheme(theme) {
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
