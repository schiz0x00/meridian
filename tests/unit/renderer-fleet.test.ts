import { describe, expect, it } from "vitest";
import type {
  Group,
  MetricHistoryPoint,
  MetricSample,
  ServerRuntimeSnapshot,
  ServerSnapshot,
} from "../../src/shared/types";
import {
  appendHistoryPoint,
  filterServers,
  fleetPulseSeries,
  mergeHistory,
  formatCount,
  formatIops,
  formatTemperature,
  memoryPercent,
  networkRates,
  sliceHistoryByRange,
  sortServers,
  summarizeFleet,
  worstDiskPercent,
} from "../../src/renderer/src/lib/fleet";

function sample(over: Partial<MetricSample> = {}): MetricSample {
  return {
    hostname: "web-1",
    os: "Ubuntu 24.04",
    kernel: "6.8.0",
    arch: "x86_64",
    uptimeSeconds: 3600,
    cpu: {
      usagePercent: 40,
      coreCount: 4,
      model: "Test CPU",
      breakdown: {
        user: 10,
        system: 5,
        iowait: 0,
        nice: 0,
        irq: 0,
        softirq: 0,
        steal: 0,
        idle: 85,
      },
      cores: [10, 20, 30, 40],
    },
    load: { one: 1, five: 0.8, fifteen: 0.5 },
    memory: {
      total: 1000,
      used: 500,
      free: 300,
      available: 400,
      buffers: 50,
      cached: 100,
      swapTotal: 200,
      swapUsed: 20,
    },
    disks: [
      {
        device: "/dev/sda1",
        mount: "/",
        filesystem: "ext4",
        total: 10000,
        used: 7000,
        free: 3000,
        usagePercent: 70,
        readBytesPerSecond: 100,
        writeBytesPerSecond: 200,
        readIops: 3,
        writeIops: 4,
        ioWaitPercent: 1,
      },
      {
        device: "/dev/sdb1",
        mount: "/data",
        filesystem: "xfs",
        total: 5000,
        used: 1000,
        free: 4000,
        usagePercent: 20,
        readBytesPerSecond: 0,
        writeBytesPerSecond: 0,
        readIops: 0,
        writeIops: 0,
        ioWaitPercent: 0,
      },
    ],
    network: {
      defaultInterface: "eth0",
      interfaces: [
        {
          name: "eth0",
          addresses: ["10.0.0.2"],
          up: true,
          rxBytes: 1000,
          txBytes: 2000,
          rxBytesPerSecond: 100,
          txBytesPerSecond: 50,
          rxPackets: 1,
          txPackets: 2,
          rxErrors: 0,
          txErrors: 0,
        },
        {
          name: "lo",
          addresses: ["127.0.0.1"],
          up: true,
          rxBytes: 9999,
          txBytes: 9999,
          rxBytesPerSecond: 9999,
          txBytesPerSecond: 9999,
          rxPackets: 9,
          txPackets: 9,
          rxErrors: 0,
          txErrors: 0,
        },
      ],
    },
    protocols: {
      tcp: { established: 5, timeWait: 1, retransmits: 2, retransmitPercent: 1.5 },
      udp: { inDatagrams: 3, outDatagrams: 4 },
      ip: { inReceives: 10, outRequests: 9 },
      icmp: { inMsgs: 1, outMsgs: 2 },
    },
    gpus: [],
    processes: [],
    timestamp: "2026-01-01T00:00:00.000Z",
    source: "builtin",
    ...over,
  };
}

