import { describe, expect, it } from "vitest";
import {
  MetricHistoryBuffer,
  MetricsHistory,
  historyPointFromSample,
} from "../../src/main/metrics/history";
import type { MetricHistoryPoint, MetricSample } from "../../src/shared/types";

function point(
  t: number,
  overrides: Partial<MetricHistoryPoint> = {},
): MetricHistoryPoint {
  return {
    t,
    cpu: 10,
    memory: 20,
    disk: 30,
    load1: 0.5,
    netRx: 100,
    netTx: 200,
    diskRead: 300,
    diskWrite: 400,
    ...overrides,
  };
}

function fakeSample(overrides: Partial<MetricSample> = {}): MetricSample {
  const base: MetricSample = {
    hostname: "h",
    os: "Linux",
    kernel: "6.1",
    arch: "x86_64",
    uptimeSeconds: 100,
    cpu: {
      usagePercent: 42,
      coreCount: 2,
      model: "cpu",
      breakdown: {
        user: 1,
        system: 1,
        iowait: 0,
        nice: 0,
        irq: 0,
        softirq: 0,
        steal: 0,
        idle: 98,
      },
      cores: [42, 42],
    },
    load: { one: 1.25, five: 1, fifteen: 0.5 },
    memory: {
      total: 2000,
      used: 500,
      free: 1500,
      available: 1500,
      buffers: 0,
      cached: 0,
      swapTotal: 0,
      swapUsed: 0,
    },
    disks: [
      {
        device: "/dev/sda1",
        mount: "/",
        filesystem: "ext4",
        total: 100,
        used: 40,
        free: 60,
        usagePercent: 40,
        readBytesPerSecond: 1000,
        writeBytesPerSecond: 2000,
        readIops: 0,
        writeIops: 0,
        ioWaitPercent: 0,
      },
      {
        device: "/dev/sdb1",
        mount: "/data",
        filesystem: "xfs",
        total: 100,
        used: 75,
        free: 25,
        usagePercent: 75,
        readBytesPerSecond: 3000,
        writeBytesPerSecond: 4000,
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
          addresses: [],
          up: true,
          rxBytes: 0,
          txBytes: 0,
          rxBytesPerSecond: 5000,
          txBytesPerSecond: 6000,
          rxPackets: 0,
          txPackets: 0,
          rxErrors: 0,
          txErrors: 0,
        },
        {
          name: "lo",
          addresses: [],
          up: true,
          rxBytes: 0,
          txBytes: 0,
          rxBytesPerSecond: 999999,
          txBytesPerSecond: 999999,
          rxPackets: 0,
          txPackets: 0,
          rxErrors: 0,
          txErrors: 0,
        },
      ],
    },
    protocols: {
      tcp: { established: 0, timeWait: 0, retransmits: 0, retransmitPercent: 0 },
      udp: { inDatagrams: 0, outDatagrams: 0 },
      ip: { inReceives: 0, outRequests: 0 },
      icmp: { inMsgs: 0, outMsgs: 0 },
    },
    gpus: [],
    processes: [],
    timestamp: new Date(1_700_000_000_000).toISOString(),
    source: "builtin",
  };
  return { ...base, ...overrides };
}

describe("MetricHistoryBuffer", () => {
  it("evicts oldest points beyond capacity, preserving order", () => {
    const buffer = new MetricHistoryBuffer(3);
    for (let i = 1; i <= 5; i++) buffer.push(point(i * 1000));
    expect(buffer.size).toBe(3);
    expect(buffer.getAll().map((p) => p.t)).toEqual([3000, 4000, 5000]);
  });

  it("shrinks on capacity change, keeping the newest points", () => {
    const buffer = new MetricHistoryBuffer(10);
    for (let i = 1; i <= 5; i++) buffer.push(point(i));
    buffer.setCapacity(2);
    expect(buffer.capacity).toBe(2);
    expect(buffer.getAll().map((p) => p.t)).toEqual([4, 5]);
    buffer.setCapacity(10);
    expect(buffer.size).toBe(2);
  });

  it("clear empties the buffer", () => {
    const buffer = new MetricHistoryBuffer(5);
    buffer.push(point(1));
    buffer.clear();
    expect(buffer.size).toBe(0);
    expect(buffer.getAll()).toEqual([]);
  });

  it("sanitises non-finite / negative values", () => {
    const buffer = new MetricHistoryBuffer(5);
    buffer.push(point(1, { cpu: Number.NaN, netRx: -5, diskWrite: Infinity }));
    const [stored] = buffer.getAll();
    expect(stored?.cpu).toBe(0);
    expect(stored?.netRx).toBe(0);
    expect(stored?.diskWrite).toBe(0);
  });

  it("returns copies that cannot mutate the buffer", () => {
    const buffer = new MetricHistoryBuffer(5);
    buffer.push(point(1));
    const copy = buffer.getAll();
    (copy[0] as MetricHistoryPoint).cpu = 999;
    expect(buffer.getAll()[0]?.cpu).toBe(10);
  });
});

describe("MetricsHistory (per-server)", () => {
  it("keeps servers independent and clears one server only", () => {
    const history = new MetricsHistory(2);
    history.push("a", point(1));
    history.push("b", point(2));
    history.push("a", point(3));
    expect(history.get("a").map((p) => p.t)).toEqual([1, 3]);
    expect(history.get("b").map((p) => p.t)).toEqual([2]);
    history.clear("a");
    expect(history.get("a")).toEqual([]);
    expect(history.get("b")).toHaveLength(1);
    expect(history.get("missing")).toEqual([]);
  });

  it("applies capacity changes to existing buffers and future servers", () => {
    const history = new MetricsHistory(5);
    for (let i = 1; i <= 4; i++) history.push("a", point(i));
    history.setCapacity(2);
    expect(history.get("a").map((p) => p.t)).toEqual([3, 4]);
    history.push("new", point(9));
    history.push("new", point(10));
    history.push("new", point(11));
    expect(history.get("new").map((p) => p.t)).toEqual([10, 11]);
  });
});

describe("historyPointFromSample", () => {
  it("derives compact point: memory %, worst disk, non-loopback net, summed disk IO", () => {
    const p = historyPointFromSample(fakeSample());
    expect(p.t).toBe(1_700_000_000_000);
    expect(p.cpu).toBeCloseTo(42);
    expect(p.memory).toBeCloseTo(25);
    expect(p.disk).toBe(75);
    expect(p.load1).toBeCloseTo(1.25);
    expect(p.netRx).toBe(5000);
    expect(p.netTx).toBe(6000);
    expect(p.diskRead).toBe(4000);
    expect(p.diskWrite).toBe(6000);
  });
});
