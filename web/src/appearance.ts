export const appearanceOptions = ["system", "light", "dark"] as const;
type Appearance = typeof appearanceOptions[number];

const storageKey = "reclaim.appearance";
const systemScheme = window.matchMedia("(prefers-color-scheme: dark)");
const root = document.documentElement;

function storedAppearance(): Appearance {
  try {
    const saved = window.localStorage.getItem(storageKey);
    if (saved === "light" || saved === "dark") return saved;
  } catch {
    // Appearance still works for the current page when browser storage is unavailable.
  }
  return "system";
}

let appearance = storedAppearance();

export function getAppearance(): Appearance {
  return appearance;
}

export function logoURL(): string {
  return root.dataset.theme === "dark" ? "/mark-dark.svg" : "/mark.svg";
}

function applyAppearance() {
  const dark = appearance === "dark" || (appearance === "system" && systemScheme.matches);
  root.dataset.theme = dark ? "dark" : "light";
  const logo = logoURL();
  document.querySelector<HTMLLinkElement>('link[rel="icon"]')!.href = logo;
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content = dark ? "#181820" : "#f6f5ef";
  document.querySelectorAll<HTMLImageElement>("img.brand-icon").forEach(image => { image.src = logo; });
}

export function setAppearance(value: string) {
  if (value !== "system" && value !== "light" && value !== "dark") return;
  appearance = value;
  try {
    window.localStorage.setItem(storageKey, appearance);
  } catch {
    // Keep the selected appearance in memory for the current page.
  }
  applyAppearance();
}

systemScheme.addEventListener("change", applyAppearance);
applyAppearance();
