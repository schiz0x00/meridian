import { BrowserWindow, nativeTheme, screen } from "electron";
import type { Display, Rectangle } from "electron";
import { join } from "node:path";
import {
  DARK_BACKGROUND,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  LIGHT_BACKGROUND,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
} from "../shared/constants";
import { APP_NAME } from "../shared/constants";
import type { PersistedState, ThemeMode, WindowState } from "../shared/types";
import type { WindowAction, WindowActionResult } from "../shared/ipc";
import { applySecurity, hardenedWebPreferences } from "./security";
import type { JsonStore } from "./store/store";

let mainWindow: BrowserWindow | null = null;
let windowStore: JsonStore<PersistedState> | null = null;
let persistTimer: NodeJS.Timeout | null = null;

const PERSIST_DEBOUNCE_MS = 250;

export function bindWindowStore(store: JsonStore<PersistedState>): void {
  windowStore = store;
}

export function getMainWindow(): BrowserWindow | null {
  if (mainWindow && mainWindow.isDestroyed()) return null;
  return mainWindow;
}

function resolveTheme(): "dark" | "light" {
  const theme: ThemeMode = windowStore?.data.settings.theme ?? "dark";
  if (theme === "system") {
    return nativeTheme.shouldUseDarkColors ? "dark" : "light";
  }
  return theme === "light" ? "light" : "dark";
}

function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

function pickDisplay(x: number, y: number): Display {
  const displays = screen.getAllDisplays();
  const containing = displays.find((display) => {
    const area = display.workArea;
    return (
      x >= area.x && x < area.x + area.width && y >= area.y && y < area.y + area.height
    );
  });
  return containing ?? screen.getPrimaryDisplay();
}

/** Clamp persisted bounds to a visible display. */
function clampBounds(state: WindowState): Rectangle {
  const width = clampNumber(
    state.width || DEFAULT_WINDOW_WIDTH,
    MIN_WINDOW_WIDTH,
    100_000,
  );
  const height = clampNumber(
    state.height || DEFAULT_WINDOW_HEIGHT,
    MIN_WINDOW_HEIGHT,
    100_000,
  );

  const hasPosition =
    typeof state.x === "number" &&
    typeof state.y === "number" &&
    Number.isFinite(state.x) &&
    Number.isFinite(state.y);

  if (!hasPosition) {
    const area = screen.getPrimaryDisplay().workArea;
    const w = Math.min(width, area.width);
    const h = Math.min(height, area.height);
    return {
      x: Math.round(area.x + (area.width - w) / 2),
      y: Math.round(area.y + (area.height - h) / 2),
      width: w,
      height: h,
    };
  }

  const display = pickDisplay(state.x as number, state.y as number);
  const area: Rectangle = display.workArea;

  // Shrink to fit the target display.
  const finalWidth = Math.min(width, area.width);
  const finalHeight = Math.min(height, area.height);

  // Clamp origin so the window stays (mostly) on a visible display.
  const minX = area.x;
  const maxX = area.x + area.width - finalWidth;
  const minY = area.y;
  const maxY = area.y + area.height - finalHeight;

  return {
    x: Math.round(clampNumber(state.x as number, minX, Math.max(minX, maxX))),
    y: Math.round(clampNumber(state.y as number, minY, Math.max(minY, maxY))),
    width: finalWidth,
    height: finalHeight,
  };
}

function readWindowState(): WindowState {
  const persisted = windowStore?.data.window;
  return {
    x: persisted?.x,
    y: persisted?.y,
    width: persisted?.width ?? DEFAULT_WINDOW_WIDTH,
    height: persisted?.height ?? DEFAULT_WINDOW_HEIGHT,
    maximized: persisted?.maximized ?? false,
  };
}

function persistWindowState(): void {
  const win = mainWindow;
  if (!win || win.isDestroyed() || !windowStore) return;

  const maximized = win.isMaximized();
  const bounds = win.getNormalBounds();
  const next: WindowState = {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    maximized,
  };

  try {
    windowStore.update((draft) => {
      draft.window = next;
    });
  } catch {
    // Persistence must never break window interaction.
  }
}

function schedulePersist(): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistWindowState();
  }, PERSIST_DEBOUNCE_MS);
  persistTimer.unref?.();
}

export function createMainWindow(): BrowserWindow {
  const persisted = readWindowState();
  const bounds = clampBounds(persisted);

  const win = new BrowserWindow({
    title: APP_NAME,
    frame: false,
    titleBarStyle: "hidden",
    backgroundColor: resolveTheme() === "dark" ? DARK_BACKGROUND : LIGHT_BACKGROUND,
    show: false,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    webPreferences: hardenedWebPreferences(join(__dirname, "../preload/index.js")),
  });

  mainWindow = win;

  applySecurity(win);

  win.once("ready-to-show", () => {
    if (!win.isDestroyed()) win.show();
  });

  win.on("resize", schedulePersist);
  win.on("move", schedulePersist);
  win.on("maximize", () => {
    schedulePersist();
  });
  win.on("unmaximize", () => {
    schedulePersist();
  });
  win.on("close", () => {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    persistWindowState();
  });
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });

  const devServerUrl = process.env.ELECTRON_RENDERER_URL;
  if (devServerUrl) {
    void win.loadURL(devServerUrl);
  } else {
    void win.loadFile(join(__dirname, "../renderer/index.html"));
  }

  if (persisted.maximized) {
    win.maximize();
  }

  return win;
}

export function windowActionResult(action: WindowAction): WindowActionResult {
  const win = getMainWindow();
  if (!win) return { maximized: false };

  switch (action) {
    case "minimize":
      win.minimize();
      return { maximized: win.isMaximized() };
    case "maximize":
      if (win.isMaximized()) {
        win.unmaximize();
      } else {
        win.maximize();
      }
      return { maximized: win.isMaximized() };
    case "close":
      win.close();
      return { maximized: false };
    case "isMaximized":
      return { maximized: win.isMaximized() };
  }
  return { maximized: win.isMaximized() };
}
