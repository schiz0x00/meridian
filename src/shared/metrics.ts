import type {
  AlertEvent,
  HealthAssessment,
  HealthState,
  MetricSample,
  ServerStatus,
} from "./types";

export interface HealthThresholds {
  cpuStrained: number;
  cpuCritical: number;
  memoryStrained: number;
  memoryCritical: number;
  diskStrained: number;
  diskCritical: number;
  /** Load average divided by core count. */
  loadStrained: number;
  loadCritical: number;
}

export const DEFAULT_HEALTH_THRESHOLDS: HealthThresholds = {
  cpuStrained: 60,
  cpuCritical: 80,
  memoryStrained: 60,
  memoryCritical: 80,
  diskStrained: 70,
  diskCritical: 85,
  loadStrained: 1,
  loadCritical: 2,
};

export interface HealthInput {
  sample: MetricSample | null;
  status?: ServerStatus;
  activeAlerts?: AlertEvent[];
  thresholds?: Partial<HealthThresholds>;
  /** Mount points or devices the user hid; ignored for the disk figure. */
  hiddenDisks?: readonly string[];
}

export interface HealthMeta {
  label: string;
  /** Semantic token name, not a raw colour. */
  tone: "mint" | "amber" | "red" | "blue" | "muted";
  cssVar: string;
  description: string;
}

export const HEALTH_META: Record<HealthState, HealthMeta> = {
  nominal: {
    label: "Nominal",
    tone: "mint",
    cssVar: "var(--mint)",
    description: "All monitored signals are inside their expected range.",
  },
  strained: {
    label: "Strained",
    tone: "amber",
    cssVar: "var(--amber)",
    description: "One or more signals are elevated but the host is responsive.",
  },
  critical: {
    label: "Critical",
    tone: "red",
    cssVar: "var(--red)",
    description: "A resource is saturated or a critical alert is active.",
  },
  offline: {
    label: "Offline",
    tone: "muted",
    cssVar: "var(--faint)",
    description: "No recent sample from this server.",
  },
  connecting: {
    label: "Connecting",
    tone: "blue",
    cssVar: "var(--blue)",
    description: "Establishing the SSH connection.",
  },
  error: {
    label: "Error",
    tone: "red",
    cssVar: "var(--red)",
    description: "The connection failed or was interrupted.",
  },
};

export function healthLabel(state: HealthState): string {
  return HEALTH_META[state].label;
}

/** True when the user hid this filesystem (matched by mount point or device). */
export function isHiddenDisk(
  disk: { mount: string; device: string },
  hiddenDisks?: readonly string[],
): boolean {
  if (!hiddenDisks || hiddenDisks.length === 0) return false;
  return hiddenDisks.includes(disk.mount) || hiddenDisks.includes(disk.device);
}

/**
 * The sample without the filesystems the user chose to hide. Hidden disks
 * are ignored by health and by disk alerts, not only by the cards: hiding a
 * permanently full boot partition should stop it reading as critical.
 */
export function withoutHiddenDisks(
  sample: MetricSample,
  hiddenDisks?: readonly string[],
): MetricSample {
  if (!hiddenDisks || hiddenDisks.length === 0) return sample;
  const disks = sample.disks.filter((disk) => !isHiddenDisk(disk, hiddenDisks));
  return disks.length === sample.disks.length ? sample : { ...sample, disks };
}

function worstDiskUsage(sample: MetricSample, hiddenDisks?: readonly string[]): number {
  let worst = 0;
  for (const disk of sample.disks) {
    if (isHiddenDisk(disk, hiddenDisks)) continue;
    if (Number.isFinite(disk.usagePercent)) worst = Math.max(worst, disk.usagePercent);
  }
  return worst;
}

function loadPerCore(sample: MetricSample): number {
  const cores = Math.max(1, sample.cpu.coreCount || 1);
  return sample.load.one / cores;
}

/**
 * Compute a 0–100 health score and state from a metric sample and active alerts.
 *
 * The function is pure so the main process, renderer and tests all agree on the
 * same assessment. Connection states (offline/connecting/error) take precedence
 * over metric-derived states.
 */
