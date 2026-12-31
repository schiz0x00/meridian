import type { AlertRuleInput } from "@shared/schemas";
import type {
  AlertEvent,
  AlertMetric,
  AlertOperator,
  AlertRule,
  Severity,
} from "@shared/types";

/**
 * Pure helpers for the Alerts UI: rule form state <-> AlertRuleInput with
 * validation, human-readable summaries, alert sorting/filtering and a
 * default set of suggested rules. No React, no IPC: safe to unit test.
 *
 * Metric semantics (backend): cpu/memory/disk are percentages (0-100),
 * load is the 1-minute load average divided by the CPU core count (load
 * per core), offline is 1 when the server is offline/erroring and 0
 * otherwise (use "offline >= 1"), container is 1 when the named container
 * is running and 0 otherwise (use "= 0" to fire when it is not running).
 */

export type AlertSeverity = Severity;

export const METRIC_OPTIONS: { value: AlertMetric; label: string }[] = [
  { value: "cpu", label: "CPU" },
  { value: "memory", label: "Memory" },
  { value: "disk", label: "Disk" },
  { value: "load", label: "Load per core (1 min)" },
  { value: "offline", label: "Offline" },
  { value: "container", label: "Container" },
  { value: "custom", label: "Custom metric" },
];

export const OPERATOR_OPTIONS: { value: AlertOperator; label: string }[] = [
  { value: "gt", label: "Greater than (>)" },
  { value: "gte", label: "Greater or equal (≥)" },
  { value: "lt", label: "Less than (<)" },
  { value: "lte", label: "Less or equal (≤)" },
  { value: "eq", label: "Equal (=)" },
  { value: "neq", label: "Not equal (≠)" },
];

export const SEVERITY_OPTIONS: { value: Severity; label: string }[] = [
  { value: "info", label: "Info" },
  { value: "warning", label: "Warning" },
  { value: "critical", label: "Critical" },
];

export const SCOPE_OPTIONS: { value: AlertRule["scope"]; label: string }[] = [
  { value: "all", label: "All servers" },
  { value: "server", label: "Specific server" },
  { value: "group", label: "Specific group" },
];

/** Sensible presets offered for duration/cooldown fields (seconds). */
export const DURATION_PRESETS: readonly number[] = [0, 60, 300, 900];
export const COOLDOWN_PRESETS: readonly number[] = [0, 300, 900, 3600];

const OPERATOR_SYMBOLS: Record<AlertOperator, string> = {
  gt: ">",
  gte: "≥",
  lt: "<",
  lte: "≤",
  eq: "=",
  neq: "≠",
};

export function operatorSymbol(operator: AlertOperator): string {
  return OPERATOR_SYMBOLS[operator];
}

export function metricLabel(metric: AlertMetric): string {
  switch (metric) {
    case "cpu":
      return "CPU";
    case "memory":
      return "Memory";
    case "disk":
      return "Disk";
    case "load":
      return "Load per core";
    case "offline":
      return "Offline";
    case "container":
      return "Container";
    case "custom":
      return "Custom metric";
  }
}

/** Metrics measured as percentages (0-100). */
export function isPercentMetric(metric: AlertMetric): boolean {
  return metric === "cpu" || metric === "memory" || metric === "disk";
}

/** Unit suffix for a metric: "%" for percent metrics, "" otherwise. */
export function metricUnit(metric: AlertMetric): string {
  return isPercentMetric(metric) ? "%" : "";
}

function trimNumber(value: number, decimals: number): string {
  if (!Number.isFinite(value)) return "—";
  const fixed = value.toFixed(decimals);
  return fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
}

/** Format a metric value with its unit, e.g. `42%`, `1.25`, `1`. */
export function formatMetricValue(value: number, metric: AlertMetric): string {
  if (!Number.isFinite(value)) return "—";
  // Unrounded, as the custom metric tiles show it.
  if (metric === "custom") return String(value);
  if (isPercentMetric(metric)) return `${trimNumber(value, 1)}%`;
  if (metric === "load") return trimNumber(value, 2);
  return trimNumber(Math.round(value), 0);
}