function runtime(
  serverId: string,
  over: Partial<ServerRuntimeSnapshot> = {},
): ServerRuntimeSnapshot {
  return {
    serverId,
    status: "online",
    health: { state: "nominal", score: 100, reasons: ["All clear"] },
    latencyMs: 12,
    lastSample: sample(),
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function server(id: string, over: Partial<ServerSnapshot> = {}): ServerSnapshot {
  return {
    id,
    name: `server-${id}`,
    host: "127.0.0.1",
    port: 22,
    username: "root",
    authType: "key",
    groupIds: [],
    tags: [],
    notes: "",
    terminalType: "ssh",
    sftpDefaultDir: "/root",
    metricsEnabled: true,
    containersEnabled: false,
    containerRuntime: "docker",
    agentForwarding: false,
    keepaliveSeconds: 30,
    hiddenDisks: [],
    hasPassword: false,
    hasKey: true,
    hasKeyPassphrase: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function point(t: number, cpu: number): MetricHistoryPoint {
  return {
    t,
    cpu,
    memory: 50,
    disk: 70,
    load1: 1,
    netRx: 0,
    netTx: 0,
    diskRead: 0,
    diskWrite: 0,
  };
}

describe("sample derivations", () => {
  it("memory/disk percent and non-loopback network rates", () => {
    const s = sample();
    expect(memoryPercent(s)).toBe(50);
    expect(worstDiskPercent(s)).toBe(70);
    expect(networkRates(s)).toEqual({ rx: 100, tx: 50 });
  });
});

describe("summarizeFleet", () => {
  it("counts health, averages online only, totals rates", () => {
    const a = runtime("a");
    const b = runtime("b", {
      health: { state: "error", score: 0, reasons: ["x"] },
      status: "error",
      lastSample: null,
      lastError: { code: "NETWORK", message: "down" },
    });
    const cSample = sample();
    cSample.cpu.usagePercent = 80;
    cSample.memory.used = 900;
    const c = runtime("c", {
      lastSample: cSample,
      health: { state: "critical", score: 10, reasons: [] },
    });
    const s = summarizeFleet([a, b, c]);
    expect(s.total).toBe(3);
    expect(s.onlineCount).toBe(2);
    expect(s.byHealth.nominal).toBe(1);
    expect(s.byHealth.critical).toBe(1);
    expect(s.byHealth.error).toBe(1);
    expect(s.avgCpu).toBe(60);
    expect(s.avgMemory).toBe(70);
    expect(s.totalRx).toBe(200);
    expect(s.totalTx).toBe(100);
  });

  it("null averages when nothing sampled", () => {
    const s = summarizeFleet([]);
    expect(s.avgCpu).toBeNull();
    expect(s.total).toBe(0);
  });
});

describe("fleetPulseSeries", () => {
  it("averages CPU per bucket across servers", () => {
    const out = fleetPulseSeries(
      {
        a: [point(0, 10), point(10_000, 20)],
        b: [point(5_000, 30), point(40_000, 60)],
      },
      30_000,
    );
    expect(out).toEqual([
      { t: 0, cpu: 20 },
      { t: 30_000, cpu: 60 },
    ]);
  });
});

describe("sortServers", () => {
  it("health: offline/error after healthy, critical within online first", () => {
    const servers = [server("err"), server("off"), server("ok"), server("crit")];
    const byId: Record<string, ServerRuntimeSnapshot> = {
      err: runtime("err", {
        status: "error",
        health: { state: "error", score: 0, reasons: [] },
        lastSample: null,
      }),
      off: runtime("off", {
        status: "offline",
        health: { state: "offline", score: 0, reasons: [] },
        lastSample: null,
      }),
      ok: runtime("ok"),
      crit: runtime("crit", { health: { state: "critical", score: 5, reasons: [] } }),
    };
    const sorted = sortServers(servers, byId, "health").map((s) => s.id);
    expect(sorted.indexOf("crit")).toBeLessThan(sorted.indexOf("ok"));
    expect(sorted.indexOf("ok")).toBeLessThan(sorted.indexOf("off"));
    expect(sorted.indexOf("off")).toBeLessThan(sorted.indexOf("err"));
  });

  it("cpu/memory descending with nulls last, name tiebreak", () => {
    const low = sample();
    low.cpu.usagePercent = 10;
    const high = sample();
    high.cpu.usagePercent = 90;
    const servers = [server("b"), server("a"), server("none")];
    const byId = {
      a: runtime("a", { lastSample: high }),
      b: runtime("b", { lastSample: low }),
      none: runtime("none", {
        lastSample: null,
        status: "offline",
        health: { state: "offline", score: 0, reasons: [] },
      }),
    };
    expect(sortServers(servers, byId, "cpu").map((s) => s.id)).toEqual([
      "a",
      "b",
      "none",
    ]);
    expect(sortServers(servers, byId, "name").map((s) => s.id)).toEqual([
      "a",
      "b",
      "none",
    ]);
  });
});

describe("filterServers", () => {
  const groups: Group[] = [
    { id: "g1", name: "Prod", color: "#fff", createdAt: "", updatedAt: "" },
  ];
  const servers = [
    server("a", { name: "Alpha", tags: ["web", "prod"], groupIds: ["g1"] }),
    server("b", { name: "Beta", tags: ["db"] }),
  ];
  const byId = {
    a: runtime("a"),
    b: runtime("b", {
      status: "offline",
      health: { state: "offline", score: 0, reasons: [] },
      lastSample: null,
    }),
  };

  it("query, groups, tags, status", () => {
    expect(
      filterServers(servers, byId, groups, { query: "alp" }).map((s) => s.id),
    ).toEqual(["a"]);
    expect(
      filterServers(servers, byId, groups, { groupIds: ["g1"] }).map((s) => s.id),
    ).toEqual(["a"]);
    expect(
      filterServers(servers, byId, groups, { tags: ["web", "prod"] }).map((s) => s.id),
    ).toEqual(["a"]);
    expect(filterServers(servers, byId, groups, { tags: ["web", "db"] })).toEqual([]);
    expect(
      filterServers(servers, byId, groups, { status: "offline" }).map((s) => s.id),
    ).toEqual(["b"]);
    expect(filterServers(servers, byId, groups, { status: "all" })).toHaveLength(2);
  });
});

describe("history ranges + append/merge", () => {
  const pts = [
    point(0, 1),
    point(5 * 60_000, 2),
    point(16 * 60_000, 3),
    point(61 * 60_000, 4),
  ];

  it("slices by range relative to newest point or explicit now", () => {
    expect(sliceHistoryByRange(pts, "all")).toHaveLength(4);
    expect(sliceHistoryByRange(pts, "1h").map((p) => p.t)).toEqual([
      5 * 60_000,
      16 * 60_000,
      61 * 60_000,
    ]);
    const early = [point(0, 1), point(5 * 60_000, 2), point(16 * 60_000, 3)];
    // now is the newest point (16m): 5m window keeps only points >= 11m.
    expect(sliceHistoryByRange(early, "5m", 16 * 60_000).map((p) => p.t)).toEqual([
      16 * 60_000,
    ]);
    // now in the middle of the series: points at/after the cutoff are kept.
    expect(sliceHistoryByRange(early, "15m", 5 * 60_000).map((p) => p.t)).toEqual([
      0,
      5 * 60_000,
      16 * 60_000,
    ]);
    expect(sliceHistoryByRange(pts, "15m", 61 * 60_000).map((p) => p.t)).toEqual([
      61 * 60_000,
    ]);
  });

  it("append de-dups by t and caps newest", () => {
    let out = appendHistoryPoint([], point(1, 10), 2);
    out = appendHistoryPoint(out, point(1, 99), 2);
    expect(out).toHaveLength(1);
    expect(out[0]!.cpu).toBe(10);
    out = appendHistoryPoint(out, point(2, 20), 2);
    out = appendHistoryPoint(out, point(0, 5), 2);
    expect(out.map((p) => p.t)).toEqual([1, 2]);
  });

  it("merge de-dups (incoming wins) and caps", () => {
    const out = mergeHistory(
      [point(1, 10), point(2, 20)],
      [point(2, 99), point(3, 30)],
      10,
    );
    expect(out.map((p) => [p.t, p.cpu])).toEqual([
      [1, 10],
      [2, 99],
      [3, 30],
    ]);
  });
});

describe("number formatting", () => {
  it("formatIops: integer >= 10, one decimal below, never long floats", () => {
    expect(formatIops(4.938271604938272)).toBe("4.9");
    expect(formatIops(0)).toBe("0");
    expect(formatIops(9.96)).toBe("10");
    expect(formatIops(9.94)).toBe("9.9");
    expect(formatIops(10.4)).toBe("10");
    expect(formatIops(1234.6)).toBe("1235");
    expect(formatIops(Number.NaN)).toBe("—");
  });

  it("formatTemperature trims trailing .0 and guards unknown", () => {
    expect(formatTemperature(47)).toBe("47 °C");
    expect(formatTemperature(47.25)).toBe("47.3 °C");
    expect(formatTemperature(undefined)).toBe("—");
  });

  it("formatCount groups integers", () => {
    expect(formatCount(1234567)).toBe("1,234,567");
    expect(formatCount(42.6)).toBe("43");
  });
});
