import { app, safeStorage } from "electron";
import { Logger } from "./logger";
import { ensureAppDirs, getAppPaths, isTestMode, resolveUserDataDir } from "./paths";
import { addAllowedOrigin } from "./security";
import { createDefaultState } from "./store/defaults";
import { JsonStore } from "./store/store";
import { SecretStore } from "./store/secrets";
import { closeAllConnections, registerAllIpc } from "./ipc/index";
import type { IpcContext } from "./ipc/index";
import { bindWindowStore, createMainWindow, getMainWindow } from "./window";
import { attachLockElectronAdapter } from "./lock/electron-adapter";
import type { PersistedState } from "../shared/types";
import { STORE_VERSION } from "../shared/constants";

let store: JsonStore<PersistedState> | null = null;
let secrets: SecretStore | null = null;
let logger: Logger | null = null;
let ipcRegistered = false;

function resolveAppOrigin(): void {
  // The app always loads its own bundle; `file://` is allowed by default.
  const devServerUrl = process.env.ELECTRON_RENDERER_URL;
  if (devServerUrl) {
    try {
      addAllowedOrigin(new URL(devServerUrl).origin);
    } catch {
      // Ignore malformed dev-server URL; navigation falls back to file://.
    }
  }
}

async function bootstrap(): Promise<void> {
  const paths = getAppPaths();
  ensureAppDirs(paths);

  const appLogger = new Logger({
    filePath: paths.logFile,
    console: !app.isPackaged,
  });
  logger = appLogger;

  appLogger.info("Meridian starting", {
    version: app.getVersion(),
    platform: process.platform,
    testMode: isTestMode(),
  });

  const appStore = new JsonStore<PersistedState>({
    filePath: paths.storeFile,
    defaults: { ...createDefaultState(), version: STORE_VERSION },
    logger: appLogger,
  });
  appStore.load();
  store = appStore;

  const secretStore = new SecretStore({
    dir: paths.userData,
    testMode: isTestMode(),
    testMasterKey: process.env.MERIDIAN_TEST_MASTER_KEY,
    safeStorage,
    logger: appLogger,
  });
  // Never block startup on secrets; surface locked state via bootstrap.
  try {
    secretStore.init();
  } catch (error) {
    appLogger.error("Secret store initialization failed; starting locked", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  secrets = secretStore;

  resolveAppOrigin();
  bindWindowStore(appStore);

  let ctx: IpcContext | null = null;
  if (!ipcRegistered) {
    ctx = {
      store: appStore,
      secrets: secretStore,
      logger: appLogger,
      paths,
      version: app.getVersion(),
    };
    registerAllIpc(ctx);
    ipcRegistered = true;
  }

  const mainWindow = createMainWindow();

  // App lock (T8c): forward OS lock/suspend and window hide/minimize signals.
  if (ctx?.lockService) {
    attachLockElectronAdapter(ctx.lockService, getMainWindow);
  }

  // Pause-when-hidden: feed window visibility into the metrics service.
  // The initial (not yet shown) state is seeded from isVisible(); the
  // tracker's own user-pause reason is independent, so a user pause
  // survives hide/show.
  const metricsService = ctx?.metricsService;
  if (metricsService) {
    metricsService.setWindowHidden(!mainWindow.isVisible());
    mainWindow.on("hide", () => metricsService.setWindowHidden(true));
    mainWindow.on("minimize", () => metricsService.setWindowHidden(true));
    mainWindow.on("show", () => metricsService.setWindowHidden(false));
    mainWindow.on("restore", () => metricsService.setWindowHidden(false));
  }
}

function flushAndLog(message: string, error?: unknown): void {
  try {
    logger?.error(message, {
      error: error instanceof Error ? error.message : String(error ?? ""),
    });
  } catch {
    // Best effort.
  }
}

process.on("uncaughtException", (error) => {
  flushAndLog("uncaughtException", error);
  // Keep the app alive per lifecycle requirements.
});

process.on("unhandledRejection", (reason) => {
  flushAndLog("unhandledRejection", reason);
});

// Honor MERIDIAN_USER_DATA before requesting the single-instance lock so the
// lock and on-disk state share the same directory.
app.setPath("userData", resolveUserDataDir());

// Single-instance lock: a second launch focuses the existing window.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const win = getMainWindow();
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  void app
    .whenReady()
    .then(() => bootstrap())
    .catch((error) => {
      flushAndLog("Failed to start Meridian", error);
    });

  app.on("window-all-closed", () => {
    // Single-window app: quit when the window closes (except macOS convention
    // is intentionally not used here to keep behavior uniform).
    app.quit();
  });

  app.on("before-quit", () => {
    void closeAllConnections();
    try {
      store?.flush();
    } catch (error) {
      flushAndLog("Failed to flush store on quit", error);
    }
    try {
      secrets?.flush();
    } catch (error) {
      flushAndLog("Failed to flush secrets on quit", error);
    }
    try {
      logger?.flush();
    } catch {
      // Best effort.
    }
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.close();
    }
  });
}
