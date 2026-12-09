import { windowChromeKindFromNavigator } from "@shared/window-chrome";

/**
 * Tell the stylesheet which native window buttons the title bar has to leave
 * room for (`data-chrome` on <html>: "mac" | "windows" | "system").
 *
 * Read from the browser so it is known before the first paint and on the
 * lock screen, where there is no bootstrap data.
 */
export function applyWindowChrome(): void {
  if (typeof document === "undefined" || typeof navigator === "undefined") return;
  const uaPlatform = (
    navigator as Navigator & { userAgentData?: { platform?: string } }
  ).userAgentData?.platform;
  document.documentElement.dataset.chrome = windowChromeKindFromNavigator(
    uaPlatform && uaPlatform.length > 0 ? uaPlatform : navigator.platform,
  );
}

/** macOS hides its window buttons in full screen; the title bar takes the space back. */
export function applyWindowFullscreen(fullscreen: boolean): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.fullscreen = String(fullscreen);
}
