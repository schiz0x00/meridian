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
 * - `skip`: container rules are not evaluated yet.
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
 * - container: null (not evaluated yet)
 * Non-offline metrics are null when there is no sample yet.
 */
export function getMetricValue(
  metric: AlertMetric,
  snapshot: ServerRuntimeSnapshot,
): number | null {
  if (metric === "container") return null;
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

  // Container rules are not evaluated yet: skip without error and without
  // disturbing any tracking state.
  if (rule.metric === "container") {
    return { transition: "skip", value: null, holds: false, tracking: { ...tracking } };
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
        value: getMetricValue(rule.metric, snapshot),
        holds: false,
        tracking: resolvingTracking,
      };
    }
    return {
      transition: "none",
      value: getMetricValue(rule.metric, snapshot),
      holds: false,
      tracking: { ...tracking, conditionSince: null },
    };
  }

  // Out of scope for this server: never fire, resolve if somehow active.
  if (!ruleMatchesServer(rule, snapshot.serverId, serverGroupIds)) {
    if (tracking.activeAlertId !== null) {
      return {
        transition: "resolve",
        value: getMetricValue(rule.metric, snapshot),
        holds: false,
        tracking: resolvingTracking,
      };
    }
    return {
      transition: "none",
      value: getMetricValue(rule.metric, snapshot),
      holds: false,
      tracking: { ...tracking, conditionSince: null },
    };
  }

  const value = getMetricValue(rule.metric, snapshot);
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
