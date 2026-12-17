import type {Parcel} from "./types";

type Spelling = {name: string; count: number; latest: string};

function merchantNames(parcels: Parcel[], language: string) {
  const collator = new Intl.Collator(language);
  const merchants = new Map<string, Map<string, Spelling>>();
  for (const {merchant, shipped} of parcels) {
    const name = merchant.trim();
    if (!name) continue;
    const key = name.toLocaleLowerCase(language);
    const spellings = merchants.get(key) ?? new Map<string, Spelling>();
    merchants.set(key, spellings);
    const spelling = spellings.get(name);
    if (spelling) {
      spelling.count++;
      if (shipped > spelling.latest) spelling.latest = shipped;
    } else {
      spellings.set(name, {name, count: 1, latest: shipped});
    }
  }

  const names = [...merchants].map(([key, spellings]) => {
    const [preferred] = [...spellings.values()].sort((a, b) =>
      b.count - a.count || b.latest.localeCompare(a.latest) || collator.compare(a.name, b.name),
    );
    return {key, name: preferred.name};
  });
  return names.sort((a, b) => collator.compare(a.name, b.name));
}

export function setupMerchantAutocomplete(input: HTMLInputElement, list: HTMLUListElement, parcels: Parcel[], language: string) {
  const merchants = merchantNames(parcels, language);
  const editor = input.closest("dialog")!;
  const viewport = window.visualViewport;
  const gap = 5;
  let active: HTMLLIElement | undefined;

  function spaceBelow(field: DOMRect) {
    const viewportBottom = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
    return viewportBottom - field.bottom - gap - 8;
  }

  // On short screens, make room for a full row on focus, before the user types.
  function makeRoom() {
    if (document.activeElement !== input || !merchants.length) return;
    const available = spaceBelow(input.getBoundingClientRect());
    if (available < 52) editor.scrollBy(0, 96 - available);
  }

  // The list can extend past the dialog edge without changing the form's scroll area.
  function positionList() {
    const field = input.getBoundingClientRect();
    list.style.left = `${field.left}px`;
    list.style.top = `${field.bottom + gap}px`;
    list.style.width = `${field.width}px`;
    list.style.setProperty("--available-height", `${Math.max(0, spaceBelow(field))}px`);
  }

  function reposition() {
    if (!list.hidden) positionList();
  }

  const resize = new ResizeObserver(reposition);
  resize.observe(editor);
  resize.observe(input);
  input.addEventListener("focus", makeRoom);
  editor.addEventListener("scroll", reposition);
  viewport?.addEventListener("resize", makeRoom);
  viewport?.addEventListener("resize", reposition);
  viewport?.addEventListener("scroll", reposition);

  function clearActive() {
    active?.setAttribute("aria-selected", "false");
    active = undefined;
    input.removeAttribute("aria-activedescendant");
  }

  function close() {
    clearActive();
    list.hidden = true;
    input.setAttribute("aria-expanded", "false");
  }

  function select(option: HTMLLIElement) {
    input.value = option.textContent ?? "";
    close();
    input.focus();
  }

  // Keep the input focused when interacting with the list, including its padding.
  list.addEventListener("mousedown", event => event.preventDefault());
  list.addEventListener("click", event => {
    if (event.target instanceof HTMLLIElement) select(event.target);
  });

  input.addEventListener("input", () => {
    const query = input.value.trim().toLocaleLowerCase(language);
    if (!query) {
      close();
      return;
    }

    const prefixes: string[] = [];
    const otherMatches: string[] = [];
    for (const {key, name} of merchants) {
      if (key.startsWith(query)) prefixes.push(name);
      else if (key.includes(query)) otherMatches.push(name);
    }
    const matches = [...prefixes, ...otherMatches].slice(0, 5);
    if (!matches.length) {
      close();
      return;
    }

    clearActive();
    positionList();
    list.replaceChildren(...matches.map((name, index) => {
      const option = document.createElement("li");
      option.id = `${list.id}-${index}`;
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", "false");
      option.textContent = name;
      return option;
    }));
    list.hidden = false;
    list.scrollTop = 0;
    input.setAttribute("aria-expanded", "true");
  });

  input.addEventListener("blur", close);
  input.addEventListener("keydown", event => {
    if (list.hidden || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    switch (event.key) {
    case "Escape":
      event.preventDefault();
      close();
      break;
    case "Enter":
      if (active) {
        event.preventDefault();
        select(active);
      }
      break;
    case "ArrowUp":
    case "ArrowDown": {
      event.preventDefault();
      const down = event.key === "ArrowDown";
      const options = Array.from(list.querySelectorAll("li"));
      const currentIndex = active ? options.indexOf(active) : (down ? -1 : options.length);
      const nextIndex = Math.max(0, Math.min(options.length - 1, currentIndex + (down ? 1 : -1)));
      clearActive();
      active = options[nextIndex];
      active.setAttribute("aria-selected", "true");
      input.setAttribute("aria-activedescendant", active.id);
      const bottom = active.offsetTop + active.offsetHeight;
      if (active.offsetTop < list.scrollTop) list.scrollTop = active.offsetTop;
      else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
      break;
    }
    }
  });

  return () => {
    resize.disconnect();
    editor.removeEventListener("scroll", reposition);
    viewport?.removeEventListener("resize", makeRoom);
    viewport?.removeEventListener("resize", reposition);
    viewport?.removeEventListener("scroll", reposition);
  };
}
