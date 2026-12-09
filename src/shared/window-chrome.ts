/**
 * Window controls are the operating system's own on every platform; the app
 * never draws close/minimise/maximise buttons itself.
 *
 * - macOS: the real traffic lights, inset into the app's title bar (left).
 * - Windows: the real caption buttons as an overlay on the title bar (right).
 * - Linux and others: the desktop's own window frame, so button side, order,
 *   look and behaviour are whatever the user's desktop theme says.
 *
 * Shared by the main process (window options) and the renderer (how much of
 * the title bar to leave free for the native buttons).
 */

export type WindowChromeKind = "mac" | "windows" | "system";

export function windowChromeKind(platform: string): WindowChromeKind {
  if (platform === "darwin") return "mac";
  if (platform === "win32") return "windows";
  return "system";
}

/** Maps what the browser reports (`navigator.userAgentData.platform` or the
 * older `navigator.platform`) to the same kinds. */
export function windowChromeKindFromNavigator(platform: string): WindowChromeKind {
  const p = platform.toLowerCase();
  if (p.startsWith("mac")) return "mac";
  if (p.startsWith("win")) return "windows";
  return "system";
}

/** Height of the app's title bar; matches `--titlebar-height` in tokens.css. */
export const TITLEBAR_HEIGHT = 38;

/**
 * Top-left of the macOS traffic lights. The button row is 16 px tall, so this
 * centres it in the title bar.
 */
export const MAC_TRAFFIC_LIGHT_POSITION = {
  x: 13,
  y: Math.floor((TITLEBAR_HEIGHT - 16) / 2),
} as const;

export interface WindowsOverlayColors {
  /** Background behind the caption buttons; matches `--bg-elev`. */
  color: string;
  /** Glyph colour; matches `--text-2`. */
  symbolColor: string;
  /** One pixel short of the title bar so its bottom border stays visible. */
  height: number;
}

export function windowsOverlayColors(theme: "dark" | "light"): WindowsOverlayColors {
  return theme === "dark"
    ? { color: "#0d0f12", symbolColor: "#b7bbc3", height: TITLEBAR_HEIGHT - 1 }
    : { color: "#ede9e1", symbolColor: "#4b5058", height: TITLEBAR_HEIGHT - 1 };
}

/** The platform-specific part of the main window's constructor options. */
export type WindowChromeOptions =
  | { titleBarStyle: "hiddenInset"; trafficLightPosition: { x: number; y: number } }
  | { titleBarStyle: "hidden"; titleBarOverlay: WindowsOverlayColors }
  // The desktop's own frame: nothing to override.
  | Record<string, never>;

export function windowChromeOptions(
  platform: string,
  theme: "dark" | "light",
): WindowChromeOptions {
  const kind = windowChromeKind(platform);
  if (kind === "mac") {
    return {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { ...MAC_TRAFFIC_LIGHT_POSITION },
    };
  }
  if (kind === "windows") {
    return { titleBarStyle: "hidden", titleBarOverlay: windowsOverlayColors(theme) };
  }
  return {};
}
