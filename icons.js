'use strict';

const { icons } = require('@iconify-json/lucide/icons.json');

// Every icon in the app is a Lucide icon from this list. Pages inline them once as a sprite and draw
// them by reference, so they need no request and no exception in a Content-Security-Policy.
const ICON_NAMES = [
  'arrow-down', 'arrow-down-a-z', 'arrow-left', 'arrow-up', 'box', 'calendar', 'calendar-clock', 'camera', 'chevron-down',
  'chevron-left', 'chevron-right', 'chevron-up', 'clock-arrow-down', 'code', 'corner-left-up', 'cuboid', 'download',
  'ellipsis-vertical', 'external-link', 'eye', 'eye-off', 'file', 'file-code', 'file-spreadsheet', 'file-text', 'folder',
  'funnel', 'gallery-horizontal-end', 'grid-3x3', 'layers', 'log-out', 'menu', 'mic', 'minus', 'moon', 'pencil', 'plus', 'redo-2', 'rotate-ccw-clock', 'search', 'square', 'sun', 'undo-2', 'upload', 'wrap-text', 'x',
];

// The stylesheet draws all icons alike, so the symbols carry shapes only.
const PRESENTATION = / (?:fill="none"|stroke="currentColor"|stroke-linecap="round"|stroke-linejoin="round"|stroke-width="2")/g;

const ICON_SPRITE = `<svg class="icon-sprite" width="0" height="0" aria-hidden="true">${ICON_NAMES.map((name) => (
  `<symbol id="icon-${name}" viewBox="0 0 24 24">${icons[name].body.replace(PRESENTATION, '')}</symbol>`)).join('')}</svg>`;

// The markup of one icon, as created by public/js/icons.mjs in the browser.
function iconMarkup(name, className = '') {
  return `<svg class="${['icon', className].filter(Boolean).join(' ')}" aria-hidden="true" focusable="false">`
    + `<use href="#icon-${name}"></use></svg>`;
}

// The icons that the stylesheet draws inside native controls, which cannot reference the sprite.
const CONTROL_ICONS = new Map(['check', 'x'].map((name) => [name,
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">${icons[name].body}</svg>`]));

module.exports = { CONTROL_ICONS, ICON_NAMES, ICON_SPRITE, iconMarkup };
