import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LockService } from "../../src/main/lock/lock-service";

let dir: string;
let nowMs: number;
const events: Array<{ action: string; detail?: string }> = [];

function makeService(): LockService {
  return new LockService({
    filePath: join(dir, "lock.json"),
    getSecuritySettings: () => ({ autoLockMinutes: 5, lockOnMinimize: true }),
    now: () => nowMs,
    onAudit: (action, detail) =>
      events.push(detail === undefined ? { action } : { action, detail }),
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "meridian-lock-audit-"));
  nowMs = 1_700_000_000_000;
  events.length = 0;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("lock audit events (T10d M6a)", () => {
  it("audits successful unlock and manual/idle/minimize/suspend locks, never the passcode", () => {
    const svc = makeService();
    svc.setPasscode({ next: "open-sesame-1" });
    svc.lockNow();
    expect(events).toEqual([{ action: "lock.lock", detail: "manual" }]);

    // Failed unlock is not a successful unlock.
    expect(svc.unlock("wrong-code")).toEqual({ ok: false });
    expect(events).toHaveLength(1);

    expect(svc.unlock("open-sesame-1")).toEqual({ ok: true });
    expect(events[events.length - 1]).toEqual({ action: "lock.unlock" });

    // Idle auto-lock.
    nowMs += 6 * 60_000;
    expect(svc.checkAutoLock()).toBe(true);
    expect(events[events.length - 1]).toEqual({ action: "lock.lock", detail: "idle" });

    svc.unlock("open-sesame-1");
    svc.handleWindowHidden();
    expect(events[events.length - 1]).toEqual({
      action: "lock.lock",
      detail: "minimize",
    });

    svc.unlock("open-sesame-1");
    svc.handleOsLockOrSuspend();
    expect(events[events.length - 1]).toEqual({
      action: "lock.lock",
      detail: "suspend",
    });

    // No passcode or wrong attempts anywhere in the audit stream.
    const serialised = JSON.stringify(events);
    expect(serialised).not.toContain("open-sesame-1");
    expect(serialised).not.toContain("wrong-code");
  });

  it("does not audit redundant lock/unlock no-ops", () => {
    const svc = makeService();
    svc.setPasscode({ next: "open-sesame-1" });
    svc.unlock("open-sesame-1"); // already unlocked: no-op
    svc.lockNow();
    svc.lockNow();
    expect(events.filter((e) => e.action === "lock.lock")).toHaveLength(1);
    expect(events.filter((e) => e.action === "lock.unlock")).toHaveLength(0);
  });
});
