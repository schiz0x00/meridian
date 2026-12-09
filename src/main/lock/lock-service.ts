import { existsSync, readFileSync } from "node:fs";
import { MeridianError } from "../../shared/ipc";
import type { LockStatus, LockUnlockResult } from "../../shared/types";
import { atomicWriteFileSync } from "../store/atomic";
import {
  hashPasscode,
  validatePasscode,
  verifyPasscode,
  type StoredPasscodeHash,
} from "./passcode";

/**
 * App-lock state machine (T8c).
 *
 * IMPORTANT — what this lock is and is NOT:
 * The lock is an access gate for the *running* app (the desktop equivalent of
 * a phone's biometric/passcode screen lock). It is enforced in the main
 * process through the central IPC check, so a locked renderer cannot invoke
 * application handlers, receive broadcasts, or pull terminal data. It is NOT
 * extra encryption of the data files: `config.json` and `secrets.enc` keep
 * exactly their existing protection (the secret store's master key), and an
 * attacker who can read the user-data directory while the app is closed is
 * not stopped by this lock. The passcode itself is stored only as an scrypt
 * hash (see passcode.ts) and is never logged or returned.
 *
 * States: `disabled` (no passcode), `unlocked`, `locked`. With a passcode set
 * the app starts `locked`. Unlock failures are throttled: after 5 consecutive
 * failures the next attempt is refused until a delay passes (30 s, doubling
 * per further failure, capped at 15 minutes). The failure count and the
 * next-allowed time are persisted in `lock.json`, so restarting the app does
 * not reset the backoff; a successful unlock resets both.
 *
 * The service is Electron-free and unit-testable: the clock (`now`), the
 * security settings source, and the state-change callback are injected. The
 * thin Electron adapter (powerMonitor / window events) lives in
 * `electron-adapter.ts`.
 */

export const LOCK_MAX_FAILURES = 5;
export const LOCK_BASE_BACKOFF_MS = 30_000;
export const LOCK_MAX_BACKOFF_MS = 15 * 60 * 1000;
export const LOCK_ACTIVITY_THROTTLE_MS = 15_000;

export interface LockSecuritySettings {
  autoLockMinutes: number;
  lockOnMinimize: boolean;
}

/** T10d M6a: why the lock engaged (recorded as the audit detail). */
export type LockReason = "manual" | "idle" | "minimize" | "suspend";

export interface LockServiceDeps {
  /** Path of the persisted lock state file (written mode 0600). */
  filePath: string;
  /** Live security settings (read on demand so changes apply immediately). */
  getSecuritySettings: () => LockSecuritySettings;
  /** Epoch-ms clock; defaults to Date.now. */
  now?: () => number;
  /** Called after every state change with the fresh public status. */
  onStateChange?: (status: LockStatus) => void;
  /** Called when the lock engages (e.g. to flush held terminal data on unlock). */
  onUnlocked?: () => void;
  /** T10d M6a: audit sink for successful unlock / lock engagement.
   * Receives (`lock.unlock`, no detail) or (`lock.lock`, reason). The
   * passcode is never passed here. */
  onAudit?: (action: "lock.unlock" | "lock.lock", detail?: string) => void;
}

interface LockFileShape {
  version: 1;
  passcodeHash: StoredPasscodeHash | null;
  failures: number;
  nextRetryAt: number;
}

export type LockStateName = "disabled" | "unlocked" | "locked";

function isStoredHash(value: unknown): value is StoredPasscodeHash {
  if (typeof value !== "object" || value === null) return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c.salt === "string" &&
    typeof c.hash === "string" &&
    typeof c.N === "number" &&
    typeof c.r === "number" &&
    typeof c.p === "number" &&
    typeof c.keyLen === "number"
  );
}

export class LockService {
  private readonly filePath: string;
  private readonly getSecuritySettings: () => LockSecuritySettings;
  private readonly nowFn: () => number;
  private readonly onStateChange?: (status: LockStatus) => void;
  private readonly onUnlocked?: () => void;
  private readonly onAudit?: LockServiceDeps["onAudit"];

