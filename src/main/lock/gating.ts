import { IPC } from "../../shared/ipc";
import type { MeridianEvent } from "../../shared/ipc";

/**
 * Central lock gating rules (T8c), kept Electron-free so they are unit
 * testable by enumerating the {@link IPC} constant.
 *
 * While the app is locked, `registerHandler` rejects every channel EXCEPT
 * this allow-list:
 * - lock status + unlock (the lock screen itself),
 * - window controls (minimise/maximise/close/isMaximized),
 * - quit,
 * - the (redacted) bootstrap handler, which branches internally.
 * Everything else — including backup operations and the test ping — fails
 * with a `LOCKED` error. `lock:activity` is rejected while locked (it is a
 * no-op then anyway); `lock:setPasscode` / `lock:removePasscode` require an
 * unlocked app, or a disabled lock (in which case nothing is locked).
 */
export const LOCK_ALLOWED_CHANNELS: ReadonlySet<string> = new Set([
  IPC.lockStatus,
  IPC.lockUnlock,
  IPC.appWindow,
  IPC.appQuit,
  IPC.appBootstrap,
]);

export function isChannelAllowedWhileLocked(channel: string): boolean {
  return LOCK_ALLOWED_CHANNELS.has(channel);
}

/** Event types delivered to the renderer while locked. */
export const LOCK_ALLOWED_EVENT_TYPES: ReadonlySet<string> = new Set([
  "lock:state",
  // Settings-theme events: the lock screen follows the app theme. The
  // `settings:changed` payload carries no secrets or inventory.
  "settings:changed",
  // Full-screen flag only; the lock screen's top strip lays out around the
  // native window buttons like the title bar does.
  "window:state",
]);

export function shouldDeliverEventWhileLocked(event: MeridianEvent): boolean {
  return LOCK_ALLOWED_EVENT_TYPES.has(event.type);
}

/**
 * Desktop-notification content while locked: a generic line with no server
 * names, rule names or values.
 */
export function redactedAlertNotification(): { title: string; body: string } {
  return { title: "Alert on a server", body: "Alert on a server" };
}
