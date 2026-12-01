const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

// Files that open in a reader have their own icon and color.
export const PREVIEW_ICONS = { markdown: 'file-text', jsonl: 'file-spreadsheet' };

// Draws an icon from the sprite the server puts in the page.
export function icon(name, className = '') {
  const svg = document.createElementNS(SVG_NAMESPACE, 'svg');
  svg.setAttribute('class', ['icon', className].filter(Boolean).join(' '));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS(SVG_NAMESPACE, 'use');
  use.setAttribute('href', `#icon-${name}`);
  svg.append(use);
  return svg;
}
