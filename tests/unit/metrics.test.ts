import { describe, expect, it } from "vitest";
import { assessHealth, DEFAULT_HEALTH_THRESHOLDS } from "../../src/shared/metrics";
import type { AlertEvent, MetricSample } from "../../src/shared/types";

function sample(overrides: Partial<MetricSample> = {}): MetricSample {
  const base: MetricSample = {
    hostname: "host",
    os: "Linux",
    kernel: "6.1",
    arch: "x86_64",
    uptimeSeconds: 1000,
    cpu: {
      usagePercent: 10,
      coreCount: 4,
      model: "cpu",
      breakdown: {
        user: 5,
        system: 3,
        iowait: 0,
        nice: 0,
        irq: 0,
        softirq: 0,
        steal: 0,
        idle: 90,
      },
      cores: [10, 10, 10, 10],
    },
    load: { one: 0.5, five: 0.4, fifteen: 0.3 },
    memory: {
      total: 1000,
      used: 100,
      free: 900,
      available: 900,
      buffers: 0,
      cached: 0,
      swapTotal: 0,
      swapUsed: 0,
    },
    disks: [
      {
        device: "sda",
        mount: "/",
        filesystem: "ext4",
        total: 100,
        used: 10,
        free: 90,
        usagePercent: 10,
        readBytesPerSecond: 0,
        writeBytesPerSecond: 0,
        readIops: 0,
        writeIops: 0,
        ioWaitPercent: 0,
      },
    ],
    network: { defaultInterface: "eth0", interfaces: [] },
    protocols: {
      tcp: { established: 1, timeWait: 0, retransmits: 0, retransmitPercent: 0 },
      udp: { inDatagrams: 0, outDatagrams: 0 },
      ip: { inReceives: 0, outRequests: 0 },
      icmp: { inMsgs: 0, outMsgs: 0 },
    },
    gpus: [],
    processes: [],
    timestamp: new Date().toISOString(),
    source: "builtin",
  };
  return { ...base, ...overrides };
}

function alert(
  severity: AlertEvent["severity"],
  state: AlertEvent["state"] = "active",
): AlertEvent {
  return {
    id: `a_${Math.random()}`,
    ruleId: "r",
    serverId: "s",
    severity,
    state,
    message: "m",
    value: 0,
    startedAt: new Date().toISOString(),
  };
}

describe("assessHealth", () => {
  it("nominal for a clean sample", () => {
    const result = assessHealth({ sample: sample(), status: "online" });
    expect(result.state).toBe("nominal");
    expect(result.score).toBeGreaterThanOrEqual(90);
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  it("offline when no sample", () => {
    expect(assessHealth({ sample: null, status: "online" }).state).toBe("offline");
    expect(assessHealth({ sample: null }).state).toBe("offline");
  });

  it("offline when status offline even with a sample", () => {
    expect(assessHealth({ sample: sample(), status: "offline" }).state).toBe("offline");
  });

  it("connecting", () => {
    const result = assessHealth({ sample: null, status: "connecting" });
    expect(result.state).toBe("connecting");
    expect(result.score).toBe(0);
  });

  it("error", () => {
    expect(assessHealth({ sample: sample(), status: "error" }).state).toBe("error");
  });

  it("strained on elevated CPU", () => {
    const s = sample({ cpu: { ...sample().cpu, usagePercent: 70 } });
    const result = assessHealth({ sample: s, status: "online" });
    expect(result.state).toBe("strained");
    expect(result.score).toBeLessThan(100);
  });

  it("critical on saturated CPU", () => {
    const s = sample({ cpu: { ...sample().cpu, usagePercent: 95 } });
    expect(assessHealth({ sample: s, status: "online" }).state).toBe("critical");
  });

  it("critical on saturated memory", () => {
    const s = sample({ memory: { ...sample().memory, used: 950 } });
    expect(assessHealth({ sample: s, status: "online" }).state).toBe("critical");
  });

  it("critical on full disk", () => {
    const s = sample({ disks: [{ ...sample().disks[0]!, usagePercent: 99 }] });
    expect(assessHealth({ sample: s, status: "online" }).state).toBe("critical");
  });

  it("strained on disk filling", () => {
    const s = sample({ disks: [{ ...sample().disks[0]!, usagePercent: 75 }] });
    expect(assessHealth({ sample: s, status: "online" }).state).toBe("strained");
  });

  it("strained on high load per core", () => {
    const s = sample({ load: { one: 5, five: 5, fifteen: 5 } }); // 5 / 4 cores = 1.25
    expect(assessHealth({ sample: s, status: "online" }).state).toBe("strained");
  });

  it("critical on very high load per core", () => {
    const s = sample({ load: { one: 20, five: 20, fifteen: 20 } }); // 5 per core
    expect(assessHealth({ sample: s, status: "online" }).state).toBe("critical");
  });

  it("honours custom thresholds", () => {
    const s = sample({ cpu: { ...sample().cpu, usagePercent: 50 } });
    expect(assessHealth({ sample: s, status: "online" }).state).toBe("nominal");
    expect(
      assessHealth({ sample: s, status: "online", thresholds: { cpuStrained: 40 } })
        .state,
    ).toBe("strained");
  });

  it("critical alert forces critical", () => {
    const result = assessHealth({
      sample: sample(),
      status: "online",
      activeAlerts: [alert("critical")],
    });
    expect(result.state).toBe("critical");
    expect(result.reasons.join(" ")).toMatch(/critical alert/i);
  });

  it("warning alert forces strained", () => {
    const result = assessHealth({
      sample: sample(),
      status: "online",
      activeAlerts: [alert("warning")],
    });
    expect(result.state).toBe("strained");
  });

  it("ignores resolved alerts", () => {
    const result = assessHealth({
      sample: sample(),
      status: "online",
      activeAlerts: [alert("critical", "resolved")],
    });
    expect(result.state).toBe("nominal");
  });

  it("info alerts do not change state", () => {
    const result = assessHealth({
      sample: sample(),
      status: "online",
      activeAlerts: [alert("info")],
    });
    expect(result.state).toBe("nominal");
  });

  it("score is clamped 0..100", () => {
    const s = sample({
      cpu: { ...sample().cpu, usagePercent: 100 },
      memory: { ...sample().memory, used: 1000 },
      disks: [{ ...sample().disks[0]!, usagePercent: 100 }],
      load: { one: 100, five: 100, fifteen: 100 },
    });
    const result = assessHealth({
      sample: s,
      status: "online",
      activeAlerts: [alert("critical"), alert("critical")],
    });
    expect(result.score).toBeGreaterThanOrEqual(0);
    expect(result.score).toBeLessThanOrEqual(100);
  });

  it("exposes sane default thresholds", () => {
    expect(DEFAULT_HEALTH_THRESHOLDS.cpuCritical).toBe(80);
    expect(DEFAULT_HEALTH_THRESHOLDS.memoryCritical).toBe(80);
    expect(DEFAULT_HEALTH_THRESHOLDS.diskCritical).toBe(85);
  });
});
