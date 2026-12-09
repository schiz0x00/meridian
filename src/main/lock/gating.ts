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
 *
 * T12a composition with the secret-store passphrase: the two locks are
 * independent, and the secret store is unlocked FIRST. The app-lock
 * passcode hash lives in its own `lock.json` file (see lock-service.ts),
 * never in the secret store, so unlocking the secret store neither needs
 * nor affects the app lock — after a passphrase unlock the app lock (when
 * set) still engages and still verifies against `lock.json` exactly as
 * before. While the secret store is locked, `secrets:status` /
 * `secrets:unlock` are therefore allowed through BOTH gates (they are in
 * both allow-lists below); `lock:unlock` stays refused until the secret
 * store is unlocked, which is what makes the passphrase screen come first.
 */
export const LOCK_ALLOWED_CHANNELS: ReadonlySet<string> = new Set([
  IPC.lockStatus,
  IPC.lockUnlock,
  IPC.appWindow,
  IPC.appQuit,
  IPC.appBootstrap,
  /* T12a: the secret-store screen must be reachable while app-locked. */
  IPC.secretsStatus,
  IPC.secretsUnlock,
]);

export function isChannelAllowedWhileLocked(channel: string): boolean {
  return LOCK_ALLOWED_CHANNELS.has(channel);
}

/**
 * While the secret store needs a passphrase (T12a), only the passphrase
 * screen's own channels plus the redacted bootstrap, window controls,
 * quit and the (read-only) lock status may run; everything else rejects
 * with `LOCKED`. `secrets:changePassphrase` is deliberately absent: it
 * requires an unlocked store.
 */
export const SECRETS_LOCKED_ALLOWED_CHANNELS: ReadonlySet<string> = new Set([
  IPC.secretsStatus,
  IPC.secretsUnlock,
  IPC.appBootstrap,
  IPC.appWindow,
  IPC.appQuit,
  IPC.lockStatus,
]);

export function isChannelAllowedWhileSecretsLocked(channel: string): boolean {
  return SECRETS_LOCKED_ALLOWED_CHANNELS.has(channel);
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
  /* T12a: secret-store status (mode/locked/initialized only, no data). */
  "secrets:state",
]);

export function shouldDeliverEventWhileLocked(event: MeridianEvent): boolean {
  return LOCK_ALLOWED_EVENT_TYPES.has(event.type);
}

/** Event types delivered while the secret store is locked (T12a). */
export const SECRETS_LOCKED_ALLOWED_EVENT_TYPES: ReadonlySet<string> = new Set([
  "secrets:state",
  "lock:state",
  "settings:changed",
  "window:state",
]);

export function shouldDeliverEventWhileSecretsLocked(event: MeridianEvent): boolean {
  return SECRETS_LOCKED_ALLOWED_EVENT_TYPES.has(event.type);
}

/**
 * Desktop-notification content while locked: a generic line with no server
 * names, rule names or values.
 */
export function redactedAlertNotification(): { title: string; body: string } {
  return { title: "Alert on a server", body: "Alert on a server" };
}
