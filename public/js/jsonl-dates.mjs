// Dates are stored as YYYY-MM-DD, so their text sorts by time, and are shown and entered as DD.MM.YYYY.

export function isDate(text) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

export function dateText(date) {
  return date.split('-').reverse().join('.');
}

// The stored form of an entered date, or null when the text is not a date.
export function parseDate(text) {
  const entered = text.trim();
  if (isDate(entered)) return entered;
  const [, day, month, year] = /^(\d{1,2})[\s.,/-]+(\d{1,2})[\s.,/-]+(\d{4}|\d{2})$/.exec(entered)
    ?? /^(\d{2})(\d{2})(\d{4})$/.exec(entered) ?? [];
  if (!day) return null;
  const date = `${year.padStart(4, '20')}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  return isDate(date) ? date : null;
}

// The date to store for text entered in a column. A column without values becomes a date column
// only when the text is clearly a date.
export function enteredDate(text, kind) {
  if (kind === 'date') return parseDate(text);
  return kind === 'empty' && /^\d{1,2}\.\d{1,2}\.\d{4}$/.test(text.trim()) ? parseDate(text) : null;
}

// The start that all stored dates of a written day, month, or year share, or null.
export function datePrefix(text) {
  if (/^\d{4}(?:-\d{2}){0,2}$/.test(text)) return text;
  const [, day, month, year] = /^(?:(?:(\d{1,2})\.)?(\d{1,2})\.)?(\d{4})$/.exec(text) ?? [];
  return year ? [year, month, day].filter(Boolean).map((part) => part.padStart(2, '0')).join('-') : null;
}

// A cell's text as its column shows it.
export function shownText(cell, kind) {
  if (!cell) return '';
  return kind === 'date' && isDate(cell.text) ? dateText(cell.text) : cell.text;
}