  private passcodeHash: StoredPasscodeHash | null = null;
  private failures = 0;
  private nextRetryAt = 0;
  private lockedState = false;
  private lastActivityAt = 0;
  private timer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(deps: LockServiceDeps) {
    this.filePath = deps.filePath;
    this.getSecuritySettings = deps.getSecuritySettings;
    this.nowFn = deps.now ?? Date.now;
    this.onStateChange = deps.onStateChange;
    this.onUnlocked = deps.onUnlocked;
    this.onAudit = deps.onAudit;
    this.load();
    // With a passcode set the app starts locked.
    this.lockedState = this.passcodeHash !== null;
    this.lastActivityAt = this.nowFn();
  }

  /* ---------------------------------------------------------------------- */
  /* Status                                                                  */
  /* ---------------------------------------------------------------------- */

  get state(): LockStateName {
    if (!this.passcodeHash) return "disabled";
    return this.lockedState ? "locked" : "unlocked";
  }

  get enabled(): boolean {
    return this.passcodeHash !== null;
  }

  isLocked(): boolean {
    return this.passcodeHash !== null && this.lockedState;
  }

  /** Remaining lockout in ms (0 when an unlock attempt is allowed now). */
  retryAfterMs(): number {
    const remaining = this.nextRetryAt - this.nowFn();
    return remaining > 0 ? Math.ceil(remaining) : 0;
  }

  status(): LockStatus {
    const settings = this.getSecuritySettings();
    return {
      enabled: this.enabled,
      locked: this.isLocked(),
      retryAfterMs: this.retryAfterMs(),
      autoLockMinutes: settings.autoLockMinutes,
      lockOnMinimize: settings.lockOnMinimize,
    };
  }

  private audit(action: "lock.unlock" | "lock.lock", detail?: string): void {
    try {
      this.onAudit?.(action, detail);
    } catch {
      // Auditing must never break lock transitions.
    }
  }

  private emit(): void {
    try {
      this.onStateChange?.(this.status());
    } catch {
      // A broken listener must not break lock transitions.
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Passcode management                                                     */
  /* ---------------------------------------------------------------------- */

  setPasscode(input: { current?: string; next: string }): LockStatus {
    let next: string;
    try {
      next = validatePasscode(input.next);
    } catch {
      throw new MeridianError(
        "VALIDATION",
        "Passcode must be between 6 and 128 characters",
      );
    }
    if (this.passcodeHash) {
      if (this.isLocked()) {
        throw new MeridianError(
          "LOCKED",
          "Unlock the app before changing the passcode",
        );
      }
      if (
        input.current === undefined ||
        !verifyPasscode(input.current, this.passcodeHash)
      ) {
        throw new MeridianError("AUTH_FAILED", "Current passcode is incorrect");
      }
    }
    this.passcodeHash = hashPasscode(next);
    this.failures = 0;
    this.nextRetryAt = 0;
    this.lockedState = false;
    this.lastActivityAt = this.nowFn();
    this.persist();
    this.reschedule();
    this.emit();
    return this.status();
  }

  removePasscode(input: { current: string }): LockStatus {
    if (!this.passcodeHash) return this.status();
    if (this.isLocked()) {
      throw new MeridianError("LOCKED", "Unlock the app before removing the passcode");
    }
    if (!verifyPasscode(input.current, this.passcodeHash)) {
      throw new MeridianError("AUTH_FAILED", "Current passcode is incorrect");
    }
    this.passcodeHash = null;
    this.failures = 0;
    this.nextRetryAt = 0;
    this.lockedState = false;
    this.clearTimer();
    this.persist();
    this.emit();
    return this.status();
  }

  /* ---------------------------------------------------------------------- */
  /* Unlock / lock                                                           */
  /* ---------------------------------------------------------------------- */

  unlock(passcode: string): LockUnlockResult {
    if (!this.passcodeHash) return { ok: true };
    if (!this.lockedState) return { ok: true };
    const retryAfterMs = this.retryAfterMs();
    if (retryAfterMs > 0) {
      return { ok: false, retryAfterMs };
    }
    if (verifyPasscode(passcode, this.passcodeHash)) {
      this.failures = 0;
      this.nextRetryAt = 0;
      this.lockedState = false;
      this.lastActivityAt = this.nowFn();
      this.persist();
      this.reschedule();
      this.audit("lock.unlock");
      this.emit();
      try {
        this.onUnlocked?.();
      } catch {
        // Best effort (terminal flush).
      }
      return { ok: true };
    }
    this.failures += 1;
    if (this.failures >= LOCK_MAX_FAILURES) {
      const steps = this.failures - LOCK_MAX_FAILURES;
      const delay = Math.min(LOCK_BASE_BACKOFF_MS * 2 ** steps, LOCK_MAX_BACKOFF_MS);
      this.nextRetryAt = this.nowFn() + delay;
    }
    this.persist();
    const result: LockUnlockResult = { ok: false };
    const remaining = this.retryAfterMs();
    if (remaining > 0) result.retryAfterMs = remaining;
    this.emit();
    return result;
  }

  lockNow(reason: LockReason = "manual"): LockStatus {
    if (this.passcodeHash && !this.lockedState) {
      this.lockedState = true;
      this.clearTimer();
      this.audit("lock.lock", reason);
      this.emit();
    }
    return this.status();
  }

  /* ---------------------------------------------------------------------- */
  /* Activity / auto-lock                                                    */
  /* ---------------------------------------------------------------------- */

  /**
   * Renderer activity ping (at most every 15 s by contract). Pings inside
   * the throttle window are ignored so a chatty renderer cannot keep the
   * timer perpetually rearmed with sub-second granularity; activity at or
   * after the window resets the idle deadline.
   */
  activity(): void {
    if (this.isLocked() || !this.passcodeHash) return;
    const now = this.nowFn();
    if (
      this.lastActivityAt !== 0 &&
      now - this.lastActivityAt < LOCK_ACTIVITY_THROTTLE_MS
    ) {
      return;
    }
    this.lastActivityAt = now;
    this.reschedule();
  }

  /** Lock if the idle deadline has passed. Returns true when it engaged. */
  checkAutoLock(): boolean {
    if (this.isLocked() || !this.passcodeHash) return false;
    const minutes = this.getSecuritySettings().autoLockMinutes;
    if (minutes <= 0) return false;
    if (this.nowFn() - this.lastActivityAt >= minutes * 60_000) {
      this.lockNow("idle");
      return true;
    }
    return false;
  }

  /** Re-read settings and re-arm/cancel the idle timer ("applies immediately"). */
  syncSettings(): void {
    if (this.isLocked() || !this.passcodeHash) {
      this.clearTimer();
      return;
    }
    this.reschedule();
  }

  private reschedule(): void {
    this.clearTimer();
    if (this.disposed || this.isLocked() || !this.passcodeHash) return;
    const minutes = this.getSecuritySettings().autoLockMinutes;
    if (minutes <= 0) return;
    const remaining = this.lastActivityAt + minutes * 60_000 - this.nowFn();
    const delay = Math.max(0, remaining);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.checkAutoLock()) this.reschedule();
    }, delay);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* OS / window triggers (driven by the Electron adapter)                   */
  /* ---------------------------------------------------------------------- */

