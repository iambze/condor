import { useCallback, useSyncExternalStore } from "react";

import { AMBIANCE_KEY, COLORBLIND_KEY, THEME_KEY } from "@/lib/sessionState";

/**
 * Appearance is three independent choices:
 *
 * - `theme` — light or dark. The top-bar toggle flips this and nothing else.
 * - `colorblind` — an accessibility palette (blue/orange instead of
 *   green/red, blue instead of gold) applied *on top of* either theme. It is
 *   chosen in Settings → Appearance, not cycled through from the top bar,
 *   where it used to read as a third theme.
 * - `ambiance` — a mood (Techno, House…) that swaps the accent colour, in
 *   either theme; backgrounds stay the theme's own. Gains/losses keep their colours, and the
 *   colour-blind overlay still wins over it (index.css).
 *
 * On <html>: `data-theme="light|dark"`, when on `data-colorblind`, and
 * `data-ambiance` unless it is the default Condor look.
 */
export type Theme = "dark" | "light";

export const AMBIANCES = ["condor", "techno", "house", "disco", "funk", "rock", "reggae"] as const;
export type Ambiance = (typeof AMBIANCES)[number];

const THEMES: Theme[] = ["dark", "light"];

function getSystemTheme(): Theme {
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function readAmbiance(): Ambiance {
  const v = localStorage.getItem(AMBIANCE_KEY);
  return v && (AMBIANCES as readonly string[]).includes(v) ? (v as Ambiance) : "condor";
}

function readStored(): State {
  const stored = localStorage.getItem(THEME_KEY);
  // Before appearance was split, colour-blind was a third, dark-based theme.
  // Carry that choice over as dark + colour-blind rather than dropping it.
  if (stored === "colorblind") {
    localStorage.setItem(THEME_KEY, "dark");
    localStorage.setItem(COLORBLIND_KEY, "1");
    return { theme: "dark", colorblind: true, ambiance: readAmbiance() };
  }
  const theme = stored && (THEMES as string[]).includes(stored) ? (stored as Theme) : getSystemTheme();
  return {
    theme,
    colorblind: localStorage.getItem(COLORBLIND_KEY) === "1",
    ambiance: readAmbiance(),
  };
}

type State = { theme: Theme; colorblind: boolean; ambiance: Ambiance };

let current: State = readStored();
const listeners = new Set<() => void>();

function apply({ theme, colorblind, ambiance }: State) {
  const root = document.documentElement;
  root.setAttribute("data-theme", theme);
  if (colorblind) root.setAttribute("data-colorblind", "");
  else root.removeAttribute("data-colorblind");
  if (ambiance !== "condor") root.setAttribute("data-ambiance", ambiance);
  else root.removeAttribute("data-ambiance");
  syncThemeColor();
}

/**
 * Tint the phone's browser chrome / status bar to the top bar's colour, so on
 * an iPhone the page and Safari read as one surface in either theme. Read from
 * the resolved CSS variable rather than duplicated here, so a palette change in
 * index.css carries over on its own.
 */
function syncThemeColor() {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) return;
  const surface = getComputedStyle(document.documentElement)
    .getPropertyValue("--color-surface")
    .trim();
  if (surface) meta.content = surface;
}

function set(next: State) {
  current = next;
  apply(next);
  listeners.forEach((l) => l());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): State {
  return current;
}

// Apply initial appearance immediately
apply(current);

export function useTheme() {
  const { theme, colorblind, ambiance } = useSyncExternalStore(subscribe, getSnapshot);

  const setTheme = useCallback((t: Theme) => {
    localStorage.setItem(THEME_KEY, t);
    set({ ...current, theme: t });
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme(current.theme === "dark" ? "light" : "dark");
  }, [setTheme]);

  const setColorblind = useCallback((on: boolean) => {
    if (on) localStorage.setItem(COLORBLIND_KEY, "1");
    else localStorage.removeItem(COLORBLIND_KEY);
    set({ ...current, colorblind: on });
  }, []);

  const setAmbiance = useCallback((a: Ambiance) => {
    if (a === "condor") localStorage.removeItem(AMBIANCE_KEY);
    else localStorage.setItem(AMBIANCE_KEY, a);
    set({ ...current, ambiance: a });
  }, []);

  return { theme, setTheme, toggleTheme, colorblind, setColorblind, ambiance, setAmbiance };
}
