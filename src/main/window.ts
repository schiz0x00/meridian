import { BrowserWindow, nativeTheme, screen } from "electron";
import type { Display, Rectangle } from "electron";
import { join } from "node:path";
import {
  APP_NAME,
  DARK_BACKGROUND,
  EVENT_CHANNEL,
  LIGHT_BACKGROUND,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
} from "../shared/constants";
import type { MeridianEvent } from "../shared/ipc";
import { windowChromeOptions, windowsOverlayColors } from "../shared/window-chrome";
import type { PersistedState, ThemeMode, WindowState } from "../shared/types";
import type { WindowAction, WindowActionResult } from "../shared/ipc";
import { applySecurity, hardenedWebPreferences } from "./security";
import type { JsonStore } from "./store/store";
import { mergeWindowState, resolveWindowBounds } from "./window-state";

let mainWindow: BrowserWindow | null = null;
let windowStore: JsonStore<PersistedState> | null = null;
let persistTimer: NodeJS.Timeout | null = null;
/** Set on a real quit (app menu / tray / app:quit) so hide-on-close never
 * swallows the quit-initiated close. */
let quitting = false;

export function setAppQuitting(value: boolean): void {
  quitting = value;
}

export function isAppQuitting(): boolean {
  return quitting;
}

/** True only while a tray icon actually exists (the desktop may not support
 * one, or the user may have turned it off). */
let trayPresent = false;

export function setTrayPresent(value: boolean): void {
  trayPresent = value;
}

/**
 * "Keep running in the tray when the window is closed". Requires a tray
 * icon that really exists: hiding the window without one would leave the
 * app running with no way to bring it back.
 */
export function shouldHideOnClose(): boolean {
  return (
    !quitting &&
    trayPresent &&
    windowStore?.data.settings.tray?.keepRunningInTray === true
  );
}

/** Show + focus the main window (tray open, notification click, 2nd launch). */
export function focusMainWindow(): boolean {
  const win = getMainWindow();
  if (!win) return false;
  if (win.isMinimized()) win.restore();
  if (!win.isVisible()) win.show();
  win.focus();
  return true;
}

const PERSIST_DEBOUNCE_MS = 250;
let themeListenerBound = false;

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

/** Clamp persisted bounds to a visible display (pure logic in window-state). */
function clampBounds(state: WindowState): Rectangle {
  const displays = screen.getAllDisplays();
  const areas = displays.map((d: Display) => d.workArea);
  const primaryWorkArea = screen.getPrimaryDisplay().workArea;
  const found = areas.findIndex(
    (a) => a.x === primaryWorkArea.x && a.y === primaryWorkArea.y,
  );
  return resolveWindowBounds(state, areas, found >= 0 ? found : 0);
}

function readWindowState(): WindowState {
  return mergeWindowState(windowStore?.data.window);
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

  // Window controls are the platform's own: traffic lights on macOS, a
  // caption-button overlay on Windows, the desktop's window frame elsewhere.
  const chrome = windowChromeOptions(process.platform, resolveTheme());

  const win = new BrowserWindow({
    title: APP_NAME,
    ...chrome,
    // T10d M3: the native menu bar stays hidden while its accelerators keep
    // working; shown with Alt where the platform supports it.
    autoHideMenuBar: true,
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
  // macOS hides the traffic lights in full screen; the title bar reclaims
  // their space. Sent directly: this carries no data and the lock screen
  // needs it too.
  const sendWindowState = (): void => {
    if (win.isDestroyed()) return;
    const event: MeridianEvent = {
      type: "window:state",
      fullscreen: win.isFullScreen(),
    };
    try {
      win.webContents.send(EVENT_CHANNEL, event);
    } catch {
      // The window may be tearing down.
    }
  };
  if (!themeListenerBound) {
    themeListenerBound = true;
    // "System" theme: follow the OS switching between light and dark.
    nativeTheme.on("updated", refreshWindowChrome);
  }
  win.on("enter-full-screen", sendWindowState);
  win.on("leave-full-screen", sendWindowState);
  win.webContents.on("did-finish-load", sendWindowState);

  win.on("close", (event) => {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    persistWindowState();
    // Write it now: on quit the store's own flush has already run by the
    // time this event fires, so a resize just before quitting was lost.
    try {
      windowStore?.flush();
    } catch {
      // Persistence must never block closing.
    }
    // T10d M2: with "keep running in the tray" on, closing hides the window
    // and monitoring continues; a real quit (setAppQuitting) still closes.
    if (shouldHideOnClose()) {
      event.preventDefault();
      win.hide();
    }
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

/**
 * Re-colour the native chrome after a theme change. Only Windows needs it:
 * its caption-button overlay is painted by the OS in colours we pass in.
 */
export function refreshWindowChrome(): void {
  const win = getMainWindow();
  if (!win) return;
  const theme = resolveTheme();
  try {
    win.setBackgroundColor(theme === "dark" ? DARK_BACKGROUND : LIGHT_BACKGROUND);
    if (process.platform === "win32") {
      win.setTitleBarOverlay(windowsOverlayColors(theme));
    }
  } catch {
    // Cosmetic only; never let it break a settings change.
  }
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
