import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MeridianEvent } from "../../src/shared/ipc";
import type { AlertRuleInput } from "../../src/shared/schemas";
import type {
  MetricSample,
  PersistedState,
  ServerProfile,
  ServerRuntimeSnapshot,
} from "../../src/shared/types";
import { AlertEngine } from "../../src/main/alerts/engine";
import type { AlertNotification } from "../../src/main/alerts/engine";
import { JsonStore } from "../../src/main/store/store";
import { createDefaultState } from "../../src/main/store/defaults";

const SERVER_ID = "srv1";
const SERVER2_ID = "srv2";

function sample(cpu: number): MetricSample {
  return {
    hostname: "web-1",
    os: "Linux",
    kernel: "6.0",
    arch: "x86_64",
    uptimeSeconds: 100,
    cpu: {
      usagePercent: cpu,
      coreCount: 4,
      model: "test",
      breakdown: {
        user: 0,
        system: 0,
        iowait: 0,
        nice: 0,
        irq: 0,
        softirq: 0,
        steal: 0,
        idle: 0,
      },
      cores: [],
    },
    load: { one: 0.4, five: 0, fifteen: 0 },
    memory: {
      total: 1000,
      used: 100,
      free: 0,
      available: 0,
      buffers: 0,
      cached: 0,
      swapTotal: 0,
      swapUsed: 0,
    },
    disks: [],
    network: { defaultInterface: null, interfaces: [] },
    protocols: {
      tcp: { established: 0, timeWait: 0, retransmits: 0, retransmitPercent: 0 },
      udp: { inDatagrams: 0, outDatagrams: 0 },
      ip: { inReceives: 0, outRequests: 0 },
      icmp: { inMsgs: 0, outMsgs: 0 },
    },
    gpus: [],
    processes: [],
    timestamp: new Date().toISOString(),
    source: "builtin",
  };
}

function snapshot(cpu: number, serverId = SERVER_ID): ServerRuntimeSnapshot {
  return {
    serverId,
    status: "online",
    health: { state: "nominal", score: 100, reasons: [] },
    latencyMs: 1,
    lastSample: sample(cpu),
    updatedAt: new Date().toISOString(),
  };
}

function offlineSnapshot(serverId = SERVER_ID): ServerRuntimeSnapshot {
  return {
    serverId,
    status: "offline",
    health: { state: "offline", score: 0, reasons: ["No recent metrics"] },
    latencyMs: null,
    lastSample: null,
    updatedAt: new Date().toISOString(),
  };
}

function serverProfile(
  id: string,
  name: string,
  groupIds: string[] = [],
): ServerProfile {
  const now = new Date().toISOString();
  return {
    id,
    name,
    host: "127.0.0.1",
    port: 2222,
    username: "tester",
    authType: "key",
    keyId: "k1",
    groupIds,
    tags: [],
    notes: "",
    terminalType: "ssh",
    sftpDefaultDir: "/",
    metricsEnabled: true,
    containersEnabled: false,
    containerRuntime: "docker",
    agentForwarding: false,
    keepaliveSeconds: 30,
    hiddenDisks: [],
    createdAt: now,
    updatedAt: now,
  };
}

interface FakeMetrics {
  listeners: Array<(s: ServerRuntimeSnapshot) => void>;
  onUpdate(listener: (s: ServerRuntimeSnapshot) => void): () => void;
  push(s: ServerRuntimeSnapshot): void;
}

