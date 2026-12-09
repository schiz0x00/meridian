import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LockStatus } from "../../src/shared/types";

const lockStatusMock = vi.fn();
const lockUnlockMock = vi.fn();
const lockActivityMock = vi.fn();
const lockNowMock = vi.fn();
const handlerBox = vi.hoisted(() => ({
  current: null as (() => void) | null,
}));

vi.mock("../../src/renderer/src/api/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/renderer/src/api/client")>();
  return {
    ...actual,
    registerLockedHandler: (handler: (() => void) | null) => {
      handlerBox.current = handler;
    },
    api: {
      ...actual.api,
      lockStatus: (...a: unknown[]) => lockStatusMock(...a),
      lockUnlock: (...a: unknown[]) => lockUnlockMock(...a),
      lockActivity: (...a: unknown[]) => lockActivityMock(...a),
      lockNow: (...a: unknown[]) => lockNowMock(...a),
    },
  };
});

import { useLockStore } from "../../src/renderer/src/state/lock";
import { useAlertsStore } from "../../src/renderer/src/state/alerts";
import { useAppStore } from "../../src/renderer/src/state/app";
import { useMetricsStore } from "../../src/renderer/src/state/metrics";
import { useUiStore } from "../../src/renderer/src/state/ui";
import { shouldReportActivity } from "../../src/renderer/src/lib/security";

function status(overrides: Partial<LockStatus> = {}): LockStatus {
  return {
    enabled: true,
    locked: false,
    retryAfterMs: 0,
    autoLockMinutes: 5,
    lockOnMinimize: false,
    ...overrides,
  };
}

function reset(): void {
  useLockStore.setState({
    status: null,
    loaded: false,
    retryUntil: 0,
    lastActivityReportedAt: 0,
  });
  useAppStore.setState({ snapshot: null, status: "loading", error: null });
  useAlertsStore.setState({ rules: [], alerts: [], activeCount: 3, loaded: true });
  useMetricsStore.setState({ runtimeById: { s1: {} as never } });
  useUiStore.setState({
    toasts: [{ id: "t1", kind: "info", title: "hi" }],
    paletteOpen: true,
  });
  for (const mock of [lockStatusMock, lockUnlockMock, lockActivityMock, lockNowMock]) {
    mock.mockReset();
  }
  lockActivityMock.mockResolvedValue(undefined);
}

beforeEach(reset);

describe("lock store initial load", () => {
  it("starts unloaded with no status", () => {
    const state = useLockStore.getState();
    expect(state.loaded).toBe(false);
    expect(state.status).toBeNull();
  });

  it("loadInitial applies the backend status", async () => {
    lockStatusMock.mockResolvedValue(status({ locked: true }));
    const result = await useLockStore.getState().loadInitial();
    expect(result?.locked).toBe(true);
    expect(useLockStore.getState().loaded).toBe(true);
    expect(useLockStore.getState().status?.locked).toBe(true);
  });

  it("loadInitial marks loaded even when the status call fails", async () => {
    lockStatusMock.mockRejectedValue(new Error("INTERNAL: boom"));
    const result = await useLockStore.getState().loadInitial();
    expect(result).toBeNull();
    expect(useLockStore.getState().loaded).toBe(true);
  });
});

