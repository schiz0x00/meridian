import type { Settings, ThemeMode } from "@shared/types";

export type ResolvedTheme = "dark" | "light";

/** Track OS dark preference. SSR-safe. */
export function prefersDark(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return true;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || !window.matchMedia) return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

export function resolveTheme(
  theme: ThemeMode,
  systemDark: boolean = prefersDark(),
): ResolvedTheme {
  if (theme === "system") return systemDark ? "dark" : "light";
  return theme === "light" ? "light" : "dark";
}

/** Apply theme/density/reduce-motion to <html>. */
export function applyDocumentSettings(settings: Settings): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.theme = resolveTheme(settings.theme, prefersDark());
  root.dataset.density = settings.density;
  root.dataset.reduceMotion = String(settings.reduceMotion || prefersReducedMotion());
}

/** Re-apply only theme (e.g. on OS color-scheme change). */
export function reapplyTheme(settings: Settings): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = resolveTheme(settings.theme);
}

export const THEME_CYCLE: readonly ThemeMode[] = ["light", "dark", "system"];

/** light -> dark -> system -> light */
export function nextThemeMode(current: ThemeMode): ThemeMode {
  const idx = THEME_CYCLE.indexOf(current);
  return THEME_CYCLE[(idx + 1) % THEME_CYCLE.length] ?? "system";
}
