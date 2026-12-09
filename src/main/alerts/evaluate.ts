import { randomUUID } from "node:crypto";
import type {
  AlertMetric,
  AlertOperator,
  AlertRule,
  ServerRuntimeSnapshot,
} from "../../shared/types";

/**
 * Pure alert-rule evaluation.
 *
 * Given a rule, the latest runtime snapshot and the rule's per-server
 * tracking state, decide the transition for this sample:
 * - `fire`: condition held continuously for `durationSeconds` (and the
 *   cooldown since the last resolution has elapsed), no alert active yet.
 * - `resolve`: an alert is active and the condition no longer holds (or the
 *   rule was disabled / fell out of scope).
 * - `none`: nothing changes (still pending the duration/cooldown, or still
 *   active, or condition does not hold and nothing is active).
 * - `skip`: reserved (unused by current metrics).
 *
 * Container rules (T10d M6b): value is 1 when the named container is
 * running, else 0, read from `snapshot.containers`. When that overview is
 * absent (fetch failed / not fetched) the value is "unknown": the rule
 * neither fires nor resolves and tracking is left untouched.
 */

export interface AlertTrackingState {
  /** Epoch ms when the condition first started holding continuously. */
  conditionSince: number | null;
  /** Persisted alert event id while an alert is active/acknowledged. */
  activeAlertId: string | null;
  /** Epoch ms of the last resolution; anchors the cooldown window. */
  lastResolvedAt: number | null;
}

/** Short alias for {@link AlertTrackingState}. */
export type TrackingState = AlertTrackingState;

export function createAlertTrackingState(): AlertTrackingState {
  return { conditionSince: null, activeAlertId: null, lastResolvedAt: null };
}

export type AlertTransition = "fire" | "resolve" | "none" | "skip";

export interface AlertEvaluation {
  transition: AlertTransition;
  /** Metric value for this sample, or null when not computable. */
  value: number | null;
  /** Whether the raw condition currently holds. */
  holds: boolean;
  /** Next tracking state (always a fresh object). */
  tracking: AlertTrackingState;
}

export interface EvaluateOptions {
  nowMs?: number;
  /** Group ids of the snapshot's server (for `group` scope). */
  serverGroupIds?: readonly string[];
  /** Id factory for a firing alert. Defaults to a random UUID. */
  createId?: () => string;
}

const OPERATOR_SYMBOLS: Record<AlertOperator, string> = {
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
  eq: "=",
  neq: "≠",
};

export function compareMetricValue(
  value: number,
  operator: AlertOperator,
  threshold: number,
): boolean {
  switch (operator) {
    case "gt":
      return value > threshold;
    case "gte":
      return value >= threshold;
    case "lt":
      return value < threshold;
    case "lte":
      return value <= threshold;
    case "eq":
      return value === threshold;
    case "neq":
      return value !== threshold;
  }
}

/**
 * Extract the alert metric from a snapshot.
 * - cpu: CPU usage %
 * - memory: used %
 * - disk: highest disk usage %
 * - load: 1-minute load / core count
 * - offline: 1 when status is offline/error, else 0
 * - container: 1 when the named container is running, 0 when it exists in
 *   the overview but is not running (or is absent), null when no overview
 *   is present (unknown). The container name comes from the caller via
 *   {@link getContainerMetricValue}; snapshot-only callers get null here.
 * Non-offline metrics are null when there is no sample yet.
 */
/** Normalise a container name for comparison (Docker prefixes a leading `/`). */
export function normaliseContainerName(name: string): string {
  return name.startsWith("/") ? name.slice(1) : name;
}

/**
 * Container metric value: 1 running, 0 not running/absent, null unknown
 * (no overview on the snapshot, or no container name on the rule).
 */
export function getContainerMetricValue(
  snapshot: ServerRuntimeSnapshot,
  containerName: string | undefined,
): number | null {
  if (!containerName || !snapshot.containers) return null;
  const wanted = normaliseContainerName(containerName);
  const found = snapshot.containers.find(
    (c) => normaliseContainerName(c.name) === wanted || c.id === wanted,
  );
  return found && found.state === "running" ? 1 : 0;
}

export function getMetricValue(
  metric: AlertMetric,
  snapshot: ServerRuntimeSnapshot,
  containerName?: string,
): number | null {
  if (metric === "container") {
    return getContainerMetricValue(snapshot, containerName);
  }
  if (metric === "offline") {
    return snapshot.status === "offline" || snapshot.status === "error" ? 1 : 0;
  }
  const sample = snapshot.lastSample;
  if (!sample) return null;
  switch (metric) {
    case "cpu":
      return sample.cpu.usagePercent;
    case "memory":
      return sample.memory.total > 0
        ? (sample.memory.used / sample.memory.total) * 100
        : 0;
    case "disk": {
      let worst = 0;
      for (const disk of sample.disks) {
        if (Number.isFinite(disk.usagePercent))
          worst = Math.max(worst, disk.usagePercent);
      }
      return worst;
    }
    case "load": {
      const cores = Math.max(1, sample.cpu.coreCount || 1);
      return sample.load.one / cores;
    }
    default:
      return null;
  }
}

/** Does the rule's scope cover this server? */
export function ruleMatchesServer(
  rule: AlertRule,
  serverId: string,
  serverGroupIds: readonly string[] = [],
): boolean {
  switch (rule.scope) {
    case "all":
      return true;
    case "server":
      return rule.scopeId !== undefined && rule.scopeId === serverId;
    case "group":
      return rule.scopeId !== undefined && serverGroupIds.includes(rule.scopeId);
  }
}