describe("lock transitions clear server data", () => {
  it("applyStatus(locked) clears app/metrics/alerts/ui stores", () => {
    const snapshot = {
      servers: [{ id: "s1", name: "web-1" }],
      groups: [{ id: "g1" }],
      keys: [{ id: "k1" }],
      alertRules: [{ id: "r1" }],
      tunnels: [{ id: "t1" }],
      snippets: [{ id: "sn1" }],
      knownHosts: [{ host: "h" }],
      assistant: { providers: [{ id: "p1" }], conversationCount: 2 },
    };
    useAppStore.setState({ snapshot: snapshot as never, status: "ready" });
    useLockStore.getState().applyStatus(status({ locked: false }));

    useLockStore.getState().applyStatus(status({ locked: true }));

    const appState = useAppStore.getState().snapshot as unknown as Record<
      string,
      unknown
    >;
    expect(appState.servers).toEqual([]);
    expect(appState.groups).toEqual([]);
    expect(appState.keys).toEqual([]);
    expect(appState.alertRules).toEqual([]);
    expect(appState.assistant).toEqual({ providers: [], conversationCount: 0 });
    expect(useMetricsStore.getState().runtimeById).toEqual({});
    expect(useAlertsStore.getState().alerts).toEqual([]);
    expect(useAlertsStore.getState().activeCount).toBe(0);
    expect(useAlertsStore.getState().loaded).toBe(false);
    expect(useUiStore.getState().toasts).toEqual([]);
    expect(useUiStore.getState().paletteOpen).toBe(false);
  });

  it("applyStatus(unlocked) does not resurrect cleared data", () => {
    useLockStore.getState().applyStatus(status({ locked: true }));
    useLockStore.getState().applyStatus(status({ locked: false }));
    expect(useLockStore.getState().status?.locked).toBe(false);
    expect(useAlertsStore.getState().activeCount).toBe(0);
  });

  it("enterLocked flips to locked from unlocked", () => {
    useLockStore.getState().applyStatus(status({ locked: false }));
    useLockStore.getState().enterLocked();
    expect(useLockStore.getState().status?.locked).toBe(true);
  });

  it("the registered central LOCKED handler flips the store to locked", () => {
    expect(handlerBox.current).not.toBeNull();
    useLockStore.getState().applyStatus(status({ locked: false }));
    handlerBox.current?.();
    expect(useLockStore.getState().status?.locked).toBe(true);
  });
});

describe("unlock", () => {
  it("successful unlock marks the app unlocked and clears the lockout", async () => {
    useLockStore.getState().applyStatus(status({ locked: true, retryAfterMs: 5000 }));
    lockUnlockMock.mockResolvedValue({ ok: true });
    const result = await useLockStore.getState().unlock("correct horse");
    expect(result.ok).toBe(true);
    const state = useLockStore.getState();
    expect(state.status?.locked).toBe(false);
    expect(state.retryUntil).toBe(0);
  });

  it("failed unlock with a lockout records the retry deadline", async () => {
    useLockStore.getState().applyStatus(status({ locked: true }));
    lockUnlockMock.mockResolvedValue({ ok: false, retryAfterMs: 28_000 });
    const before = Date.now();
    const result = await useLockStore.getState().unlock("wrong");
    expect(result.ok).toBe(false);
    const state = useLockStore.getState();
    expect(state.status?.locked).toBe(true);
    expect(state.retryUntil).toBeGreaterThanOrEqual(before + 28_000);
    expect(state.retryUntil).toBeLessThanOrEqual(Date.now() + 29_000);
  });

  it("failed unlock without a lockout keeps retryUntil at zero", async () => {
    useLockStore.getState().applyStatus(status({ locked: true }));
    lockUnlockMock.mockResolvedValue({ ok: false });
    await useLockStore.getState().unlock("wrong");
    expect(useLockStore.getState().retryUntil).toBe(0);
    expect(useLockStore.getState().status?.locked).toBe(true);
  });
});

describe("activity reporting throttle", () => {
  it("shouldReportActivity enforces the 15 s window", () => {
    expect(shouldReportActivity(0, 1000)).toBe(true);
    expect(shouldReportActivity(1000, 1000 + 14_999)).toBe(false);
    expect(shouldReportActivity(1000, 1000 + 15_000)).toBe(true);
  });

  it("reportActivity calls the API at most once per window", () => {
    useLockStore.getState().applyStatus(status({ locked: false }));
    useLockStore.getState().reportActivity();
    useLockStore.getState().reportActivity();
    expect(lockActivityMock).toHaveBeenCalledTimes(1);

    useLockStore.setState({ lastActivityReportedAt: Date.now() - 20_000 });
    useLockStore.getState().reportActivity();
    expect(lockActivityMock).toHaveBeenCalledTimes(2);
  });

  it("reportActivity is a no-op while locked or disabled", () => {
    useLockStore.getState().applyStatus(status({ locked: true }));
    useLockStore.getState().reportActivity();
    useLockStore.setState({ status: status({ enabled: false, locked: false }) });
    useLockStore.getState().reportActivity();
    expect(lockActivityMock).not.toHaveBeenCalled();
  });
});
