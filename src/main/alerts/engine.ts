import { withoutHiddenDisks } from "../../shared/metrics";
import { randomUUID } from "node:crypto";
import { MeridianError } from "../../shared/ipc";
import type { MeridianEvent } from "../../shared/ipc";
import type { AlertRuleInput } from "../../shared/schemas";
import type {
  AlertEvent,
  AlertRule,
  PersistedState,
  ServerRuntimeSnapshot,
  Severity,
} from "../../shared/types";
import type { JsonStore } from "../store/store";
import type { SshLogger } from "../ssh/connection";
import {
  createAlertTrackingState,
  evaluateAlertRule,
  formatAlertMessage,
  getCustomMetric,
  ruleMatchesServer,
} from "./evaluate";
import type { AlertTrackingState } from "./evaluate";

/**
 * Alerts engine (A).
 *
 * Subscribes to metrics updates, evaluates every enabled rule (plus disabled
 * rules with active alerts, so disabling resolves them) for the updated
 * server, persists {@link AlertEvent}s (newest first, capped at 500),
 * emits `alerts:changed` / `alerts:rules`, and calls the injected
 * `notify` dependency for fired alerts and resolved critical alerts —
 * gated on `settings.notifications.alerts && settings.notifications.desktop`.
 */

export const MAX_ALERT_EVENTS = 500;

/** How often pending conditions are re-evaluated against the latest snapshot. */
export const REEVALUATE_INTERVAL_MS = 5_000;

export interface AlertNotification {
  title: string;
  body: string;
  severity: Severity;
  /** T10d M4: what kind of notification this is (click navigation/gating). */
  kind?: "alert" | "alert-resolved";
  alertId?: string;
  serverId?: string;
}

export type AlertNotifyFn = (notification: AlertNotification) => void;

export interface MetricsUpdateSource {
  onUpdate(listener: (snapshot: ServerRuntimeSnapshot) => void): () => void;
  /** Effective monitoring pause (user OR hidden), when the source knows it. */
  isPaused?: () => boolean;
}

export type AlertIntervalFn = (callback: () => void, delayMs: number) => unknown;
export type AlertClearIntervalFn = (handle: unknown) => void;

export interface AlertEngineDeps {
  store: JsonStore<PersistedState>;
  emit: (event: MeridianEvent) => void;
  logger?: SshLogger;
  notify?: AlertNotifyFn;
  metrics?: MetricsUpdateSource;
  /** Alias for `metrics` (the metrics service's `onUpdate` source). */
  metricsService?: MetricsUpdateSource;
  /** T10d M6b: fetch a server's containers for `container` alert rules.
   * Return null (or reject) for "unknown" — never treated as firing. */
  fetchContainers?: (
    serverId: string,
  ) => Promise<ServerRuntimeSnapshot["containers"] | null>;
  /** Clock override for tests; defaults to `Date.now`. */
  now?: () => number;
  /**
   * Effective monitoring-pause probe for periodic re-evaluation. Falls back
   * to the metrics source's `isPaused()` when provided here via `metrics`.
   * While paused, periodic re-evaluation is skipped entirely.
   */
  isMonitoringPaused?: () => boolean;
  /** Alias for `isMonitoringPaused`. */
  isPaused?: () => boolean;
  /** Periodic re-evaluation interval in ms. Defaults to 5 s. */
  reevaluateIntervalMs?: number;
  /** Injected timer functions (defaults to the global timers). */
  setIntervalFn?: AlertIntervalFn;
  clearIntervalFn?: AlertClearIntervalFn;
}