export function assessHealth(input: HealthInput): HealthAssessment {
  const thresholds: HealthThresholds = {
    ...DEFAULT_HEALTH_THRESHOLDS,
    ...input.thresholds,
  };
  const status = input.status ?? (input.sample ? "online" : "offline");
  const alerts = input.activeAlerts ?? [];

  if (status === "connecting") {
    return {
      state: "connecting",
      score: 0,
      reasons: ["Connection in progress"],
    };
  }
  if (status === "error") {
    return { state: "error", score: 0, reasons: ["Connection error"] };
  }
  if (status === "offline" || !input.sample) {
    return { state: "offline", score: 0, reasons: ["No recent metrics"] };
  }

  const sample = input.sample;
  const cpu = sample.cpu.usagePercent;
  const memory =
    sample.memory.total > 0 ? (sample.memory.used / sample.memory.total) * 100 : 0;
  const disk = worstDiskUsage(sample, input.hiddenDisks);
  const load = loadPerCore(sample);
  const reasons: string[] = [];
  let score = 100;

  const criticalAlerts = alerts.filter(
    (alert) => alert.state !== "resolved" && alert.severity === "critical",
  ).length;
  const warningAlerts = alerts.filter(
    (alert) => alert.state !== "resolved" && alert.severity === "warning",
  ).length;

  if (cpu >= thresholds.cpuCritical) {
    reasons.push(`CPU at ${cpu.toFixed(0)}%`);
    score -= 25 + (cpu - thresholds.cpuCritical) * 1.5;
  } else if (cpu >= thresholds.cpuStrained) {
    reasons.push(`CPU elevated at ${cpu.toFixed(0)}%`);
    score -= 8 + (cpu - thresholds.cpuStrained) * 0.6;
  }

  if (memory >= thresholds.memoryCritical) {
    reasons.push(`Memory at ${memory.toFixed(0)}%`);
    score -= 22 + (memory - thresholds.memoryCritical) * 1.4;
  } else if (memory >= thresholds.memoryStrained) {
    reasons.push(`Memory elevated at ${memory.toFixed(0)}%`);
    score -= 7 + (memory - thresholds.memoryStrained) * 0.5;
  }

  if (disk >= thresholds.diskCritical) {
    reasons.push(`Disk at ${disk.toFixed(0)}%`);
    score -= 20 + (disk - thresholds.diskCritical) * 1.2;
  } else if (disk >= thresholds.diskStrained) {
    reasons.push(`Disk filling at ${disk.toFixed(0)}%`);
    score -= 6 + (disk - thresholds.diskStrained) * 0.5;
  }

  if (load >= thresholds.loadCritical) {
    reasons.push(`Load ${load.toFixed(2)} per core`);
    score -= 18 + (load - thresholds.loadCritical) * 8;
  } else if (load >= thresholds.loadStrained) {
    reasons.push(`Load ${load.toFixed(2)} per core`);
    score -= 5 + (load - thresholds.loadStrained) * 6;
  }

  if (criticalAlerts > 0) {
    reasons.push(`${criticalAlerts} critical alert${criticalAlerts === 1 ? "" : "s"}`);
    score -= criticalAlerts * 18;
  }
  if (warningAlerts > 0) {
    reasons.push(`${warningAlerts} warning${warningAlerts === 1 ? "" : "s"}`);
    score -= warningAlerts * 6;
  }

  const clamped = Math.max(0, Math.min(100, Math.round(score)));

  const critical =
    cpu >= thresholds.cpuCritical ||
    memory >= thresholds.memoryCritical ||
    disk >= thresholds.diskCritical ||
    load >= thresholds.loadCritical ||
    criticalAlerts > 0;
  const strained =
    cpu >= thresholds.cpuStrained ||
    memory >= thresholds.memoryStrained ||
    disk >= thresholds.diskStrained ||
    load >= thresholds.loadStrained ||
    warningAlerts > 0;

  if (critical) return { state: "critical", score: clamped, reasons };
  if (strained) return { state: "strained", score: clamped, reasons };
  return {
    state: "nominal",
    score: clamped,
    reasons: reasons.length > 0 ? reasons : ["All clear"],
  };
}
