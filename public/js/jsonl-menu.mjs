const GAP = 4;

// One popover menu shared by every trigger. Items are { label, action, danger } or null for a
// separator.
export function createMenu(menu) {
  let trigger = null;
  let closed = { trigger: null, time: -Infinity };

  const buttons = () => [...menu.querySelectorAll('button')];

  function place({ left, top, bottom }) {
    const x = Math.min(left, innerWidth - menu.offsetWidth - GAP);
    const fitsBelow = bottom + menu.offsetHeight + GAP <= innerHeight;
    const y = fitsBelow ? bottom : Math.max(GAP, top - menu.offsetHeight);
    menu.style.left = `${Math.max(GAP, x)}px`;
    menu.style.top = `${y}px`;
  }

  menu.addEventListener('beforetoggle', (event) => {
    if (event.newState === 'open' || !trigger) return;
    trigger.removeAttribute('aria-expanded');
    closed = { trigger, time: event.timeStamp };
    trigger = null;
  });

  menu.addEventListener('keydown', (event) => {
    const items = buttons();
    const index = items.indexOf(document.activeElement);
    const target = {
      ArrowDown: items[(index + 1) % items.length],
      ArrowUp: items[(index - 1 + items.length) % items.length],
      Home: items[0],
      End: items.at(-1),
    }[event.key];
    if (event.key === 'Tab') menu.hidePopover();
    if (!target && event.key !== 'Tab') return;
    event.preventDefault();
    target?.focus();
  });

  return {
    // `anchor` is the rectangle the menu opens beside; a pointer position is an empty rectangle.
    open({ items, label, anchor, trigger: nextTrigger = null }) {
      // The press that closed the menu through light dismiss must not reopen it.
      if (nextTrigger && closed.trigger === nextTrigger && performance.now() - closed.time < 200) return;
      menu.setAttribute('aria-label', label);
      menu.replaceChildren(...items.map((item) => {
        if (!item) {
          const separator = document.createElement('hr');
          separator.setAttribute('role', 'separator');
          return separator;
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = item.label;
        button.setAttribute('role', 'menuitem');
        button.tabIndex = -1;
        if (item.danger) button.dataset.danger = '';
        button.addEventListener('click', () => {
          menu.hidePopover();
          item.action();
        });
        return button;
      }));
      if (menu.matches(':popover-open')) menu.hidePopover();
      menu.showPopover();
      trigger = nextTrigger;
      trigger?.setAttribute('aria-expanded', 'true');
      place(anchor);
      buttons()[0]?.focus();
    },
  };
}