  /** Window minimised or hidden: locks only when `lockOnMinimize` is set. */
  handleWindowHidden(): void {
    if (this.getSecuritySettings().lockOnMinimize) this.lockNow("minimize");
  }

  /** OS lock-screen or suspend: always locks (when a passcode is set). */
  handleOsLockOrSuspend(): void {
    this.lockNow("suspend");
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
  }

  /* ---------------------------------------------------------------------- */
  /* Persistence                                                             */
  /* ---------------------------------------------------------------------- */

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null) return;
      const c = parsed as Record<string, unknown>;
      if (c.version !== 1) return;
      this.passcodeHash = isStoredHash(c.passcodeHash) ? c.passcodeHash : null;
      this.failures =
        typeof c.failures === "number" && Number.isFinite(c.failures) && c.failures >= 0
          ? Math.floor(c.failures)
          : 0;
      this.nextRetryAt =
        typeof c.nextRetryAt === "number" && Number.isFinite(c.nextRetryAt)
          ? c.nextRetryAt
          : 0;
    } catch {
      // A corrupt lock file must not brick the app: start disabled with a
      // clean counter. (The hash is the only gate; losing it disables lock.)
      this.passcodeHash = null;
      this.failures = 0;
      this.nextRetryAt = 0;
    }
  }

  private persist(): void {
    const shape: LockFileShape = {
      version: 1,
      passcodeHash: this.passcodeHash,
      failures: this.failures,
      nextRetryAt: this.nextRetryAt,
    };
    try {
      atomicWriteFileSync(this.filePath, `${JSON.stringify(shape)}\n`, 0o600);
    } catch {
      // Persistence failure (disk full) must not crash the lock flow; the
      // in-memory state remains authoritative for this run.
    }
  }
}
