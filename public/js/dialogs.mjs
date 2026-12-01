// Closes a modal dialog when its surroundings are clicked. A press that starts inside, such as
// selecting text past the edge, does not close it.
export function closeOnOutsideClick(dialog, canClose = () => true) {
  const outside = (event) => {
    if (event.target !== dialog) return false;
    const { left, top, right, bottom } = dialog.getBoundingClientRect();
    return event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom;
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (event) => { pressedOutside = outside(event); });
  dialog.addEventListener('click', (event) => {
    if (pressedOutside && outside(event) && canClose()) dialog.close();
    pressedOutside = false;
  });
}
