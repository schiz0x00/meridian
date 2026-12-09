import { describe, expect, it } from "vitest";
import type {
  AlertMetric,
  AlertOperator,
  AlertRule,
  MetricSample,
  ServerRuntimeSnapshot,
  ServerStatus,
} from "../../src/shared/types";
import {
  compareMetricValue,
  createAlertTrackingState,
  evaluateAlertRule,
  formatAlertMessage,
  getMetricValue,
} from "../../src/main/alerts/evaluate";
import type { AlertTrackingState } from "../../src/main/alerts/evaluate";

function sample(
  overrides: {
    cpu?: number;
    memoryUsedPct?: number;
    diskPct?: number;
    loadOne?: number;
    cores?: number;
  } = {},
): MetricSample {
  const total = 1000;
  return {
    hostname: "web-1",
    os: "Linux",
    kernel: "6.0",
    arch: "x86_64",
    uptimeSeconds: 100,
    cpu: {
      usagePercent: overrides.cpu ?? 10,
      coreCount: overrides.cores ?? 4,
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
    load: { one: overrides.loadOne ?? 0.4, five: 0, fifteen: 0 },
    memory: {
      total,
      used: Math.round(((overrides.memoryUsedPct ?? 10) / 100) * total),
      free: 0,
      available: 0,
      buffers: 0,
      cached: 0,
      swapTotal: 0,
      swapUsed: 0,
    },
    disks: [
      {
        device: "/dev/sda",
        mount: "/",
        filesystem: "ext4",
        total: 100,
        used: overrides.diskPct ?? 10,
        free: 0,
        usagePercent: overrides.diskPct ?? 10,
        readBytesPerSecond: 0,
        writeBytesPerSecond: 0,
        readIops: 0,
        writeIops: 0,
        ioWaitPercent: 0,
      },
    ],
    network: { defaultInterface: null, interfaces: [] },
    protocols: {
      tcp: { established: 0, timeWait: 0, retransmits: 0, retransmitPercent: 0 },
      udp: { inDatagrams: 0, outDatagrams: 0 },
      ip: { inReceives: 0, outRequests: 0 },
      icmp: { inMsgs: 0, outMsgs: 0 },
    },
    gpus: [],
    processes: [],
    timestamp: new Date(0).toISOString(),
    source: "builtin",
  };
}

function snapshot(
  status: ServerStatus,
  s: MetricSample | null,
  serverId = "srv1",
): ServerRuntimeSnapshot {
  return {
    serverId,
    status,
    health: { state: "nominal", score: 100, reasons: [] },
    latencyMs: 1,
    lastSample: s,
    updatedAt: new Date(0).toISOString(),
  };
}

function rule(overrides: Partial<AlertRule> = {}): AlertRule {
  return {
    id: "r1",
    name: "CPU high",
    metric: "cpu",
    operator: "gte",
    threshold: 90,
    durationSeconds: 0,
    scope: "all",
    severity: "warning",
    cooldownSeconds: 0,
    enabled: true,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

let idCounter = 0;
function evalAt(
  r: AlertRule,
  snap: ServerRuntimeSnapshot,
  tracking: AlertTrackingState,
  nowMs: number,
  groupIds: string[] = [],
): ReturnType<typeof evaluateAlertRule> {
  return evaluateAlertRule(r, snap, tracking, {
    nowMs,
    serverGroupIds: groupIds,
    createId: () => `alert-${++idCounter}`,
  });
}

describe("compareMetricValue covers every operator", () => {
  const cases: Array<[AlertOperator, number, number, boolean]> = [
    ["gt", 91, 90, true],
    ["gt", 90, 90, false],
    ["gte", 90, 90, true],
    ["gte", 89, 90, false],
    ["lt", 89, 90, true],
    ["lt", 90, 90, false],
    ["lte", 90, 90, true],
    ["lte", 91, 90, false],
    ["eq", 90, 90, true],
    ["eq", 91, 90, false],
    ["neq", 91, 90, true],
    ["neq", 90, 90, false],
  ];
  for (const [op, v, t, expected] of cases) {
    it(`${v} ${op} ${t} = ${expected}`, () => {
      expect(compareMetricValue(v, op, t)).toBe(expected);
    });
  }
});

describe("getMetricValue covers every metric", () => {
  it("cpu/memory/disk/load from a sample", () => {
    const snap = snapshot(
      "online",
      sample({ cpu: 93, memoryUsedPct: 80, diskPct: 77, loadOne: 8, cores: 4 }),
    );
    expect(getMetricValue("cpu", snap)).toBe(93);
    expect(getMetricValue("memory", snap)).toBe(80);
    expect(getMetricValue("disk", snap)).toBe(77);
    expect(getMetricValue("load", snap)).toBe(2);
  });

  it("disk is the highest disk usage", () => {
    const s = sample({ diskPct: 50 });
    s.disks.push({ ...s.disks[0]!, usagePercent: 88, mount: "/data" });
    expect(getMetricValue("disk", snapshot("online", s))).toBe(88);
  });

  it("offline is 1 only for offline/error", () => {
    const s = sample();
    expect(getMetricValue("offline", snapshot("offline", null))).toBe(1);
    expect(getMetricValue("offline", snapshot("error", s))).toBe(1);
    expect(getMetricValue("offline", snapshot("online", s))).toBe(0);
    expect(getMetricValue("offline", snapshot("connecting", null))).toBe(0);
    expect(getMetricValue("offline", snapshot("unknown", null))).toBe(0);
  });

  it("container and missing sample give null", () => {
    expect(getMetricValue("container", snapshot("online", sample()))).toBeNull();
    expect(getMetricValue("cpu", snapshot("offline", null))).toBeNull();
  });
});

describe("evaluateAlertRule", () => {
  it("fires immediately with duration 0 and resolves when condition breaks", () => {
    const r = rule();
    let tracking = createAlertTrackingState();
    let res = evalAt(r, snapshot("online", sample({ cpu: 93 })), tracking, 1000);
    expect(res.transition).toBe("fire");
    expect(res.value).toBe(93);
    tracking = res.tracking;
    expect(tracking.activeAlertId).not.toBeNull();

    // Still holding + active: no duplicate fire.
    res = evalAt(r, snapshot("online", sample({ cpu: 95 })), tracking, 2000);
    expect(res.transition).toBe("none");
    tracking = res.tracking;

    // Breaks: resolves and anchors cooldown at now.
    res = evalAt(r, snapshot("online", sample({ cpu: 10 })), tracking, 3000);
    expect(res.transition).toBe("resolve");
    expect(res.tracking.activeAlertId).toBeNull();
    expect(res.tracking.lastResolvedAt).toBe(3000);
    expect(res.tracking.conditionSince).toBeNull();
  });

  it("fires only after holding continuously for durationSeconds; breaks reset the clock", () => {
    const r = rule({ durationSeconds: 60 });
    let tracking = createAlertTrackingState();
    const hot = () => snapshot("online", sample({ cpu: 99 }));
    const cold = () => snapshot("online", sample({ cpu: 10 }));

    let res = evalAt(r, hot(), tracking, 0);
    expect(res.transition).toBe("none");
    tracking = res.tracking;
    expect(tracking.conditionSince).toBe(0);

    res = evalAt(r, hot(), tracking, 59_000);
    expect(res.transition).toBe("none");
    tracking = res.tracking;

    // Break before 60s: pending clock resets.
    res = evalAt(r, cold(), tracking, 60_000);
    expect(res.transition).toBe("none");
    tracking = res.tracking;
    expect(tracking.conditionSince).toBeNull();

    res = evalAt(r, hot(), tracking, 61_000);
    expect(res.transition).toBe("none");
    tracking = res.tracking;
    res = evalAt(r, hot(), tracking, 120_000);
    expect(res.transition).toBe("none"); // only 59s held since restart
    tracking = res.tracking;
    res = evalAt(r, hot(), tracking, 121_000);
    expect(res.transition).toBe("fire");
  });

  it("cooldown blocks refiring after a resolve until it expires", () => {
    const r = rule({ cooldownSeconds: 120 });
    let tracking = createAlertTrackingState();
    const hot = () => snapshot("online", sample({ cpu: 99 }));
    const cold = () => snapshot("online", sample({ cpu: 1 }));

    let res = evalAt(r, hot(), tracking, 0);
    expect(res.transition).toBe("fire");
    tracking = res.tracking;
    res = evalAt(r, cold(), tracking, 10_000);
    expect(res.transition).toBe("resolve");
    tracking = res.tracking;

    // Hot again during cooldown: pending, no fire.
    res = evalAt(r, hot(), tracking, 20_000);
    expect(res.transition).toBe("none");
    tracking = res.tracking;
    res = evalAt(r, hot(), tracking, 129_000); // 119s after resolve
    expect(res.transition).toBe("none");
    tracking = res.tracking;
    res = evalAt(r, hot(), tracking, 131_000); // cooldown expired, still hot
    expect(res.transition).toBe("fire");
  });

  it("scopes: all, server, group", () => {
    const hot = snapshot("online", sample({ cpu: 99 }), "srv1");
    const fresh = () => createAlertTrackingState();

    expect(evalAt(rule({ scope: "all" }), hot, fresh(), 0).transition).toBe("fire");
    expect(
      evalAt(rule({ scope: "server", scopeId: "srv1" }), hot, fresh(), 0).transition,
    ).toBe("fire");
    expect(
      evalAt(rule({ scope: "server", scopeId: "other" }), hot, fresh(), 0).transition,
    ).toBe("none");
    expect(
      evalAt(rule({ scope: "group", scopeId: "g1" }), hot, fresh(), 0, ["g1"])
        .transition,
    ).toBe("fire");
    expect(
      evalAt(rule({ scope: "group", scopeId: "g1" }), hot, fresh(), 0, ["g2"])
        .transition,
    ).toBe("none");
    expect(
      evalAt(rule({ scope: "group", scopeId: "g1" }), hot, fresh(), 0).transition,
    ).toBe("none");
    expect(evalAt(rule({ scope: "server" }), hot, fresh(), 0).transition).toBe("none");
  });

  it("disabled rule never fires and resolves an active alert", () => {
    const hot = snapshot("online", sample({ cpu: 99 }));
    const disabled = rule({ enabled: false });
    expect(evalAt(disabled, hot, createAlertTrackingState(), 0).transition).toBe(
      "none",
    );

    const active: AlertTrackingState = {
      conditionSince: 0,
      activeAlertId: "a1",
      lastResolvedAt: null,
    };
    const res = evalAt(disabled, hot, active, 5000);
    expect(res.transition).toBe("resolve");
    expect(res.tracking.activeAlertId).toBeNull();
  });

  it("container rules without an overview are unknown: no fire, no state change (T10d M6b)", () => {
    const r = rule({ metric: "container" as AlertMetric });
    const tracking: AlertTrackingState = {
      conditionSince: 123,
      activeAlertId: null,
      lastResolvedAt: 456,
    };
    const res = evalAt(r, snapshot("online", sample({ cpu: 99 })), tracking, 1000);
    expect(res.transition).toBe("none");
    expect(res.value).toBeNull();
    expect(res.tracking).toEqual(tracking);
  });

  it("offline rule fires on offline/error and resolves when back online", () => {
    const r = rule({
      metric: "offline",
      operator: "gte",
      threshold: 1,
      durationSeconds: 30,
    });
    let tracking = createAlertTrackingState();

    let res = evalAt(r, snapshot("offline", null), tracking, 0);
    expect(res.transition).toBe("none");
    tracking = res.tracking;
    res = evalAt(r, snapshot("error", sample()), tracking, 30_000);
    expect(res.transition).toBe("fire");
    expect(res.value).toBe(1);
    tracking = res.tracking;
    res = evalAt(r, snapshot("online", sample()), tracking, 40_000);
    expect(res.transition).toBe("resolve");
  });

  it("every metric/operator combo can fire through evaluate", () => {
    const cases: Array<{
      metric: AlertMetric;
      cpu?: number;
      memoryUsedPct?: number;
      diskPct?: number;
      loadOne?: number;
      cores?: number;
      status?: ServerStatus;
      hasSample?: boolean;
      operator: AlertOperator;
      threshold: number;
    }> = [
      { metric: "memory", memoryUsedPct: 95, operator: "gt", threshold: 90 },
      { metric: "disk", diskPct: 95, operator: "gte", threshold: 90 },
      { metric: "load", loadOne: 8, cores: 4, operator: "gte", threshold: 2 },
      { metric: "cpu", cpu: 5, operator: "lt", threshold: 10 },
      { metric: "cpu", cpu: 5, operator: "lte", threshold: 5 },
      { metric: "cpu", cpu: 5, operator: "eq", threshold: 5 },
      { metric: "cpu", cpu: 6, operator: "neq", threshold: 5 },
      {
        metric: "offline",
        operator: "eq",
        threshold: 1,
        status: "offline",
        hasSample: false,
      },
    ];
    for (const c of cases) {
      const r = rule({
        metric: c.metric,
        operator: c.operator,
        threshold: c.threshold,
      });
      const snap = snapshot(
        c.status ?? "online",
        c.hasSample === false ? null : sample(c),
      );
      const res = evalAt(r, snap, createAlertTrackingState(), 0);
      expect(res.transition, `${c.metric} ${c.operator} ${c.threshold}`).toBe("fire");
    }
  });

  it("missing sample does not fire cpu/memory/disk/load rules", () => {
    for (const metric of ["cpu", "memory", "disk", "load"] as AlertMetric[]) {
      const res = evalAt(
        rule({ metric, threshold: 0 }),
        snapshot("connecting", null),
        createAlertTrackingState(),
        0,
      );
      expect(res.transition).toBe("none");
      expect(res.value).toBeNull();
    }
  });
});

describe("formatAlertMessage", () => {
  it("formats like the brief example", () => {
    expect(formatAlertMessage(rule({ durationSeconds: 60 }), 93, "web-1")).toBe(
      "CPU 93% ≥ 90% for 60s on web-1",
    );
    expect(
      formatAlertMessage(
        rule({ metric: "load", operator: "gt", threshold: 1.5, durationSeconds: 30 }),
        2,
        "db-1",
      ),
    ).toBe("Load 2 > 1.50 for 30s on db-1");
    expect(
      formatAlertMessage(
        rule({ metric: "offline", operator: "gte", threshold: 1 }),
        1,
        "web-1",
      ),
    ).toContain("on web-1");
  });

  it("omits the duration part when durationSeconds is 0", () => {
    expect(formatAlertMessage(rule({ durationSeconds: 0 }), 93, "web-1")).toBe(
      "CPU 93% ≥ 90% on web-1",
    );
    expect(
      formatAlertMessage(
        rule({ metric: "offline", operator: "gte", threshold: 1, durationSeconds: 0 }),
        1,
        "web-1",
      ),
    ).toBe("Server offline on web-1");
    expect(formatAlertMessage(rule({ durationSeconds: 0 }), 93, "web-1")).not.toContain(
      "for 0s",
    );
    // Non-zero durations are still shown.
    expect(formatAlertMessage(rule({ durationSeconds: 1 }), 93, "web-1")).toBe(
      "CPU 93% ≥ 90% for 1s on web-1",
    );
  });
});
