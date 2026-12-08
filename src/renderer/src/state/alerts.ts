import { create } from "zustand";
import type { AlertRuleInput } from "@shared/schemas";
import type { AlertEvent, AlertRule } from "@shared/types";
import { api, toMeridianError } from "../api/client";
import { isActiveAlert, ruleToInput } from "../lib/alerts";
import { useUiStore } from "./ui";

/**
 * Alerts store: rules + alert history, loaded at app start and kept live
 * via `alerts:rules` / `alerts:changed` events (see state/events.ts).
 * Actions track per-id busy state and surface errors in `error` plus an
 * error toast (matching state/metrics.ts).
 */

interface AlertsState {
  rules: AlertRule[];
  alerts: AlertEvent[];
  activeCount: number;
  loading: boolean;
  /** True once the initial load has completed (events before this are silent). */
  loaded: boolean;
  error: string | null;
  /** Busy flags keyed by rule/alert id, plus "create"/"clearResolved"/"suggested". */
  busy: Record<string, boolean>;

  load: () => Promise<void>;
  applyRules: (rules: AlertRule[]) => void;
  /**
   * Replace alerts from an `alerts:changed` event. Returns alerts that
   * newly appeared (active, previously unseen) so the caller can toast —
   * empty on the initial load.
   */
  applyAlertsChanged: (alerts: AlertEvent[], activeCount: number) => AlertEvent[];
  createRule: (input: AlertRuleInput) => Promise<boolean>;
  updateRule: (id: string, input: AlertRuleInput) => Promise<boolean>;
  setRuleEnabled: (rule: AlertRule, enabled: boolean) => Promise<boolean>;
  deleteRule: (id: string) => Promise<boolean>;
  acknowledge: (id: string) => Promise<boolean>;
  acknowledgeAllActive: () => Promise<boolean>;
  clearResolved: () => Promise<boolean>;
}

function countActive(alerts: AlertEvent[]): number {
  return alerts.filter(isActiveAlert).length;
}

function fail(actionTitle: string, error: unknown): boolean {
  const err = toMeridianError(error);
  useUiStore.getState().pushToast({
    kind: "error",
    title: actionTitle,
    message: err.message,
  });
  return false;
}

export const useAlertsStore = create<AlertsState>((set, get) => ({
  rules: [],
  alerts: [],
  activeCount: 0,
  loading: false,
  loaded: false,
  error: null,
  busy: {},

  async load() {
    if (get().loading) return;
    set({ loading: true });
    try {
      const [rules, alerts] = await Promise.all([
        api.listAlertRules(),
        api.listAlerts(),
      ]);
      set({
        rules,
        alerts,
        activeCount: countActive(alerts),
        loading: false,
        loaded: true,
        error: null,
      });
    } catch (error) {
      const err = toMeridianError(error);
      set({ loading: false, error: err.message });
      // Keep `loaded` false so an event arriving later can still seed
      // state silently and a later visit can retry the load.
    }
  },

  applyRules(rules) {
    set({ rules });
  },

  applyAlertsChanged(alerts, activeCount) {
    const wasLoaded = get().loaded;
    const seen = new Set(get().alerts.map((a) => a.id));
    const fresh = wasLoaded
      ? alerts.filter((a) => !seen.has(a.id) && isActiveAlert(a))
      : [];
    set({ alerts, activeCount, loaded: true });
    return fresh;
  },

  async createRule(input) {
    set((s) => ({ busy: { ...s.busy, create: true }, error: null }));
    try {
      const rule = await api.createAlertRule(input);
      set((s) => ({
        rules: [...s.rules.filter((r) => r.id !== rule.id), rule],
        busy: { ...s.busy, create: false },
      }));
      return true;
    } catch (error) {
      set((s) => ({
        busy: { ...s.busy, create: false },
        error: toMeridianError(error).message,
      }));
      return fail("Couldn't create rule", error);
    }
  },

  async updateRule(id, input) {
    set((s) => ({ busy: { ...s.busy, [id]: true }, error: null }));
    try {
      const rule = await api.updateAlertRule(id, input);
      set((s) => ({
        rules: s.rules.map((r) => (r.id === rule.id ? rule : r)),
        busy: { ...s.busy, [id]: false },
      }));
      return true;
    } catch (error) {
      set((s) => ({
        busy: { ...s.busy, [id]: false },
        error: toMeridianError(error).message,
      }));
      return fail("Couldn't update rule", error);
    }
  },

  async setRuleEnabled(rule, enabled) {
    return get().updateRule(rule.id, { ...ruleToInput(rule), enabled });
  },

  async deleteRule(id) {
    set((s) => ({ busy: { ...s.busy, [id]: true }, error: null }));
    try {
      await api.deleteAlertRule(id);
      set((s) => ({
        rules: s.rules.filter((r) => r.id !== id),
        busy: { ...s.busy, [id]: false },
      }));
      return true;
    } catch (error) {
      set((s) => ({
        busy: { ...s.busy, [id]: false },
        error: toMeridianError(error).message,
      }));
      return fail("Couldn't delete rule", error);
    }
  },

  async acknowledge(id) {
    set((s) => ({ busy: { ...s.busy, [id]: true }, error: null }));
    try {
      const updated = await api.acknowledgeAlert(id);
      set((s) => ({
        alerts: s.alerts.map((a) => (a.id === updated.id ? updated : a)),
        busy: { ...s.busy, [id]: false },
      }));
      return true;
    } catch (error) {
      set((s) => ({
        busy: { ...s.busy, [id]: false },
        error: toMeridianError(error).message,
      }));
      return fail("Couldn't acknowledge alert", error);
    }
  },

  async acknowledgeAllActive() {
    const targets = get().alerts.filter(
      (a) => isActiveAlert(a) && !a.acknowledgedAt && a.state !== "acknowledged",
    );
    if (targets.length === 0) return true;
    set((s) => ({
      busy: {
        ...s.busy,
        acknowledgeAll: true,
        ...Object.fromEntries(targets.map((a) => [a.id, true])),
      },
      error: null,
    }));
    try {
      const updated = await Promise.all(targets.map((a) => api.acknowledgeAlert(a.id)));
      const byId = new Map(updated.map((a) => [a.id, a]));
      set((s) => ({
        alerts: s.alerts.map((a) => byId.get(a.id) ?? a),
        busy: { ...s.busy, acknowledgeAll: false },
      }));
      return true;
    } catch (error) {
      set((s) => ({
        busy: { ...s.busy, acknowledgeAll: false },
        error: toMeridianError(error).message,
      }));
      return fail("Couldn't acknowledge alerts", error);
    } finally {
      set((s) => {
        const busy = { ...s.busy };
        for (const a of targets) delete busy[a.id];
        return { busy };
      });
    }
  },

  async clearResolved() {
    set((s) => ({ busy: { ...s.busy, clearResolved: true }, error: null }));
    try {
      const { removed } = await api.clearResolvedAlerts();
      set((s) => ({
        alerts: s.alerts.filter((a) => isActiveAlert(a)),
        busy: { ...s.busy, clearResolved: false },
      }));
      void removed;
      return true;
    } catch (error) {
      set((s) => ({
        busy: { ...s.busy, clearResolved: false },
        error: toMeridianError(error).message,
      }));
      return fail("Couldn't clear resolved alerts", error);
    }
  },
}));

/** Convenience non-hook access for selectors outside React. */
export function activeAlertsForServer(
  alerts: readonly AlertEvent[],
  serverId: string,
): AlertEvent[] {
  return alerts.filter((a) => a.serverId === serverId && isActiveAlert(a));
}
