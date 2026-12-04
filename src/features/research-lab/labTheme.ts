export type LabTheme = "dark" | "light";

const STORAGE_KEY = "security-labs:theme";

export const LAB_THEME_OPTIONS: { id: LabTheme; label: string }[] = [
  { id: "dark", label: "다크 (기본)" },
  { id: "light", label: "라이트" },
];

export function readLabTheme(): LabTheme {
  if (typeof window === "undefined") return "dark";
  try {
    return window.localStorage.getItem(STORAGE_KEY) === "light" ? "light" : "dark";
  } catch {
    return "dark";
  }
}

export function applyLabTheme(theme: LabTheme): void {
  document.documentElement.dataset.labTheme = theme;
}

export function storeLabTheme(theme: LabTheme): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // Storage can be blocked; the choice still applies for this page session.
  }
  applyLabTheme(theme);
}
