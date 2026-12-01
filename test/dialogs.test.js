'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('dialogs close only for a press and release outside them', async () => {
  const { closeOnOutsideClick } = await import('../public/js/dialogs.mjs');
  const listeners = {};
  let closed = 0;
  let allowed = true;
  const dialog = {
    addEventListener: (type, listener) => { listeners[type] = listener; },
    getBoundingClientRect: () => ({ left: 100, top: 100, right: 300, bottom: 200 }),
    close: () => { closed += 1; },
  };
  const child = {};
  const outside = { target: dialog, clientX: 50, clientY: 150 };
  const inside = { target: child, clientX: 150, clientY: 150 };
  const edge = { target: dialog, clientX: 100, clientY: 150 };
  const press = (down, up) => {
    listeners.pointerdown(down);
    listeners.click(up);
    const count = closed;
    closed = 0;
    return count;
  };
  closeOnOutsideClick(dialog, () => allowed);

  assert.equal(press(outside, outside), 1);
  assert.equal(press(inside, inside), 0);
  assert.equal(press(edge, edge), 0, 'the border belongs to the dialog');
  assert.equal(press(inside, outside), 0, 'a text selection that ends outside');
  assert.equal(press(outside, inside), 0);
  assert.equal(press({ target: child, clientX: 50, clientY: 150 }, { target: child, clientX: 50, clientY: 150 }), 0,
    'a native list that reaches past the dialog');
  // A keyboard activation has no position and no press.
  listeners.click({ target: dialog, clientX: 0, clientY: 0 });
  assert.equal(closed, 0);
  allowed = false;
  assert.equal(press(outside, outside), 0);
});
