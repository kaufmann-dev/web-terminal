const searchText = (value) => value.toLowerCase().replaceAll(/[/_\s]+/g, ' ').trim();
const cityOf = (zone) => zone.slice(zone.lastIndexOf('/') + 1);

// Zones that contain every typed word, those whose city starts with the text first.
export function matchTimezones(zones, text) {
  const query = searchText(text);
  if (!query) return [];
  const words = query.split(' ');
  const rank = (zone) => {
    if (searchText(cityOf(zone)).startsWith(query)) return 0;
    return ` ${searchText(zone)}`.includes(` ${query}`) ? 1 : 2;
  };
  return zones
    .filter((zone) => words.every((word) => searchText(zone).includes(word)))
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'en'));
}

function isTimezone(value) {
  try {
    return Boolean(new Intl.DateTimeFormat('en', { timeZone: value }));
  } catch {
    return false;
  }
}

// Turns typed text such as "vienna" into its zone. Ambiguous text stays as typed, so that the server's
// message explains it instead of a wrong zone being saved.
export function resolveTimezone(zones, text) {
  const query = searchText(text);
  const matches = matchTimezones(zones, text);
  const exact = matches.filter((zone) => [zone, cityOf(zone)].some((name) => searchText(name) === query));
  if (exact.length === 1) return exact[0];
  if (matches.length === 1 && !isTimezone(text.trim())) return matches[0];
  return text.trim();
}

// A text field with a list of matching timezones, following the ARIA combobox pattern.
export function bindTimezoneField({ input, list, onChange }) {
  const supported = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  const zones = [...new Set(['UTC', ...supported])];
  let suggestions = [];
  let current = '';
  let lastValid = '';
  let options = [];
  let activeIndex = -1;

  function setActive(index) {
    options[activeIndex]?.setAttribute('aria-selected', 'false');
    activeIndex = index;
    const option = options[index];
    if (!option) {
      input.removeAttribute('aria-activedescendant');
      return;
    }
    option.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  }

  function close() {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    setActive(-1);
  }

  function open(matches) {
    const createOption = (text) => {
      const option = document.createElement('li');
      option.setAttribute('role', 'option');
      option.textContent = text;
      return option;
    };
    activeIndex = -1;
    options = matches.map((zone, index) => {
      const option = createOption(zone);
      option.id = `${list.id}-${index}`;
      option.setAttribute('aria-selected', 'false');
      option.addEventListener('click', () => choose(zone));
      return option;
    });
    if (options.length) {
      list.replaceChildren(...options);
    } else {
      const empty = createOption('No match. Try a larger city or a full name such as Asia/Kolkata.');
      empty.setAttribute('aria-disabled', 'true');
      list.replaceChildren(empty);
    }
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    list.scrollIntoView({ block: 'nearest' });
    setActive(options.length ? 0 : -1);
  }

  const openSuggestions = () => open([...new Set([lastValid, ...suggestions])]);

  function choose(zone) {
    close();
    input.value = zone;
    if (zone === current) return;
    current = zone;
    if (isTimezone(zone)) lastValid = zone;
    onChange();
  }

  input.addEventListener('click', () => {
    if (!list.hidden) return;
    input.select();
    openSuggestions();
  });
  input.addEventListener('input', () => {
    if (input.value.trim()) open(matchTimezones(zones, input.value));
    else openSuggestions();
  });
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (list.hidden) openSuggestions();
      else if (options.length) {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setActive((activeIndex + step + options.length) % options.length);
      }
    } else if (event.key === 'Enter' && !list.hidden) {
      event.preventDefault();
      options[activeIndex]?.click();
    } else if (event.key === 'Escape' && !list.hidden) {
      // Without this, the dialog around the field would close too.
      event.preventDefault();
      close();
    }
  });
  input.addEventListener('blur', () => choose(resolveTimezone(zones, input.value)));
  // Keeps the focus in the field while the list is clicked or scrolled.
  list.addEventListener('mousedown', (event) => event.preventDefault());

  return {
    set(zone, suggested) {
      close();
      current = zone;
      lastValid = zone;
      suggestions = suggested;
      input.value = zone;
    },
  };
}
