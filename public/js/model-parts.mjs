import { icon } from './icons.mjs';

// The list of a model's parts. Every part has a tile with its picture, which shows or hides it. `onChange` gets the
// numbers of the shown parts and whether the others are drawn faintly, and `onPoint` the part under the mouse, or -1.
export function createPartsList({ document, pictures, onChange, onPoint }) {
  const shown = new Set(pictures.keys());
  const element = (tag, className, ...children) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children);
    return node;
  };
  const button = (className, action, ...children) => {
    const node = element('button', className, ...children);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
  };

  const tiles = pictures.map((picture, part) => {
    const tile = button('model-part', () => {
      if (!shown.delete(part)) shown.add(part);
      update();
    }, picture, icon('eye-off'));
    tile.setAttribute('aria-label', `Part ${part + 1}`);
    tile.addEventListener('pointerenter', ({ pointerType }) => { if (pointerType === 'mouse') onPoint(part); });
    tile.addEventListener('pointerleave', () => onPoint(-1));
    return tile;
  });
  const showAll = button('button button-small', () => {
    for (const part of pictures.keys()) shown.add(part);
    update();
  }, 'Show all');
  const hideAll = button('button button-small', () => {
    shown.clear();
    update();
  }, 'Hide all');
  const faint = element('input');
  faint.type = 'checkbox';
  faint.addEventListener('change', update);
  const root = element('section', 'model-parts',
    element('div', 'model-parts-actions', showAll, hideAll),
    element('div', 'model-parts-list', ...tiles),
    element('label', 'model-parts-faint', faint, 'Show hidden parts faintly'));
  root.setAttribute('aria-label', 'Parts');

  function render() {
    tiles.forEach((tile, part) => {
      tile.setAttribute('aria-pressed', String(shown.has(part)));
      tile.title = shown.has(part) ? 'Hide this part' : 'Show this part';
    });
    // Not `disabled`, which would drop the keyboard focus.
    showAll.setAttribute('aria-disabled', String(shown.size === tiles.length));
    hideAll.setAttribute('aria-disabled', String(!shown.size));
  }

  function update() {
    render();
    onChange(shown, faint.checked);
  }
  render();

  return {
    element: root,
    // Marks the tile of the part that was clicked in the model.
    mark(marked) {
      tiles.forEach((tile, part) => tile.classList.toggle('is-marked', part === marked));
      tiles[marked]?.scrollIntoView({ block: 'nearest' });
    },
  };
}
