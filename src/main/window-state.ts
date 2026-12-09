import {
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
} from "../shared/constants";
import type { WindowState } from "../shared/types";

/**
 * Pure window-bounds logic (T10d M1). Electron-free so multi-monitor and
 * unplugged-monitor cases are unit-testable: callers pass the displays'
 * work areas (from `screen.getAllDisplays()`) and receive a usable rect.
 *
 * A saved position is usable only when at least 100x60 px of the title area
 * (the top 60 px strip of the window) lies inside a single display's work
 * area — a monitor unplugged while the app was closed therefore falls back
 * to the default centred size instead of stranding the window off-screen.
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export const TITLE_MIN_VISIBLE_WIDTH = 100;
export const TITLE_MIN_VISIBLE_HEIGHT = 60;

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

/** Merge a (possibly partial/corrupt) saved state with defaults + minimums. */
export function mergeWindowState(
  saved: Partial<WindowState> | null | undefined,
): WindowState {
  const width = Math.max(
    MIN_WINDOW_WIDTH,
    Math.round(finiteOr(saved?.width, DEFAULT_WINDOW_WIDTH) || DEFAULT_WINDOW_WIDTH),
  );
  const height = Math.max(
    MIN_WINDOW_HEIGHT,
    Math.round(finiteOr(saved?.height, DEFAULT_WINDOW_HEIGHT) || DEFAULT_WINDOW_HEIGHT),
  );
  const out: WindowState = {
    width,
    height,
    maximized: saved?.maximized === true,
  };
  if (typeof saved?.x === "number" && Number.isFinite(saved.x)) out.x = saved.x;
  if (typeof saved?.y === "number" && Number.isFinite(saved.y)) out.y = saved.y;
  return out;
}

function intersectionSize(a: Rect, b: Rect): { width: number; height: number } {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return { width: Math.max(0, width), height: Math.max(0, height) };
}

/**
 * Is at least 100x60 px of the title area (top 60 px strip) of `rect`
 * visible inside any single display work area?
 */
export function isRectUsable(rect: Rect, displays: readonly Rect[]): boolean {
  if (displays.length === 0) return false;
  const title: Rect = {
    x: rect.x,
    y: rect.y,
    width: rect.width,
    height: Math.min(TITLE_MIN_VISIBLE_HEIGHT, rect.height),
  };
  return displays.some((display) => {
    const seen = intersectionSize(title, display);
    return (
      seen.width >= TITLE_MIN_VISIBLE_WIDTH && seen.height >= TITLE_MIN_VISIBLE_HEIGHT
    );
  });
}

/** Display with the largest visible overlap of `rect` (first wins ties). */
export function pickDisplayForRect(
  rect: Rect,
  displays: readonly Rect[],
  fallbackIndex = 0,
): Rect {
  let best: Rect | undefined;
  let bestArea = -1;
  for (const display of displays) {
    const seen = intersectionSize(rect, display);
    const area = seen.width * seen.height;
    if (area > bestArea) {
      bestArea = area;
      best = display;
    }
  }
  return best ?? displays[fallbackIndex] ?? displays[0]!;
}

/**
 * Resolve the bounds to create the window with: the saved position when it
 * is still usable on a connected display (shrunk to fit that display),
 * otherwise the default size centred on the primary display.
 */
export function resolveWindowBounds(
  saved: Partial<WindowState> | null | undefined,
  displays: readonly Rect[],
  primaryIndex = 0,
): Rect {
  const state = mergeWindowState(saved);
  const primary = displays[primaryIndex] ?? displays[0];
  const centred = (width: number, height: number): Rect => {
    if (!primary) return { x: 0, y: 0, width, height };
    const w = Math.min(width, Math.max(MIN_WINDOW_WIDTH, primary.width));
    const h = Math.min(height, Math.max(MIN_WINDOW_HEIGHT, primary.height));
    return {
      x: Math.round(primary.x + (primary.width - w) / 2),
      y: Math.round(primary.y + (primary.height - h) / 2),
      width: w,
      height: h,
    };
  };

  if (state.x === undefined || state.y === undefined || displays.length === 0) {
    // No saved position: keep the saved/default size, centred.
    return centred(state.width, state.height);
  }

  const candidate: Rect = {
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
  };
  if (!isRectUsable(candidate, displays)) {
    // Unplugged/stranded monitor: default centred size on the primary.
    return centred(DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT);
  }

  const display = pickDisplayForRect(candidate, displays, primaryIndex);
  const width = Math.min(state.width, Math.max(MIN_WINDOW_WIDTH, display.width));
  const height = Math.min(state.height, Math.max(MIN_WINDOW_HEIGHT, display.height));
  return {
    x: Math.round(clamp(state.x, display.x, display.x + display.width - width)),
    y: Math.round(clamp(state.y, display.y, display.y + display.height - height)),
    width,
    height,
  };
}