function fakeMetrics(): FakeMetrics {
  const listeners: Array<(s: ServerRuntimeSnapshot) => void> = [];
  return {
    listeners,
    onUpdate(listener) {
      listeners.push(listener);
      return () => {
        const i = listeners.indexOf(listener);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    push(s) {
      for (const l of [...listeners]) l(s);
    },
  };
}

const cleanups: Array<() => void> = [];

function makeEngine(
  options: {
    notifyDesktop?: boolean;
    isMonitoringPaused?: () => boolean;
    /** Give the metrics source its own `isPaused` method (as the real service has). */
    sourcePause?: { paused: boolean };
    setIntervalFn?: (callback: () => void, ms: number) => unknown;
    clearIntervalFn?: (handle: unknown) => void;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "meridian-alerts-"));
  const store = new JsonStore<PersistedState>({
    filePath: join(dir, "config.json"),
    defaults: createDefaultState(),
    debounceMs: 0,
  });
  store.load();
  store.update((draft) => {
    draft.servers.push(serverProfile(SERVER_ID, "web-1", ["g1"]));
    draft.servers.push(serverProfile(SERVER2_ID, "db-1"));
    draft.groups.push({
      id: "g1",
      name: "prod",
      color: "#ffffff",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    draft.settings.notifications.alerts = true;
    draft.settings.notifications.desktop = options.notifyDesktop ?? true;
    // T10d M4: resolution notifications are opt-in via alertResolved.
    draft.settings.notifications.alertResolved = true;
  });
  const events: MeridianEvent[] = [];
  const notifications: AlertNotification[] = [];
  const metrics = fakeMetrics();
  if (options.sourcePause) {
    // A method that reads `this`, like MetricsService.isPaused().
    Object.assign(metrics, {
      pauseState: options.sourcePause,
      isPaused(this: { pauseState: { paused: boolean } }): boolean {
        return this.pauseState.paused;
      },
    });
  }
  const engine = new AlertEngine({
    store,
    emit: (e) => events.push(e),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    metrics,
    notify: (n) => notifications.push(n),
    ...(options.isMonitoringPaused
      ? { isMonitoringPaused: options.isMonitoringPaused }
      : {}),
    ...(options.setIntervalFn ? { setIntervalFn: options.setIntervalFn } : {}),
    ...(options.clearIntervalFn ? { clearIntervalFn: options.clearIntervalFn } : {}),
  });
  cleanups.push(() => {
    engine.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, engine, events, notifications, metrics };
}

function ruleInput(overrides: Partial<AlertRuleInput> = {}): AlertRuleInput {
  return {
    name: "CPU high",
    metric: "cpu",
    operator: "gte",
    threshold: 90,
    durationSeconds: 0,
    scope: "all",
    severity: "warning",
    cooldownSeconds: 0,
    enabled: true,
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
  for (const fn of cleanups.splice(0)) fn();
});

describe("AlertEngine", () => {
  it("fire -> persist -> event -> notify, then resolve", () => {
    const { store, engine, events, notifications, metrics } = makeEngine();
    const rule = engine.createRule(ruleInput({ severity: "critical" }));
    expect(store.data.alertRules).toHaveLength(1);
    expect(events.some((e) => e.type === "alerts:rules")).toBe(true);

    metrics.push(snapshot(93));
    expect(store.data.alerts).toHaveLength(1);
    const fired = store.data.alerts[0]!;
    expect(fired.state).toBe("active");
    expect(fired.ruleId).toBe(rule.id);
    expect(fired.serverId).toBe(SERVER_ID);
    expect(fired.message).toContain("CPU 93%");
    expect(fired.message).toContain("web-1");
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.severity).toBe("critical");
    expect(notifications[0]!.body).toBe(fired.message);

    const changed = events.filter((e) => e.type === "alerts:changed");
    expect(changed.length).toBeGreaterThanOrEqual(1);
    const last = changed[changed.length - 1]!;
    if (last.type === "alerts:changed") expect(last.activeCount).toBe(1);

    // No duplicate while still hot.
    metrics.push(snapshot(99));
    expect(store.data.alerts).toHaveLength(1);

    // Resolve; critical resolution also notifies.
    vi.setSystemTime(new Date("2026-01-01T00:01:00Z"));
    metrics.push(snapshot(10));
    expect(store.data.alerts[0]!.state).toBe("resolved");
    expect(store.data.alerts[0]!.resolvedAt).toBeDefined();
    expect(notifications).toHaveLength(2);
    expect(notifications[1]!.title).toContain("resolved");
    const lastChanged = events.filter((e) => e.type === "alerts:changed").pop()!;
    if (lastChanged.type === "alerts:changed") expect(lastChanged.activeCount).toBe(0);
  });

  it("warning resolution does not notify when resolved notifications are off", () => {
    const { store, engine, notifications, metrics } = makeEngine();
    engine.createRule(ruleInput({ severity: "warning" }));
    metrics.push(snapshot(95));
    expect(notifications).toHaveLength(1); // fire notifies regardless of severity
    store.update((draft) => {
      draft.settings.notifications.alertResolved = false;
    });
    metrics.push(snapshot(1));
    expect(notifications).toHaveLength(1);
  });

  it("acknowledge then resolve still resolves normally", () => {
    const { store, engine, metrics } = makeEngine();
    engine.createRule(ruleInput());
    metrics.push(snapshot(95));
    const alert = engine.list()[0]!;
    const acked = engine.acknowledge(alert.id);
    expect(acked.state).toBe("acknowledged");
    expect(acked.acknowledgedAt).toBeDefined();
    expect(store.data.alerts[0]!.state).toBe("acknowledged");

    metrics.push(snapshot(1));
    const after = engine.list()[0]!;
    expect(after.state).toBe("resolved");
    expect(after.acknowledgedAt).toBeDefined();
    expect(after.resolvedAt).toBeDefined();

    expect(() => engine.acknowledge(after.id)).toThrow(/acknowledged/i);
    expect(() => engine.acknowledge("missing")).toThrow();
  });

  it("duration respected via fake timers", () => {
    const { engine, metrics } = makeEngine();
    engine.createRule(ruleInput({ durationSeconds: 60 }));
    metrics.push(snapshot(95));
    expect(engine.list()).toHaveLength(0);
    vi.setSystemTime(new Date("2026-01-01T00:00:59Z"));
    metrics.push(snapshot(95));
    expect(engine.list()).toHaveLength(0);
    vi.setSystemTime(new Date("2026-01-01T00:01:00Z"));
    metrics.push(snapshot(95));
    expect(engine.list()).toHaveLength(1);
  });

  it("periodic re-evaluation fires a duration alert with no further updates", async () => {
    const { engine, metrics } = makeEngine();
    engine.createRule(
      ruleInput({
        name: "Offline 60s",
        metric: "offline",
        operator: "gte",
        threshold: 1,
        durationSeconds: 60,
      }),
    );
    // One failing update at t=0; no further metrics updates arrive
    // (e.g. the server is on a multi-minute collection backoff).
    metrics.push(offlineSnapshot());
    expect(engine.list()).toHaveLength(0);

    // Not before the duration elapses...
    await vi.advanceTimersByTimeAsync(59_000);
    expect(engine.list()).toHaveLength(0);

    // ...but fires on the periodic tick once it has (by 65s).
    await vi.advanceTimersByTimeAsync(6_000);
    expect(engine.list()).toHaveLength(1);
    expect(engine.list()[0]!.state).toBe("active");
    expect(engine.list()[0]!.message).toContain("for 60s");

    // Ticks must not create duplicates while the alert is active.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(engine.list()).toHaveLength(1);
  });

  it("periodic re-evaluation does nothing while monitoring is paused", async () => {
    let paused = false;
    const { engine, metrics } = makeEngine({
      isMonitoringPaused: () => paused,
    });
    engine.createRule(
      ruleInput({
        name: "Offline 60s",
        metric: "offline",
        operator: "gte",
        threshold: 1,
        durationSeconds: 60,
      }),
    );
    metrics.push(offlineSnapshot());
    expect(engine.list()).toHaveLength(0);

    // Pause before the duration elapses: a paused fleet must not raise
    // offline alerts, however much time passes.
    paused = true;
    await vi.advanceTimersByTimeAsync(180_000);
    expect(engine.list()).toHaveLength(0);

    // On resume, the next tick re-evaluates and fires exactly once.
    paused = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(engine.list()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(engine.list()).toHaveLength(1);
  });

  it("periodic timer is injected, unref'd, and cleared on dispose", () => {
    const unref = vi.fn();
    const handle = { unref };
    let tick: (() => void) | null = null;
    let intervalMs: number | null = null;
    const cleared: unknown[] = [];
    const { engine, metrics } = makeEngine({
      setIntervalFn: (callback, ms) => {
        tick = callback;
        intervalMs = ms;
        return handle;
      },
      clearIntervalFn: (h) => {
        cleared.push(h);
      },
    });
    expect(intervalMs).toBe(5_000);
    expect(unref).toHaveBeenCalledTimes(1);
    expect(tick).not.toBeNull();

    engine.createRule(
      ruleInput({
        metric: "offline",
        operator: "gte",
        threshold: 1,
        durationSeconds: 60,
      }),
    );
    metrics.push(offlineSnapshot());
    expect(engine.list()).toHaveLength(0);

    // A tick at t=65s (no new updates) fires the alert.
    vi.setSystemTime(new Date("2026-01-01T00:01:05Z"));
    tick!();
    expect(engine.list()).toHaveLength(1);

    engine.dispose();
    expect(cleared).toEqual([handle]);
    // Second dispose is a no-op for the timer.
    engine.dispose();
    expect(cleared).toEqual([handle]);
  });

  it("asks the metrics source whether monitoring is paused without detaching the method", () => {
    // Regression: the engine used to keep `metrics.isPaused` unbound, so the
    // real service threw on every tick and timed re-evaluation never ran.
    const sourcePause = { paused: false };
    let tick: (() => void) | null = null;
    const { engine, metrics } = makeEngine({
      sourcePause,
      setIntervalFn: (callback) => {
        tick = callback;
        return { unref() {} };
      },
    });
    engine.createRule(
      ruleInput({
        metric: "offline",
        operator: "gte",
        threshold: 1,
        durationSeconds: 60,
      }),
    );
    metrics.push(offlineSnapshot());
    vi.setSystemTime(new Date("2026-01-01T00:01:05Z"));

    sourcePause.paused = true;
    expect(() => tick!()).not.toThrow();
    expect(engine.list()).toHaveLength(0);

    sourcePause.paused = false;
    expect(() => tick!()).not.toThrow();
    expect(engine.list()).toHaveLength(1);
  });

  it("caps persisted alerts at 500, newest first", () => {
    const { store, engine } = makeEngine();
    engine.createRule(ruleInput());
    const now = new Date().toISOString();
    store.update((draft) => {
      for (let i = 0; i < 520; i++) {
        draft.alerts.push({
          id: `seed-${i}`,
          ruleId: "rX",
          serverId: SERVER_ID,
          severity: "info",
          state: "resolved",
          message: `seed ${i}`,
          value: i,
          startedAt: now,
          resolvedAt: now,
        });
      }
    });
    // Fire a fresh alert: prepending must trim to 500.
    engine.handleSnapshot(snapshot(99));
    const alerts = engine.list();
    expect(alerts).toHaveLength(500);
    expect(alerts[0]!.message).toContain("CPU");
  });

  it("deleting a rule resolves its active alerts and removes tracking", () => {
    const { engine, metrics } = makeEngine();
    const rule = engine.createRule(ruleInput());
    metrics.push(snapshot(95));
    expect(engine.list()[0]!.state).toBe("active");
    engine.deleteRule(rule.id);
    expect(engine.listRules()).toHaveLength(0);
    expect(engine.list()[0]!.state).toBe("resolved");
    expect(engine.getTrackingState(rule.id, SERVER_ID)).toBeUndefined();
    expect(() => engine.deleteRule(rule.id)).toThrow();
  });

  it("disabling a rule resolves its active alerts", () => {
    const { engine, metrics } = makeEngine();
    const rule = engine.createRule(ruleInput());
    metrics.push(snapshot(95));
    expect(engine.list()[0]!.state).toBe("active");
    engine.updateRule(rule.id, ruleInput({ enabled: false }));
    expect(engine.list()[0]!.state).toBe("resolved");
    // Disabled rule never fires again.
    metrics.push(snapshot(99));
    expect(engine.list()).toHaveLength(1);
  });

  it("server delete resolves alerts and removes tracking", () => {
    const { store, engine, metrics } = makeEngine();
    const rule = engine.createRule(ruleInput());
    metrics.push(snapshot(95));
    expect(engine.list()[0]!.state).toBe("active");
    store.update((draft) => {
      draft.servers = draft.servers.filter((s) => s.id !== SERVER_ID);
    });
    engine.handleServerDeleted(SERVER_ID);
    expect(engine.list()[0]!.state).toBe("resolved");
    expect(engine.getTrackingState(rule.id, SERVER_ID)).toBeUndefined();
  });

  it("notifications suppressed when desktop (or alerts) setting is off", () => {
    const { store, engine, notifications, metrics } = makeEngine({
      notifyDesktop: false,
    });
    engine.createRule(ruleInput({ severity: "critical" }));
    metrics.push(snapshot(95));
    expect(engine.list()).toHaveLength(1);
    expect(notifications).toHaveLength(0);

    // Turning alerts off at runtime also suppresses.
    store.update((draft) => {
      draft.settings.notifications.desktop = true;
      draft.settings.notifications.alerts = false;
    });
    metrics.push(snapshot(1));
    metrics.push(snapshot(95));
    expect(notifications).toHaveLength(0);
  });

  it("clearResolved removes only resolved alerts", () => {
    const { engine, metrics } = makeEngine();
    engine.createRule(ruleInput());
    metrics.push(snapshot(95));
    const first = engine.list()[0]!;
    metrics.push(snapshot(1)); // resolves first
    metrics.push(snapshot(95)); // fires second (active)
    expect(engine.list()).toHaveLength(2);
    const result = engine.clearResolved();
    expect(result.removed).toBe(1);
    expect(engine.list()).toHaveLength(1);
    expect(engine.list()[0]!.id).not.toBe(first.id);
    expect(engine.clearResolved().removed).toBe(0);
  });

  it("validates scopeId presence and existence", () => {
    const { engine } = makeEngine();
    expect(() => engine.createRule(ruleInput({ scope: "server" }))).toThrow(/scopeId/);
    expect(() =>
      engine.createRule(ruleInput({ scope: "server", scopeId: "missing" })),
    ).toThrow(/not found/);
    expect(() =>
      engine.createRule(ruleInput({ scope: "group", scopeId: "missing" })),
    ).toThrow(/not found/);
    const byServer = engine.createRule(
      ruleInput({ scope: "server", scopeId: SERVER_ID }),
    );
    expect(byServer.scopeId).toBe(SERVER_ID);
    const byGroup = engine.createRule(ruleInput({ scope: "group", scopeId: "g1" }));
    expect(byGroup.scopeId).toBe("g1");
  });

  it("group-scoped rule fires only for group members", () => {
    const { engine, metrics } = makeEngine();
    engine.createRule(ruleInput({ scope: "group", scopeId: "g1" }));
    metrics.push(snapshot(99, SERVER2_ID)); // db-1 not in g1
    expect(engine.list()).toHaveLength(0);
    metrics.push(snapshot(99, SERVER_ID)); // web-1 in g1
    expect(engine.list()).toHaveLength(1);
    expect(engine.list()[0]!.serverId).toBe(SERVER_ID);
  });

  it("updateRule preserves createdAt and rejects missing rules", () => {
    const { engine } = makeEngine();
    const rule = engine.createRule(ruleInput());
    vi.setSystemTime(new Date("2026-01-01T01:00:00Z"));
    const updated = engine.updateRule(rule.id, ruleInput({ threshold: 50 }));
    expect(updated.createdAt).toBe(rule.createdAt);
    expect(updated.updatedAt).not.toBe(rule.updatedAt);
    expect(updated.threshold).toBe(50);
    expect(() => engine.updateRule("missing", ruleInput())).toThrow();
  });
});