function formatNumber(value: number, metric: AlertMetric): string {
  if (metric === "load") {
    return Number.isInteger(value) ? String(value) : value.toFixed(2);
  }
  if (metric === "offline") return String(Math.round(value));
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function metricLabel(metric: AlertMetric): string {
  switch (metric) {
    case "cpu":
      return "CPU";
    case "memory":
      return "Memory";
    case "disk":
      return "Disk";
    case "load":
      return "Load";
    case "offline":
      return "Offline";
    case "container":
      return "Container";
  }
}

/**
 * Human-readable message, e.g. `CPU 93% ≥ 90% for 60s on web-1`.
 * The `for Ns` part is omitted when `durationSeconds` is 0.
 */
export function formatAlertMessage(
  rule: AlertRule,
  value: number,
  serverName: string,
): string {
  const unit =
    rule.metric === "cpu" || rule.metric === "memory" || rule.metric === "disk"
      ? "%"
      : "";
  const op = OPERATOR_SYMBOLS[rule.operator];
  const subject =
    rule.metric === "offline"
      ? "Server offline"
      : rule.metric === "container"
        ? `Container '${rule.containerName ?? "unknown"}' ${value === 1 ? "running" : "not running"}`
        : `${metricLabel(rule.metric)} ${formatNumber(value, rule.metric)}${unit} ${op} ${formatNumber(rule.threshold, rule.metric)}${unit}`;
  const duration = rule.durationSeconds > 0 ? ` for ${rule.durationSeconds}s` : "";
  return `${subject}${duration} on ${serverName}`;
}

/** Evaluate one rule against one snapshot. Pure apart from id generation on fire. */
export function evaluateAlertRule(
  rule: AlertRule,
  snapshot: ServerRuntimeSnapshot,
  tracking: AlertTrackingState,
  options: EvaluateOptions = {},
): AlertEvaluation {
  const nowMs = options.nowMs ?? Date.now();
  const serverGroupIds = options.serverGroupIds ?? [];
  const createId = options.createId ?? randomUUID;

  // Container rules with no overview are "unknown": never fire, never
  // resolve an active alert, and leave tracking untouched (a failed fetch
  // must not flap alerts). Disabled/out-of-scope container rules still
  // resolve below via the generic value path.
  if (rule.metric === "container" && rule.enabled) {
    const containerValue = getContainerMetricValue(snapshot, rule.containerName);
    const inScope = ruleMatchesServer(rule, snapshot.serverId, serverGroupIds);
    if (containerValue === null && inScope) {
      return {
        transition: "none",
        value: null,
        holds: false,
        tracking: { ...tracking },
      };
    }
  }

  const resolvingTracking: AlertTrackingState = {
    conditionSince: null,
    activeAlertId: null,
    lastResolvedAt: nowMs,
  };

  // Disabled rules never fire; disabling resolves an active alert.
  if (!rule.enabled) {
    if (tracking.activeAlertId !== null) {
      return {
        transition: "resolve",
        value: getMetricValue(rule.metric, snapshot, rule.containerName),
        holds: false,
        tracking: resolvingTracking,
      };
    }
    return {
      transition: "none",
      value: getMetricValue(rule.metric, snapshot, rule.containerName),
      holds: false,
      tracking: { ...tracking, conditionSince: null },
    };
  }

  // Out of scope for this server: never fire, resolve if somehow active.
  if (!ruleMatchesServer(rule, snapshot.serverId, serverGroupIds)) {
    if (tracking.activeAlertId !== null) {
      return {
        transition: "resolve",
        value: getMetricValue(rule.metric, snapshot, rule.containerName),
        holds: false,
        tracking: resolvingTracking,
      };
    }
    return {
      transition: "none",
      value: getMetricValue(rule.metric, snapshot, rule.containerName),
      holds: false,
      tracking: { ...tracking, conditionSince: null },
    };
  }

  const value = getMetricValue(rule.metric, snapshot, rule.containerName);
  const holds =
    value !== null && compareMetricValue(value, rule.operator, rule.threshold);

  if (!holds) {
    if (tracking.activeAlertId !== null) {
      return {
        transition: "resolve",
        value,
        holds: false,
        tracking: resolvingTracking,
      };
    }
    return {
      transition: "none",
      value,
      holds: false,
      tracking: { ...tracking, conditionSince: null },
    };
  }

  // Condition holds.
  if (tracking.activeAlertId !== null) {
    return {
      transition: "none",
      value,
      holds: true,
      tracking: { ...tracking, conditionSince: tracking.conditionSince ?? nowMs },
    };
  }

  const conditionSince = tracking.conditionSince ?? nowMs;
  const heldForMs = nowMs - conditionSince;
  if (heldForMs < rule.durationSeconds * 1000) {
    return {
      transition: "none",
      value,
      holds: true,
      tracking: { ...tracking, conditionSince },
    };
  }

  // Duration satisfied: respect the cooldown since the last resolution.
  if (
    tracking.lastResolvedAt !== null &&
    rule.cooldownSeconds > 0 &&
    nowMs - tracking.lastResolvedAt < rule.cooldownSeconds * 1000
  ) {
    return {
      transition: "none",
      value,
      holds: true,
      tracking: { ...tracking, conditionSince },
    };
  }

  return {
    transition: "fire",
    value,
    holds: true,
    tracking: {
      conditionSince,
      activeAlertId: createId(),
      lastResolvedAt: tracking.lastResolvedAt,
    },
  };
}

/** Alias for {@link evaluateAlertRule}. */
export const evaluateRule = evaluateAlertRule;