/** Severity ordering weight: critical > warning > info. */
export function severityRank(severity: Severity): number {
  switch (severity) {
    case "critical":
      return 3;
    case "warning":
      return 2;
    case "info":
      return 1;
  }
}

export function severityLabel(severity: Severity): string {
  return severity.charAt(0).toUpperCase() + severity.slice(1);
}

/** Badge tone name for a severity (matches components/ui/Badge tones). */
export function severityTone(severity: Severity): "blue" | "amber" | "red" {
  switch (severity) {
    case "critical":
      return "red";
    case "warning":
      return "amber";
    case "info":
      return "blue";
  }
}

/* -------------------------------------------------------------------------- */
/* Custom metrics                                                              */
/* -------------------------------------------------------------------------- */

export interface CustomMetricHost {
  id: string;
  groupIds: readonly string[];
  customMetrics?: readonly { label: string; unit: string }[];
}

export interface CustomMetricScope {
  /** Distinct labels defined on the servers in scope, sorted. */
  suggestions: string[];
  /** Number of servers in scope that have the metric. */
  matchCount: number;
  /** The metric's unit when every match has the same one, else "". */
  unit: string;
}

/**
 * What the servers in a rule's scope define, for the custom metric `label`.
 * Matching follows the alert engine: exact trimmed label, and the first
 * definition on a server wins.
 */
export function customMetricScope(
  servers: readonly CustomMetricHost[],
  scope: AlertRule["scope"],
  scopeId: string | undefined,
  label: string,
): CustomMetricScope {
  const wanted = label.trim();
  const labels = new Set<string>();
  const units: string[] = [];
  for (const server of servers) {
    if (scope === "server" && server.id !== scopeId) continue;
    if (scope === "group" && !server.groupIds.includes(scopeId ?? "")) continue;
    const metrics = server.customMetrics ?? [];
    for (const metric of metrics) labels.add(metric.label.trim());
    const match = metrics.find((metric) => metric.label.trim() === wanted);
    if (match) units.push(match.unit);
  }
  return {
    suggestions: [...labels].sort((a, b) => a.localeCompare(b)),
    matchCount: units.length,
    unit: units.every((unit) => unit === units[0]) ? (units[0] ?? "") : "",
  };
}

/* -------------------------------------------------------------------------- */
/* Rule summaries                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Human-readable one-line summary of a rule, e.g.
 * `CPU ≥ 90% for 60s on web-1`. The duration part is omitted when it is 0;
 * cooldown is omitted from the summary. `scopeLabel` names the target for
 * server/group scoped rules (e.g. the server or group name); for "all"
 * scope the summary says "all servers". `customUnit` follows the threshold
 * of a custom metric rule.
 */
export function summarizeRule(
  rule: AlertRule,
  scopeLabel?: string,
  customUnit?: string,
): string {
  const target =
    rule.scope === "all"
      ? "all servers"
      : (scopeLabel ?? (rule.scope === "server" ? "a server" : "a group"));
  const duration = rule.durationSeconds > 0 ? ` for ${rule.durationSeconds}s` : "";
  if (rule.metric === "container") {
    return `Container '${rule.containerName ?? "?"}' not running${duration} on ${target}`;
  }
  if (rule.metric === "custom") {
    const unit = customUnit ? ` ${customUnit}` : "";
    return `${rule.customMetricLabel ?? "?"} ${operatorSymbol(rule.operator)} ${rule.threshold}${unit}${duration} on ${target}`;
  }
  return `${metricLabel(rule.metric)} ${operatorSymbol(rule.operator)} ${formatMetricValue(rule.threshold, rule.metric)}${duration} on ${target}`;
}

