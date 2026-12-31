import { useSyncExternalStore } from "react";

export const THEMES = ["dark", "light", "auto"] as const;
export type ThemeChoice = (typeof THEMES)[number];

const KEY = "stemcut-theme";
const system = window.matchMedia("(prefers-color-scheme: light)");
const listeners = new Set<() => void>();

const read = (): ThemeChoice => {
  const stored = localStorage.getItem(KEY) as ThemeChoice | null;
  return stored && THEMES.includes(stored) ? stored : "dark";
};
let choice = read();

const resolved = () =>
  choice === "auto" ? (system.matches ? "light" : "dark") : choice;

function apply() {
  document.documentElement.dataset.theme = resolved();
  listeners.forEach((notify) => notify());
}
system.addEventListener("change", apply);
apply();

export function setTheme(next: ThemeChoice) {
  choice = next;
  localStorage.setItem(KEY, next);
  apply();
}

const subscribe = (notify: () => void) => {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
};

/** Réglage choisi (« auto » suit le système) et thème réellement affiché. */
export function useTheme() {
  return {
    choice: useSyncExternalStore(subscribe, () => choice),
    theme: useSyncExternalStore(subscribe, resolved),
  };
}
