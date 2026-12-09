import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IPC } from "../../src/shared/ipc";
import type { LockStatus } from "../../src/shared/types";
import { hashPasscode, verifyPasscode } from "../../src/main/lock/passcode";
import { LockService } from "../../src/main/lock/lock-service";
import type { LockSecuritySettings } from "../../src/main/lock/lock-service";
import {
  LOCK_ALLOWED_CHANNELS,
  isChannelAllowedWhileLocked,
  redactedAlertNotification,
  shouldDeliverEventWhileLocked,
} from "../../src/main/lock/gating";
import { HeldTerminalDataGate } from "../../src/main/lock/terminal-gate";
import type { MeridianEvent } from "../../src/shared/ipc";

let dir: string;
let nowMs: number;
let settings: LockSecuritySettings;
let emitted: LockStatus[];

function makeService(): LockService {
  return new LockService({
    filePath: join(dir, "lock.json"),
    getSecuritySettings: () => settings,
    now: () => nowMs,
    onStateChange: (status) => emitted.push(status),
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "meridian-lock-"));
  nowMs = 1_700_000_000_000;
  settings = { autoLockMinutes: 0, lockOnMinimize: false };
  emitted = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("passcode hashing", () => {
  it("hashes with scrypt params and verifies in constant time", () => {
    const stored = hashPasscode("correct horse battery");
    expect(stored.N).toBe(2 ** 15);
    expect(stored.r).toBe(8);
    expect(stored.p).toBe(1);
    expect(Buffer.from(stored.salt, "base64")).toHaveLength(16);
    expect(Buffer.from(stored.hash, "base64")).toHaveLength(32);
    expect(verifyPasscode("correct horse battery", stored)).toBe(true);
    expect(verifyPasscode("wrong horse battery x", stored)).toBe(false);
    // Random salt: same passcode hashes differently each time.
    expect(hashPasscode("correct horse battery").salt).not.toBe(stored.salt);
  });

  it("rejects passcodes outside 6..128 characters", () => {
    expect(() => hashPasscode("short")).toThrow();
    expect(() => hashPasscode("x".repeat(129))).toThrow();
  });
});

describe("lock state machine", () => {
  it("starts disabled, locks on restart after a passcode is set", () => {
    const svc = makeService();
    expect(svc.state).toBe("disabled");
    expect(svc.isLocked()).toBe(false);
    svc.setPasscode({ next: "open-sesame-1" });
    expect(svc.state).toBe("unlocked");

    const restarted = makeService();
    expect(restarted.state).toBe("locked");
    expect(restarted.isLocked()).toBe(true);
    expect(restarted.unlock("open-sesame-1")).toEqual({ ok: true });
    expect(restarted.state).toBe("unlocked");
  });

  it("requires the current passcode to change or remove it", () => {
    const svc = makeService();
    svc.setPasscode({ next: "first-pass-1" });
    expect(() => svc.setPasscode({ next: "second-pass-1" })).toThrow();
    expect(() =>
      svc.setPasscode({ current: "nope-nope-1", next: "second-pass-1" }),
    ).toThrow();
    svc.setPasscode({ current: "first-pass-1", next: "second-pass-1" });
    svc.lockNow();
    expect(() => svc.removePasscode({ current: "second-pass-1" })).toThrow();
    expect(svc.unlock("second-pass-1").ok).toBe(true);
    svc.removePasscode({ current: "second-pass-1" });
    expect(svc.state).toBe("disabled");
  });

  it("auto-locks after autoLockMinutes of inactivity", () => {
    settings = { autoLockMinutes: 1, lockOnMinimize: false };
    const svc = makeService();
    svc.setPasscode({ next: "idle-pass-123" });
    // Activity at t0 (setPasscode stamps it); just before the deadline: open.
    nowMs += 59_000;
    expect(svc.checkAutoLock()).toBe(false);
    nowMs += 2_000;
    expect(svc.checkAutoLock()).toBe(true);
    expect(svc.isLocked()).toBe(true);
  });

  it("throttles activity pings to one per 15 s window", () => {
    settings = { autoLockMinutes: 1, lockOnMinimize: false };
    const svc = makeService();
    svc.setPasscode({ next: "throttle-pass-1" });
    // t0+10s ping ignored (inside throttle window): deadline stays t0+60s.
    nowMs += 10_000;
    svc.activity();
    nowMs += 51_000; // t0+61s, >60s after t0 but <60s after the t0+10s ping
    expect(svc.checkAutoLock()).toBe(true);
  });

  it("accepts activity after the throttle window and extends the deadline", () => {
    settings = { autoLockMinutes: 1, lockOnMinimize: false };
    const svc = makeService();
    svc.setPasscode({ next: "extend-pass-123" });
    nowMs += 20_000;
    svc.activity(); // accepted (>15s since t0)
    nowMs += 50_000; // 70s after start, 50s after accepted activity
    expect(svc.checkAutoLock()).toBe(false);
    nowMs += 11_000;
    expect(svc.checkAutoLock()).toBe(true);
  });

  it("locks on minimise only when lockOnMinimize is set", () => {
    const svc = makeService();
    svc.setPasscode({ next: "minimize-pass-1" });
    svc.handleWindowHidden();
    expect(svc.isLocked()).toBe(false);
    settings = { autoLockMinutes: 0, lockOnMinimize: true };
    svc.handleWindowHidden();
    expect(svc.isLocked()).toBe(true);
  });

  it("locks on OS lock/suspend regardless of lockOnMinimize", () => {
    const svc = makeService();
    svc.setPasscode({ next: "os-lock-pass-1" });
    svc.handleOsLockOrSuspend();
    expect(svc.isLocked()).toBe(true);
  });

  it("syncSettings applies a new auto-lock window immediately", () => {
    const svc = makeService();
    svc.setPasscode({ next: "sync-pass-12345" });
    settings = { autoLockMinutes: 1, lockOnMinimize: false };
    svc.syncSettings();
    nowMs += 61_000;
    expect(svc.checkAutoLock()).toBe(true);
  });

  it("emits lock:state transitions through the callback", () => {
    const svc = makeService();
    svc.setPasscode({ next: "emit-pass-12345" });
    svc.lockNow();
    expect(emitted.map((s) => s.locked)).toEqual([false, true]);
    expect(emitted[1]).toMatchObject({ enabled: true, locked: true });
  });
});

describe("unlock backoff", () => {
  it("refuses attempts after 5 failures, doubling 30s -> 60s, capped, persisted", () => {
    const svc = makeService();
    svc.setPasscode({ next: "backoff-pass-1" });
    svc.lockNow();

    for (let i = 0; i < 4; i += 1) {
      const r = svc.unlock("wrong-pass-1");
      expect(r.ok).toBe(false);
      expect(r.retryAfterMs).toBeUndefined();
    }
    // 5th failure engages a 30 s lockout.
    const fifth = svc.unlock("wrong-pass-1");
    expect(fifth.ok).toBe(false);
    expect(fifth.retryAfterMs).toBeGreaterThan(29_000);
    expect(fifth.retryAfterMs).toBeLessThanOrEqual(30_000);

    // Even the correct passcode is refused during the lockout.
    expect(svc.unlock("backoff-pass-1").ok).toBe(false);

    // Restarting does not reset the counter or the lockout.
    const restarted = makeService();
    expect(restarted.status().retryAfterMs).toBeGreaterThan(0);
    expect(restarted.unlock("backoff-pass-1").ok).toBe(false);

    // After 30 s the next failure doubles the delay to 60 s.
    nowMs += 30_001;
    const sixth = restarted.unlock("wrong-pass-1");
    expect(sixth.retryAfterMs).toBeGreaterThan(59_000);
    expect(sixth.retryAfterMs).toBeLessThanOrEqual(60_000);

    // Correct passcode after the lockout succeeds and resets everything.
    nowMs += 60_001;
    expect(restarted.unlock("backoff-pass-1")).toEqual({ ok: true });
    expect(restarted.status().retryAfterMs).toBe(0);
    restarted.lockNow();
    const afterReset = restarted.unlock("wrong-pass-1");
    expect(afterReset.retryAfterMs).toBeUndefined();
  });

  it("never reveals more than ok / retryAfterMs", () => {
    const svc = makeService();
    svc.setPasscode({ next: "reveal-pass-123" });
    svc.lockNow();
    const r = svc.unlock("whatever-123");
    expect(Object.keys(r)).toEqual(["ok"]);
  });
});

describe("central gating rules", () => {
  it("allows only the explicit allow-list while locked (enumerates every channel)", () => {
    const allChannels = Object.values(IPC);
    expect(allChannels.length).toBeGreaterThan(50);
    for (const channel of allChannels) {
      if (LOCK_ALLOWED_CHANNELS.has(channel)) {
        expect(isChannelAllowedWhileLocked(channel)).toBe(true);
      } else {
        expect(isChannelAllowedWhileLocked(channel)).toBe(false);
      }
    }
    expect(isChannelAllowedWhileLocked(IPC.backupExportEncrypted)).toBe(false);
    expect(isChannelAllowedWhileLocked(IPC.auditList)).toBe(false);
    expect(isChannelAllowedWhileLocked(IPC.lockStatus)).toBe(true);
    expect(isChannelAllowedWhileLocked(IPC.lockUnlock)).toBe(true);
    expect(isChannelAllowedWhileLocked(IPC.appWindow)).toBe(true);
    expect(isChannelAllowedWhileLocked(IPC.appQuit)).toBe(true);
    expect(isChannelAllowedWhileLocked(IPC.appBootstrap)).toBe(true);
  });

  it("delivers only lock-state and settings events while locked", () => {
    const allowed: MeridianEvent[] = [
      {
        type: "lock:state",
        status: {
          enabled: true,
          locked: true,
          retryAfterMs: 0,
          autoLockMinutes: 0,
          lockOnMinimize: false,
        },
      },
      {
        type: "settings:changed",
        settings: undefined as unknown as MeridianEvent extends { settings: infer S }
          ? S
          : never,
      },
    ];
    for (const event of allowed) {
      expect(shouldDeliverEventWhileLocked(event)).toBe(true);
    }
    const dropped: MeridianEvent[] = [
      { type: "servers:changed", servers: [] },
      { type: "metrics:update", runtime: undefined as never, point: null },
      { type: "audit:appended", entry: { t: "x", action: "a", outcome: "ok" } },
      { type: "terminal:sessions", sessions: [] },
      { type: "toast", toast: { kind: "info", title: "t" } },
    ];
    for (const event of dropped) {
      expect(shouldDeliverEventWhileLocked(event)).toBe(false);
    }
  });

  it("redacts desktop notifications while locked", () => {
    expect(redactedAlertNotification()).toEqual({
      title: "Alert on a server",
      body: "Alert on a server",
    });
  });
});

describe("held terminal data gate", () => {
  it("holds output while locked and releases it in order on unlock, with no duplication", () => {
    let locked = false;
    const sent: string[] = [];
    const gate = new HeldTerminalDataGate({
      isLocked: () => locked,
      send: (_sessionId, bytes) => sent.push(new TextDecoder().decode(bytes)),
    });
    gate.push("s1", new TextEncoder().encode("before-"));
    locked = true;
    gate.push("s1", new TextEncoder().encode("held-1 "));
    gate.push("s1", new TextEncoder().encode("held-2 "));
    expect(sent).toEqual(["before-"]);
    expect(gate.heldByteCount).toBeGreaterThan(0);

    locked = false;
    gate.flush();
    expect(sent).toEqual(["before-", "held-1 ", "held-2 "]);
    // Second flush is a no-op: nothing duplicated.
    gate.flush();
    expect(sent).toEqual(["before-", "held-1 ", "held-2 "]);

    gate.push("s1", new TextEncoder().encode("after"));
    expect(sent).toEqual(["before-", "held-1 ", "held-2 ", "after"]);
  });

  it("preserves order when a new chunk races the flush", () => {
    let locked = true;
    const sent: string[] = [];
    const gate = new HeldTerminalDataGate({
      isLocked: () => locked,
      send: (_s, bytes) => sent.push(new TextDecoder().decode(bytes)),
    });
    gate.push("s1", new TextEncoder().encode("held"));
    locked = false;
    gate.push("s1", new TextEncoder().encode("live"));
    expect(sent).toEqual(["held", "live"]);
  });
});