/** Scope label for a rule given the known servers/groups ("" = missing). */
export function ruleScopeLabel(
  rule: AlertRule,
  servers: readonly { id: string; name: string }[],
  groups: readonly { id: string; name: string }[],
): string {
  if (rule.scope === "all") return "All servers";
  if (rule.scope === "server") {
    return servers.find((s) => s.id === rule.scopeId)?.name ?? "Unknown server";
  }
  return groups.find((g) => g.id === rule.scopeId)?.name ?? "Unknown group";
}

/**
 * "Value vs threshold" text for an alert, e.g. `93% ≥ 90%`, using the
 * rule's metric/operator/threshold when the rule is known. Offline alerts
 * read simply "Offline" (their numeric value is always 1 ≥ 1).
 */
export function formatValueVsThreshold(alert: AlertEvent, rule?: AlertRule): string {
  if (rule?.metric === "offline") return "Offline";
  if (!rule) return formatMetricValue(alert.value, "cpu");
  return `${formatMetricValue(alert.value, rule.metric)} ${operatorSymbol(rule.operator)} ${formatMetricValue(rule.threshold, rule.metric)}`;
}

/* -------------------------------------------------------------------------- */
/* Alert sorting / filtering                                                   */
/* -------------------------------------------------------------------------- */

/** An alert is active until it has resolvedAt (acknowledged still counts). */
export function isActiveAlert(alert: AlertEvent): boolean {
  return alert.state !== "resolved" && !alert.resolvedAt;
}

export function isAcknowledgedAlert(alert: AlertEvent): boolean {
  return Boolean(alert.acknowledgedAt) || alert.state === "acknowledged";
}

/**
 * Sort alerts: active first, then by severity (critical first), then
 * newest first. Resolved alerts follow, newest first within severity.
 */
export function sortAlerts(alerts: readonly AlertEvent[]): AlertEvent[] {
  return [...alerts].sort((a, b) => {
    const activeDiff = Number(isActiveAlert(b)) - Number(isActiveAlert(a));
    if (activeDiff !== 0) return activeDiff;
    const sevDiff = severityRank(b.severity) - severityRank(a.severity);
    if (sevDiff !== 0) return sevDiff;
    return Date.parse(b.startedAt) - Date.parse(a.startedAt);
  });
}

/** Group alerts by server id (each group sorted like {@link sortAlerts}). */
export function groupAlertsByServer(
  alerts: readonly AlertEvent[],
): Map<string, AlertEvent[]> {
  const grouped = new Map<string, AlertEvent[]>();
  for (const alert of alerts) {
    const list = grouped.get(alert.serverId) ?? [];
    list.push(alert);
    grouped.set(alert.serverId, list);
  }
  for (const [serverId, list] of grouped) {
    grouped.set(serverId, sortAlerts(list));
  }
  return grouped;
}

export type AlertStateFilter = "active" | "resolved" | "all";

export interface AlertFilters {
  state: AlertStateFilter;
  severity: Severity | "all";
  serverId: string | "all";
  query: string;
}

export const DEFAULT_ALERT_FILTERS: AlertFilters = {
  state: "all",
  severity: "all",
  serverId: "all",
  query: "",
};

export interface AlertFilterContext {
  servers: readonly { id: string; name: string }[];
  rules: readonly AlertRule[];
}

/**
 * Filter alerts by state/severity/server plus free-text search over the
 * message, server name and rule name. Result is sorted via
 * {@link sortAlerts}.
 */
export function filterAlerts(
  alerts: readonly AlertEvent[],
  filters: AlertFilters,
  context: AlertFilterContext,
): AlertEvent[] {
  const query = filters.query.trim().toLowerCase();
  const serverName = new Map(context.servers.map((s) => [s.id, s.name]));
  const ruleName = new Map(context.rules.map((r) => [r.id, r.name]));
  const filtered = alerts.filter((alert) => {
    if (filters.state === "active" && !isActiveAlert(alert)) return false;
    if (filters.state === "resolved" && isActiveAlert(alert)) return false;
    if (filters.severity !== "all" && alert.severity !== filters.severity) {
      return false;
    }
    if (filters.serverId !== "all" && alert.serverId !== filters.serverId) {
      return false;
    }
    if (query) {
      const haystack = [
        alert.message,
        serverName.get(alert.serverId) ?? "",
        ruleName.get(alert.ruleId) ?? "",
        alert.severity,
        alert.state,
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(query)) return false;
    }
    return true;
  });
  return sortAlerts(filtered);
}

