import { powerMonitor } from "electron";
import type { BrowserWindow } from "electron";
import type { LockService } from "./lock-service";

/**
 * Thin Electron adapter for the app lock (T8c). All policy (when to lock,
 * backoff, persistence) lives in the Electron-free {@link LockService}; this
 * adapter only forwards OS/window signals:
 * - `powerMonitor` `lock-screen` / `suspend`  -> lock immediately,
 * - window `minimize` / `hide`                -> lock if `lockOnMinimize`.
 * Returns a detach function that removes every listener.
 */
export function attachLockElectronAdapter(
  lock: LockService,
  getWindow: () => BrowserWindow | null,
): () => void {
  const onOsLock = (): void => lock.handleOsLockOrSuspend();
  powerMonitor.on("lock-screen", onOsLock);
  powerMonitor.on("suspend", onOsLock);

  const win = getWindow();
  const onHidden = (): void => lock.handleWindowHidden();
  win?.on("minimize", onHidden);
  win?.on("hide", onHidden);

  return () => {
    powerMonitor.removeListener("lock-screen", onOsLock);
    powerMonitor.removeListener("suspend", onOsLock);
    win?.removeListener("minimize", onHidden);
    win?.removeListener("hide", onHidden);
  };
}
