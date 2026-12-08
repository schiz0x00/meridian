import { create } from "zustand";
import type {
  MetricHistoryPoint,
  MonitoringState,
  ServerRuntimeSnapshot,
} from "@shared/types";
import { api, toMeridianError } from "../api/client";
import { appendHistoryPoint, mergeHistory } from "../lib/fleet";
import { useAppStore } from "./app";
import { useUiStore } from "./ui";

const DEFAULT_HISTORY_CAP = 720;

function historyCap(): number {
  return (
    useAppStore.getState().snapshot?.settings.monitoring.historyPoints ??
    DEFAULT_HISTORY_CAP
  );
}

interface MetricsState {
  runtimeById: Record<string, ServerRuntimeSnapshot>;
  historyById: Record<string, MetricHistoryPoint[]>;
  historyLoadedById: Record<string, boolean>;
  monitoring: MonitoringState | null;
  loading: boolean;
  error: string | null;
  refreshingAll: boolean;
  refreshingById: Record<string, boolean>;
  pausedBusy: boolean;

  loadSnapshot: (validIds?: string[]) => Promise<void>;
  applyUpdate: (
    runtime: ServerRuntimeSnapshot,
    point: MetricHistoryPoint | null,
  ) => void;
  ensureHistory: (serverId: string) => Promise<void>;
  refresh: (serverId?: string) => Promise<boolean>;
  setPaused: (paused: boolean) => Promise<boolean>;
  applyMonitoring: (state: MonitoringState) => void;
  prune: (validIds: string[]) => void;
}

export const useMetricsStore = create<MetricsState>((set, get) => ({
  runtimeById: {},
  historyById: {},
  historyLoadedById: {},
  monitoring: null,
  loading: false,
  error: null,
  refreshingAll: false,
  refreshingById: {},
  pausedBusy: false,

  async loadSnapshot(validIds) {
    set({ loading: true });
    try {
      const runtimes = await api.metricsSnapshot();
      const ids =
        validIds ?? useAppStore.getState().snapshot?.servers.map((s) => s.id) ?? null;
      set((state) => {
        const runtimeById: Record<string, ServerRuntimeSnapshot> = {};
        for (const r of runtimes) {
          if (ids && !ids.includes(r.serverId)) continue;
          runtimeById[r.serverId] = r;
        }
        // Drop state for servers that no longer exist.
        const historyById: Record<string, MetricHistoryPoint[]> = {};
        const historyLoadedById: Record<string, boolean> = {};
        for (const id of Object.keys(state.historyById)) {
          if (ids && !ids.includes(id)) continue;
          historyById[id] = state.historyById[id]!;
        }
        for (const id of Object.keys(state.historyLoadedById)) {
          if (ids && !ids.includes(id)) continue;
          historyLoadedById[id] = state.historyLoadedById[id]!;
        }
        return {
          loading: false,
          error: null,
          runtimeById,
          historyById,
          historyLoadedById,
        };
      });
    } catch (error) {
      set({ loading: false, error: toMeridianError(error).message });
    }
  },

  applyUpdate(runtime, point) {
    set((state) => {
      const historyById = point
        ? {
            ...state.historyById,
            [runtime.serverId]: appendHistoryPoint(
              state.historyById[runtime.serverId] ?? [],
              point,
              historyCap(),
            ),
          }
        : state.historyById;
      return {
        runtimeById: { ...state.runtimeById, [runtime.serverId]: runtime },
        historyById,
      };
    });
  },

  async ensureHistory(serverId) {
    if (get().historyLoadedById[serverId]) return;
    // Mark optimistically to avoid duplicate in-flight loads.
    set((s) => ({
      historyLoadedById: { ...s.historyLoadedById, [serverId]: true },
    }));
    try {
      const points = await api.metricsHistory(serverId);
      set((state) => ({
        historyById: {
          ...state.historyById,
          [serverId]: mergeHistory(
            state.historyById[serverId] ?? [],
            points,
            historyCap(),
          ),
        },
      }));
    } catch {
      // Leave loaded flag cleared so a later visit can retry.
      set((s) => {
        const historyLoadedById = { ...s.historyLoadedById };
        delete historyLoadedById[serverId];
        return { historyLoadedById };
      });
    }
  },

  async refresh(serverId) {
    if (serverId) {
      set((s) => ({
        refreshingById: { ...s.refreshingById, [serverId]: true },
      }));
    } else {
      set({ refreshingAll: true });
    }
    try {
      await api.metricsRefresh(serverId);
      await get().loadSnapshot();
      return true;
    } catch (error) {
      const err = toMeridianError(error);
      useUiStore.getState().pushToast({
        kind: "error",
        title: "Couldn't refresh metrics",
        message: err.message,
      });
      return false;
    } finally {
      if (serverId) {
        set((s) => ({
          refreshingById: { ...s.refreshingById, [serverId]: false },
        }));
      } else {
        set({ refreshingAll: false });
      }
    }
  },

  async setPaused(paused) {
    set({ pausedBusy: true });
    try {
      const state = await api.metricsSetPaused(paused);
      set({ monitoring: state, pausedBusy: false });
      useUiStore.getState().setMonitoring(state);
      return true;
    } catch (error) {
      const err = toMeridianError(error);
      set({ pausedBusy: false });
      useUiStore.getState().pushToast({
        kind: "error",
        title: paused ? "Couldn't pause monitoring" : "Couldn't resume monitoring",
        message: err.message,
      });
      return false;
    }
  },

  applyMonitoring(state) {
    set({ monitoring: state });
  },

  prune(validIds) {
    const valid = new Set(validIds);
    set((state) => {
      const runtimeById: Record<string, ServerRuntimeSnapshot> = {};
      for (const [id, r] of Object.entries(state.runtimeById)) {
        if (valid.has(id)) runtimeById[id] = r;
      }
      const historyById: Record<string, MetricHistoryPoint[]> = {};
      for (const [id, h] of Object.entries(state.historyById)) {
        if (valid.has(id)) historyById[id] = h;
      }
      const historyLoadedById: Record<string, boolean> = {};
      for (const [id, v] of Object.entries(state.historyLoadedById)) {
        if (valid.has(id)) historyLoadedById[id] = v;
      }
      return { runtimeById, historyById, historyLoadedById };
    });
  },
}));