/* -------------------------------------------------------------------------- */
/* Suggested rules                                                             */
/* -------------------------------------------------------------------------- */

/** Default rule set offered when the user has no rules yet. */
export function suggestedRules(): AlertRuleInput[] {
  return [
    {
      name: "High CPU",
      metric: "cpu",
      operator: "gte",
      threshold: 90,
      durationSeconds: 60,
      scope: "all",
      severity: "warning",
      cooldownSeconds: 300,
      enabled: true,
    },
    {
      name: "High memory",
      metric: "memory",
      operator: "gte",
      threshold: 90,
      durationSeconds: 60,
      scope: "all",
      severity: "warning",
      cooldownSeconds: 300,
      enabled: true,
    },
    {
      name: "Disk almost full",
      metric: "disk",
      operator: "gte",
      threshold: 90,
      durationSeconds: 60,
      scope: "all",
      severity: "critical",
      cooldownSeconds: 300,
      enabled: true,
    },
    {
      name: "Server offline",
      metric: "offline",
      operator: "gte",
      threshold: 1,
      durationSeconds: 0,
      scope: "all",
      severity: "critical",
      cooldownSeconds: 300,
      enabled: true,
    },
  ];
}

/** Copy of a rule as a create input, with " copy" appended to the name. */
export function duplicateRuleInput(rule: AlertRule): AlertRuleInput {
  return {
    name: `${rule.name} copy`.slice(0, 120),
    metric: rule.metric,
    operator: rule.operator,
    threshold: rule.threshold,
    durationSeconds: rule.durationSeconds,
    scope: rule.scope,
    ...(rule.scopeId ? { scopeId: rule.scopeId } : {}),
    severity: rule.severity,
    cooldownSeconds: rule.cooldownSeconds,
    enabled: rule.enabled,
    ...(rule.containerName !== undefined ? { containerName: rule.containerName } : {}),
    ...(rule.customMetricLabel !== undefined
      ? { customMetricLabel: rule.customMetricLabel }
      : {}),
  };
}