export class AlertEngine {
  private readonly store: JsonStore<PersistedState>;
  private readonly emit: (event: MeridianEvent) => void;
  private readonly logger?: SshLogger;
  private readonly notifyFn?: AlertNotifyFn;
  private readonly nowFn: () => number;
  private readonly unsubscribeMetrics?: () => void;
  private readonly isMonitoringPausedFn?: () => boolean;
  private readonly fetchContainers?: AlertEngineDeps["fetchContainers"];
  private readonly containerFetchInFlight = new Set<string>();
  private readonly clearIntervalFn: AlertClearIntervalFn;
  private intervalHandle: unknown = null;
  /** key: `${ruleId}:${serverId}` */
  private readonly tracking = new Map<string, AlertTrackingState>();
  /** Latest snapshot per server, for periodic re-evaluation. */
  private readonly latestSnapshots = new Map<string, ServerRuntimeSnapshot>();
  private disposed = false;

  constructor(deps: AlertEngineDeps) {
    this.store = deps.store;
    this.emit = deps.emit;
    this.logger = deps.logger;
    this.notifyFn = deps.notify;
    this.fetchContainers = deps.fetchContainers;
    this.nowFn = deps.now ?? Date.now;
    this.seedTrackingFromStore();
    const metricsSource = deps.metrics ?? deps.metricsService;
    if (metricsSource) {
      this.unsubscribeMetrics = metricsSource.onUpdate((snapshot) => {
        this.handleSnapshot(snapshot);
      });
    }
    // Called through the source, never detached: the metrics service's
    // `isPaused` is a method that reads `this`.
    this.isMonitoringPausedFn =
      deps.isMonitoringPaused ??
      deps.isPaused ??
      (metricsSource?.isPaused ? () => metricsSource.isPaused?.() ?? false : undefined);
    this.clearIntervalFn =
      deps.clearIntervalFn ??
      ((handle: unknown) => {
        clearInterval(handle as ReturnType<typeof setInterval>);
      });
    // Rules are also evaluated on metrics updates, but a duration can elapse
    // between updates (e.g. a failing server on a 5-minute backoff). A
    // periodic tick re-evaluates pending conditions against the latest
    // known snapshot so such alerts fire on time.
    const setIntervalFn: AlertIntervalFn =
      deps.setIntervalFn ?? ((callback, ms) => setInterval(callback, ms));
    const intervalMs = deps.reevaluateIntervalMs ?? REEVALUATE_INTERVAL_MS;
    if (intervalMs > 0) {
      this.intervalHandle = setIntervalFn(() => this.reevaluatePending(), intervalMs);
      const handle = this.intervalHandle as { unref?: unknown } | null;
      if (handle && typeof handle === "object" && typeof handle.unref === "function") {
        (handle.unref as () => void).call(handle);
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.intervalHandle !== null) {
      this.clearIntervalFn(this.intervalHandle);
      this.intervalHandle = null;
    }
    this.unsubscribeMetrics?.();
    this.latestSnapshots.clear();
  }

  /**
   * Periodic re-evaluation tick. Re-evaluates the latest known snapshot of
   * every server with a pending condition (`conditionSince` set, no active
   * alert) so duration-based alerts fire even when metrics updates are
   * sparse. Skipped entirely while monitoring is paused — a paused fleet
   * must not raise offline alerts. Never creates duplicates: firing sets
   * the tracking `activeAlertId`, and seeded/active tracking is excluded.
   */
  private reevaluatePending(): void {
    if (this.disposed) return;
    if (this.isMonitoringPausedFn?.() ?? false) return;
    const pendingServerIds = new Set<string>();
    for (const [key, tracking] of this.tracking) {
      if (tracking.conditionSince !== null && tracking.activeAlertId === null) {
        pendingServerIds.add(key.slice(key.indexOf(":") + 1));
      }
    }
    if (pendingServerIds.size === 0) return;
    for (const serverId of pendingServerIds) {
      const snapshot = this.latestSnapshots.get(serverId);
      if (!snapshot) continue;
      this.handleSnapshot(snapshot);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Evaluation                                                          */
  /* ------------------------------------------------------------------ */

  /** Evaluate all rules for one metrics snapshot. Never throws. */
  handleSnapshot(snapshot: ServerRuntimeSnapshot): void {
    this.latestSnapshots.set(snapshot.serverId, snapshot);
    try {
      this.evaluateSnapshot(snapshot);
    } catch (error) {
      this.logger?.warn("Alert evaluation failed", {
        serverId: snapshot.serverId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Alias for {@link handleSnapshot}. */
  evaluate(snapshot: ServerRuntimeSnapshot): void {
    this.handleSnapshot(snapshot);
  }

  /**
   * T10d M6b: when this server has an enabled, in-scope `container` rule
   * (and containers are enabled on it), fetch its container overview on
   * this metrics tick and re-evaluate with it. One fetch per server at a
   * time; a failed/null fetch leaves container rules "unknown".
   */
  private maybeFetchContainers(
    snapshot: ServerRuntimeSnapshot,
    server: { id: string; groupIds: string[]; containersEnabled: boolean },
  ): void {
    if (!this.fetchContainers || !server.containersEnabled) return;
    if (this.containerFetchInFlight.has(server.id)) return;
    const hasContainerRule = this.store.data.alertRules.some(
      (rule) =>
        rule.enabled &&
        rule.metric === "container" &&
        rule.containerName !== undefined &&
        ruleMatchesServer(rule, server.id, server.groupIds),
    );
    if (!hasContainerRule) return;
    this.containerFetchInFlight.add(server.id);
    const fetcher = this.fetchContainers;
    void fetcher(server.id)
      .then((containers) => {
        if (this.disposed || !containers) return;
        const enriched: ServerRuntimeSnapshot = {
          ...snapshot,
          containers: [...containers],
        };
        this.latestSnapshots.set(enriched.serverId, enriched);
        this.evaluateSnapshot(enriched, true);
      })
      .catch(() => {
        // Unknown: container rules neither fire nor resolve this tick.
      })
      .finally(() => {
        this.containerFetchInFlight.delete(server.id);
      });
  }

  private evaluateSnapshot(
    snapshot: ServerRuntimeSnapshot,
    fromContainerFetch = false,
  ): void {
    if (this.disposed) return;
    // Clean up any server deleted from inventory since the last sample.
    this.pruneMissingServers();
    const server = this.store.data.servers.find((s) => s.id === snapshot.serverId);
    if (!server) {
      // Server gone from inventory: resolve + drop its tracking state.
      this.handleServerDeleted(snapshot.serverId);
      return;
    }
    if (!fromContainerFetch) {
      this.maybeFetchContainers(snapshot, server);
    }
    const nowMs = this.nowFn();
    const rules = [...this.store.data.alertRules];
    // Filesystems the user hid do not raise disk alerts.
    const visible: ServerRuntimeSnapshot =
      snapshot.lastSample && server.hiddenDisks.length > 0
        ? {
            ...snapshot,
            lastSample: withoutHiddenDisks(snapshot.lastSample, server.hiddenDisks),
          }
        : snapshot;
    for (const rule of rules) {
      const key = this.trackingKey(rule.id, snapshot.serverId);
      const tracking = this.tracking.get(key) ?? createAlertTrackingState();
      const result = evaluateAlertRule(rule, visible, tracking, {
        nowMs,
        serverGroupIds: server.groupIds,
        createId: () => randomUUID(),
        customMetrics: server.customMetrics,
      });

      if (result.transition === "skip") {
        continue;
      }

      if (result.transition === "fire") {
        const alertId = result.tracking.activeAlertId ?? randomUUID();
        const event: AlertEvent = {
          id: alertId,
          ruleId: rule.id,
          serverId: snapshot.serverId,
          severity: rule.severity,
          state: "active",
          message: formatAlertMessage(
            rule,
            result.value ?? 0,
            server.name,
            rule.customMetricLabel
              ? getCustomMetric(visible, rule.customMetricLabel)?.unit
              : undefined,
          ),
          value: result.value ?? 0,
          startedAt: new Date(nowMs).toISOString(),
        };
        this.store.update((draft) => {
          draft.alerts.unshift(event);
          if (draft.alerts.length > MAX_ALERT_EVENTS) {
            draft.alerts.length = MAX_ALERT_EVENTS;
          }
        });
        this.store.flush();
        this.tracking.set(key, { ...result.tracking, activeAlertId: alertId });
        this.maybeNotify({
          title: `Alert fired: ${rule.name}`,
          body: event.message,
          severity: event.severity,
          kind: "alert",
          alertId: event.id,
          serverId: event.serverId,
        });
        this.emitChanged();
        continue;
      }

      if (result.transition === "resolve") {
        const activeId = tracking.activeAlertId;
        this.tracking.set(key, result.tracking);
        if (activeId !== null) {
          this.resolveAlertById(activeId, nowMs);
        }
        continue;
      }

      // none: keep the updated pending/cooldown tracking.
      this.tracking.set(key, result.tracking);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Server / rule lifecycle cleanup                                     */
  /* ------------------------------------------------------------------ */

  /** Deleting a server resolves its alerts and removes its tracking state. */
  handleServerDeleted(serverId: string): void {
    const nowMs = this.nowFn();
    this.latestSnapshots.delete(serverId);
    this.resolveActiveAlerts({ serverId }, nowMs);
    for (const key of [...this.tracking.keys()]) {
      if (key.endsWith(`:${serverId}`)) this.tracking.delete(key);
    }
  }

  /** Drop tracking/resolve alerts for servers no longer in inventory. */
  pruneMissingServers(): void {
    const known = new Set(this.store.data.servers.map((s) => s.id));
    const seen = new Set<string>();
    for (const key of this.tracking.keys()) {
      const serverId = key.slice(key.indexOf(":") + 1);
      seen.add(serverId);
    }
    for (const alert of this.store.data.alerts) {
      if (alert.state !== "resolved") seen.add(alert.serverId);
    }
    for (const serverId of seen) {
      if (!known.has(serverId)) this.handleServerDeleted(serverId);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Rules CRUD + history                                                */
  /* ------------------------------------------------------------------ */

  listRules(): AlertRule[] {
    return this.store.data.alertRules.map((r) => ({ ...r }));
  }

  createRule(input: AlertRuleInput): AlertRule {
    this.validateScope(input);
    const id = input.id ?? randomUUID();
    if (this.store.data.alertRules.some((r) => r.id === id)) {
      throw new MeridianError("CONFLICT", `Alert rule '${id}' already exists`);
    }
    const now = new Date(this.nowFn()).toISOString();
    const rule = this.ruleFromInput(input, id, now, now);
    this.store.update((draft) => {
      draft.alertRules.push(rule);
    });
    this.store.flush();
    this.emitRules();
    return { ...rule };
  }

  updateRule(id: string, input: AlertRuleInput): AlertRule {
    const existing = this.store.data.alertRules.find((r) => r.id === id);
    if (!existing)
      throw new MeridianError("NOT_FOUND", `Alert rule '${id}' was not found`);
    this.validateScope(input);
    const now = new Date(this.nowFn()).toISOString();
    const rule = this.ruleFromInput(input, id, existing.createdAt, now);
    this.store.update((draft) => {
      const index = draft.alertRules.findIndex((r) => r.id === id);
      if (index < 0)
        throw new MeridianError("NOT_FOUND", `Alert rule '${id}' was not found`);
      draft.alertRules[index] = rule;
    });
    this.store.flush();
    this.emitRules();
    if (!rule.enabled) {
      // Disabling a rule resolves its active alerts.
      this.resolveActiveAlerts({ ruleId: id }, this.nowFn());
    }
    return { ...rule };
  }

  deleteRule(id: string): { deleted: true } {
    const existing = this.store.data.alertRules.find((r) => r.id === id);
    if (!existing)
      throw new MeridianError("NOT_FOUND", `Alert rule '${id}' was not found`);
    // Resolve active alerts first (they stay in history as resolved).
    this.resolveActiveAlerts({ ruleId: id }, this.nowFn());
    this.store.update((draft) => {
      draft.alertRules = draft.alertRules.filter((r) => r.id !== id);
    });
    this.store.flush();
    for (const key of [...this.tracking.keys()]) {
      if (key.startsWith(`${id}:`)) this.tracking.delete(key);
    }
    this.emitRules();
    return { deleted: true };
  }

  /** Alert history, newest first. */
  list(): AlertEvent[] {
    return this.store.data.alerts.map((a) => ({ ...a }));
  }

  acknowledge(id: string): AlertEvent {
    const existing = this.store.data.alerts.find((a) => a.id === id);
    if (!existing) throw new MeridianError("NOT_FOUND", `Alert '${id}' was not found`);
    if (existing.state === "resolved") {
      throw new MeridianError("VALIDATION", "Only an active alert can be acknowledged");
    }
    if (existing.state === "acknowledged") {
      return { ...existing };
    }
    const now = new Date(this.nowFn()).toISOString();
    let updated: AlertEvent | null = null;
    this.store.update((draft) => {
      const alert = draft.alerts.find((a) => a.id === id);
      if (!alert) throw new MeridianError("NOT_FOUND", `Alert '${id}' was not found`);
      alert.state = "acknowledged";
      alert.acknowledgedAt = now;
      updated = { ...alert };
    });
    this.store.flush();
    this.emitChanged();
    return updated ?? { ...existing };
  }

  clearResolved(): { removed: number } {
    const removed = this.store.data.alerts.filter((a) => a.state === "resolved").length;
    if (removed === 0) return { removed: 0 };
    this.store.update((draft) => {
      draft.alerts = draft.alerts.filter((a) => a.state !== "resolved");
    });
    this.store.flush();
    this.emitChanged();
    return { removed };
  }

  /** Snapshot of tracking state (diagnostics/tests). */
  getTrackingState(ruleId: string, serverId: string): AlertTrackingState | undefined {
    const found = this.tracking.get(this.trackingKey(ruleId, serverId));
    return found ? { ...found } : undefined;
  }

  /* ------------------------------------------------------------------ */
  /* Internals                                                           */
  /* ------------------------------------------------------------------ */

  private trackingKey(ruleId: string, serverId: string): string {
    return `${ruleId}:${serverId}`;
  }

  private seedTrackingFromStore(): void {
    const state = this.store.data;
    for (const alert of state.alerts) {
      const key = this.trackingKey(alert.ruleId, alert.serverId);
      if (alert.state !== "resolved") {
        const startedMs = Date.parse(alert.startedAt);
        this.tracking.set(key, {
          conditionSince: Number.isFinite(startedMs) ? startedMs : null,
          activeAlertId: alert.id,
          lastResolvedAt: null,
        });
      } else if (alert.resolvedAt) {
        const resolvedMs = Date.parse(alert.resolvedAt);
        if (Number.isFinite(resolvedMs)) {
          const current = this.tracking.get(key) ?? createAlertTrackingState();
          if (current.lastResolvedAt === null || resolvedMs > current.lastResolvedAt) {
            this.tracking.set(key, { ...current, lastResolvedAt: resolvedMs });
          }
        }
      }
    }
  }

  private ruleFromInput(
    input: AlertRuleInput,
    id: string,
    createdAt: string,
    updatedAt: string,
  ): AlertRule {
    return {
      id,
      name: input.name,
      metric: input.metric,
      operator: input.operator,
      threshold: input.threshold,
      durationSeconds: input.durationSeconds,
      scope: input.scope,
      ...(input.scope !== "all" && input.scopeId !== undefined
        ? { scopeId: input.scopeId }
        : {}),
      severity: input.severity,
      cooldownSeconds: input.cooldownSeconds,
      enabled: input.enabled,
      ...(input.containerName !== undefined
        ? { containerName: input.containerName }
        : {}),
      ...(input.metric === "custom" && input.customMetricLabel !== undefined
        ? { customMetricLabel: input.customMetricLabel }
        : {}),
      createdAt,
      updatedAt,
    };
  }

  private validateScope(input: AlertRuleInput): void {
    if (input.scope === "all") return;
    if (input.scopeId === undefined || input.scopeId.length === 0) {
      throw new MeridianError(
        "VALIDATION",
        `scopeId is required when scope is '${input.scope}'`,
      );
    }
    if (input.scope === "server") {
      if (!this.store.data.servers.some((s) => s.id === input.scopeId)) {
        throw new MeridianError("NOT_FOUND", `Server '${input.scopeId}' was not found`);
      }
    } else {
      if (!this.store.data.groups.some((g) => g.id === input.scopeId)) {
        throw new MeridianError("NOT_FOUND", `Group '${input.scopeId}' was not found`);
      }
    }
  }

  private resolveAlertById(alertId: string, nowMs: number): void {
    const existing = this.store.data.alerts.find((a) => a.id === alertId);
    if (!existing || existing.state === "resolved") return;
    const resolvedAt = new Date(nowMs).toISOString();
    this.store.update((draft) => {
      const alert = draft.alerts.find((a) => a.id === alertId);
      if (alert) {
        alert.state = "resolved";
        alert.resolvedAt = resolvedAt;
      }
    });
    this.store.flush();
    this.maybeNotify({
      title: `Alert resolved: ${existing.message}`,
      body: existing.message,
      severity: existing.severity,
      kind: "alert-resolved",
      alertId: existing.id,
      serverId: existing.serverId,
    });
    this.emitChanged();
  }

  private resolveActiveAlerts(
    filter: { ruleId?: string; serverId?: string },
    nowMs: number,
  ): AlertEvent[] {
    const matches = this.store.data.alerts.filter(
      (a) =>
        a.state !== "resolved" &&
        (filter.ruleId === undefined || a.ruleId === filter.ruleId) &&
        (filter.serverId === undefined || a.serverId === filter.serverId),
    );
    if (matches.length === 0) return [];
    const resolvedAt = new Date(nowMs).toISOString();
    const ids = new Set(matches.map((a) => a.id));
    this.store.update((draft) => {
      for (const alert of draft.alerts) {
        if (ids.has(alert.id)) {
          alert.state = "resolved";
          alert.resolvedAt = resolvedAt;
        }
      }
    });
    this.store.flush();
    for (const alert of matches) {
      const key = this.trackingKey(alert.ruleId, alert.serverId);
      this.tracking.set(key, {
        conditionSince: null,
        activeAlertId: null,
        lastResolvedAt: nowMs,
      });
      this.maybeNotify({
        title: `Alert resolved: ${alert.message}`,
        body: alert.message,
        severity: alert.severity,
        kind: "alert-resolved",
        alertId: alert.id,
        serverId: alert.serverId,
      });
    }
    this.emitChanged();
    return matches.map((a) => ({ ...a, state: "resolved" as const, resolvedAt }));
  }

  private maybeNotify(notification: AlertNotification): void {
    const settings = this.store.data.settings.notifications;
    if (!settings.desktop) return;
    // T10d M4: fired alerts follow `alerts`; resolutions follow the
    // additive `alertResolved` toggle (default off). Legacy configs that
    // predate the toggle (undefined) keep the old behaviour of notifying
    // only critical resolutions.
    if (notification.kind === "alert-resolved") {
      const resolvedEnabled =
        settings.alertResolved === undefined
          ? notification.severity === "critical" && settings.alerts
          : settings.alertResolved && settings.alerts;
      if (!resolvedEnabled) return;
    } else if (!settings.alerts) {
      return;
    }
    if (!this.notifyFn) return;
    try {
      this.notifyFn(notification);
    } catch (error) {
      this.logger?.warn("Alert notification failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private emitRules(): void {
    if (this.disposed) return;
    this.emit({ type: "alerts:rules", rules: this.listRules() });
  }

  private emitChanged(): void {
    if (this.disposed) return;
    const alerts = this.list();
    this.emit({
      type: "alerts:changed",
      alerts,
      activeCount: alerts.filter((a) => a.state !== "resolved").length,
    });
  }
}