/** AlertRuleInput that re-creates an existing rule (used for enable toggles). */
export function ruleToInput(rule: AlertRule): AlertRuleInput {
  return {
    name: rule.name,
    metric: rule.metric,
    operator: rule.operator,
    threshold: rule.threshold,
    durationSeconds: rule.durationSeconds,
    scope: rule.scope,
    ...(rule.scopeId ? { scopeId: rule.scopeId } : {}),
    severity: rule.severity,
    cooldownSeconds: rule.cooldownSeconds,
    enabled: rule.enabled,
    ...(rule.containerName !== undefined ? { containerName: rule.containerName } : {}),
    ...(rule.customMetricLabel !== undefined
      ? { customMetricLabel: rule.customMetricLabel }
      : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Rule form state <-> AlertRuleInput                                          */
/* -------------------------------------------------------------------------- */

export interface AlertRuleFormState {
  name: string;
  metric: AlertMetric;
  operator: AlertOperator;
  /** Text so an empty/invalid field can surface a field error. */
  threshold: string;
  durationSeconds: string;
  cooldownSeconds: string;
  scope: AlertRule["scope"];
  scopeId: string;
  severity: Severity;
  enabled: boolean;
  /** Container name (only for the `container` metric). */
  containerName: string;
  /** Configured metric label (only for the `custom` metric). */
  customMetricLabel: string;
}

export type AlertRuleFormErrors = Partial<Record<string, string>>;

export interface AlertRuleFormContext {
  servers: readonly { id: string }[];
  groups: readonly { id: string }[];
}

export function createDefaultAlertRuleForm(): AlertRuleFormState {
  return {
    name: "",
    metric: "cpu",
    operator: "gte",
    threshold: "90",
    durationSeconds: "60",
    cooldownSeconds: "300",
    scope: "all",
    scopeId: "",
    severity: "warning",
    enabled: true,
    containerName: "",
    customMetricLabel: "",
  };
}

export function alertRuleFormFromRule(rule: AlertRule): AlertRuleFormState {
  return {
    name: rule.name,
    metric: rule.metric,
    operator: rule.operator,
    threshold: String(rule.threshold),
    durationSeconds: String(rule.durationSeconds),
    cooldownSeconds: String(rule.cooldownSeconds),
    scope: rule.scope,
    scopeId: rule.scopeId ?? "",
    severity: rule.severity,
    enabled: rule.enabled,
    containerName: rule.containerName ?? "",
    customMetricLabel: rule.customMetricLabel ?? "",
  };
}

export function alertRuleFormFromInput(input: AlertRuleInput): AlertRuleFormState {
  return {
    name: input.name,
    metric: input.metric,
    operator: input.operator,
    threshold: String(input.threshold),
    durationSeconds: String(input.durationSeconds),
    cooldownSeconds: String(input.cooldownSeconds),
    scope: input.scope,
    scopeId: input.scopeId ?? "",
    severity: input.severity,
    enabled: input.enabled,
    containerName: input.containerName ?? "",
    customMetricLabel: input.customMetricLabel ?? "",
  };
}

/**
 * Map form state to an AlertRuleInput. Assumes the caller validated first;
 * numeric fields are parsed with `Number(...)`. `scopeId` is omitted for
 * "all" scope.
 */
export function toAlertRuleInput(state: AlertRuleFormState): AlertRuleInput {
  const input: AlertRuleInput = {
    name: state.name.trim(),
    metric: state.metric,
    operator: state.operator,
    threshold: Number(state.threshold.trim()),
    durationSeconds: Number(state.durationSeconds.trim()),
    scope: state.scope,
    severity: state.severity,
    cooldownSeconds: Number(state.cooldownSeconds.trim()),
    enabled: state.enabled,
  };
  if (state.scope !== "all" && state.scopeId.trim()) {
    input.scopeId = state.scopeId.trim();
  }
  if (state.metric === "container" && state.containerName.trim()) {
    input.containerName = state.containerName.trim();
  }
  if (state.metric === "custom" && state.customMetricLabel.trim()) {
    input.customMetricLabel = state.customMetricLabel.trim();
  }
  return input;
}

function parseWholeSeconds(
  value: string,
  label: string,
  errors: AlertRuleFormErrors,
  key: "durationSeconds" | "cooldownSeconds",
): void {
  const trimmed = value.trim();
  if (!trimmed) {
    errors[key] = `${label} is required`;
    return;
  }
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 0 || n > 86_400) {
    errors[key] = `${label} must be a whole number between 0 and 86400`;
  }
}

/**
 * Validate alert rule form state. Rules: name required; threshold within
 * range for the metric (0-100 for percent metrics, 0-1 for offline, 0-100
 * for load per core, -1000000 to 1000000 for custom metrics, decimals
 * allowed); duration/cooldown whole seconds 0-86400; scope target
 * required and must exist when scope is server/group.
 */
export function validateAlertRuleForm(
  state: AlertRuleFormState,
  context: AlertRuleFormContext,
): AlertRuleFormErrors {
  const errors: AlertRuleFormErrors = {};

  if (!state.name.trim()) errors.name = "Name is required";
  if (state.name.trim().length > 120) {
    errors.name = "Name must be at most 120 characters";
  }

  const thresholdText = state.threshold.trim();
  if (!thresholdText) {
    errors.threshold = "Threshold is required";
  } else {
    const threshold = Number(thresholdText);
    if (!Number.isFinite(threshold)) {
      errors.threshold = "Threshold must be a number";
    } else if (isPercentMetric(state.metric)) {
      if (threshold < 0 || threshold > 100) {
        errors.threshold = "Threshold must be between 0 and 100 (%)";
      }
    } else if (state.metric === "offline") {
      if (threshold < 0 || threshold > 1) {
        errors.threshold = "Offline threshold must be 0 or 1";
      }
    } else if (state.metric === "custom") {
      if (threshold < -1_000_000 || threshold > 1_000_000) {
        errors.threshold = "Threshold must be between -1000000 and 1000000";
      }
    } else if (threshold < 0 || threshold > 100) {
      errors.threshold = "Threshold must be between 0 and 100";
    }
  }

  if (state.metric === "container") {
    if (!state.containerName.trim()) {
      errors.containerName = "Container name is required";
    } else if (state.containerName.trim().length > 128) {
      errors.containerName = "Container name must be at most 128 characters";
    }
    // Container value is 1 running / 0 not running; constrain like offline.
    const t = Number(state.threshold.trim());
    if (Number.isFinite(t) && (t < 0 || t > 1)) {
      errors.threshold = "Container threshold must be 0 or 1";
    }
  }

  if (state.metric === "custom") {
    if (!state.customMetricLabel.trim()) {
      errors.customMetricLabel = "Metric name is required";
    } else if (state.customMetricLabel.trim().length > 64) {
      errors.customMetricLabel = "Metric name must be at most 64 characters";
    }
  }

  parseWholeSeconds(state.durationSeconds, "Duration", errors, "durationSeconds");
  parseWholeSeconds(state.cooldownSeconds, "Cooldown", errors, "cooldownSeconds");

  if (state.scope === "server") {
    if (!state.scopeId.trim()) {
      errors.scopeId = "Select a server";
    } else if (!context.servers.some((s) => s.id === state.scopeId)) {
      errors.scopeId = "Select a server that exists";
    }
  } else if (state.scope === "group") {
    if (!state.scopeId.trim()) {
      errors.scopeId = "Select a group";
    } else if (!context.groups.some((g) => g.id === state.scopeId)) {
      errors.scopeId = "Select a group that exists";
    }
  }

  return errors;
}

export interface BuildAlertRuleInputResult {
  input: AlertRuleInput | null;
  errors: AlertRuleFormErrors;
}

export function buildAlertRuleInput(
  state: AlertRuleFormState,
  context: AlertRuleFormContext,
): BuildAlertRuleInputResult {
  const errors = validateAlertRuleForm(state, context);
  if (Object.keys(errors).length > 0) return { input: null, errors };
  return { input: toAlertRuleInput(state), errors };
}

/** Fields in display order in the alert rule form (top to bottom). */
export const ALERT_RULE_FORM_FIELD_ORDER = [
  "name",
  "metric",
  "operator",
  "customMetricLabel",
  "threshold",
  "durationSeconds",
  "cooldownSeconds",
  "scope",
  "scopeId",
  "severity",
  "enabled",
  "containerName",
] as const;

export type AlertRuleFormField = (typeof ALERT_RULE_FORM_FIELD_ORDER)[number];

export function firstInvalidAlertField(errors: AlertRuleFormErrors): string | null {
  for (const field of ALERT_RULE_FORM_FIELD_ORDER) {
    if (errors[field]) return field;
  }
  for (const key of Object.keys(errors)) {
    if (errors[key]) return key;
  }
  return null;
}

/** Errors visible once a field is touched or after a submit attempt. */
export function visibleAlertFieldErrors(
  errors: AlertRuleFormErrors,
  touched: ReadonlySet<string> | Record<string, boolean | undefined>,
  attempted: boolean,
): AlertRuleFormErrors {
  if (attempted) return { ...errors };
  const visible: AlertRuleFormErrors = {};
  for (const [field, message] of Object.entries(errors)) {
    const isTouched =
      touched instanceof Set
        ? touched.has(field)
        : Boolean((touched as Record<string, boolean | undefined>)[field]);
    if (isTouched && message) visible[field] = message;
  }
  return visible;
}
