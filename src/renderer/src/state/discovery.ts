import { create } from "zustand";
import type { DiscoveredHost, DiscoveryInterface } from "@shared/types";
import { api, toMeridianError } from "../api/client";
import { useUiStore } from "./ui";

/**
 * Discovery store: local interfaces plus the (single) in-flight scan.
 * Results stream in via `discovery:progress` / `discovery:done` events
 * (see state/events.ts); events for a stale scanId are ignored.
 */

interface DiscoveryState {
  interfaces: DiscoveryInterface[];
  interfacesLoading: boolean;
  interfacesError: string | null;
  interfacesLoaded: boolean;

  scanId: string | null;
  scanning: boolean;
  scanned: number;
  total: number;
  results: DiscoveredHost[];
  done: boolean;
  cancelled: boolean;
  error: string | null;
  /** True while the `scan` IPC call is in flight (no scanId yet). */
  starting: boolean;
  cancelling: boolean;

  loadInterfaces: () => Promise<void>;
  startScan: (cidr: string, port: number) => Promise<boolean>;
  cancelScan: () => Promise<boolean>;
  applyProgress: (
    scanId: string,
    scanned: number,
    total: number,
    found: DiscoveredHost[],
  ) => void;
  applyDone: (scanId: string, found: DiscoveredHost[], cancelled: boolean) => void;
  resetScan: () => void;
}

function fail(title: string, error: unknown): boolean {
  const err = toMeridianError(error);
  useUiStore.getState().pushToast({ kind: "error", title, message: err.message });
  return false;
}

export const useDiscoveryStore = create<DiscoveryState>((set, get) => ({
  interfaces: [],
  interfacesLoading: false,
  interfacesError: null,
  interfacesLoaded: false,

  scanId: null,
  scanning: false,
  scanned: 0,
  total: 0,
  results: [],
  done: false,
  cancelled: false,
  error: null,
  starting: false,
  cancelling: false,

  async loadInterfaces() {
    if (get().interfacesLoading) return;
    set({ interfacesLoading: true, interfacesError: null });
    try {
      const interfaces = await api.discoveryInterfaces();
      set({ interfaces, interfacesLoading: false, interfacesLoaded: true });
    } catch (error) {
      const err = toMeridianError(error);
      set({ interfacesLoading: false, interfacesError: err.message });
    }
  },

  async startScan(cidr, port) {
    set({ starting: true, error: null, done: false, cancelled: false });
    try {
      const { scanId } = await api.discoveryScan({ cidr, port });
      set({
        starting: false,
        scanning: true,
        scanId,
        scanned: 0,
        total: 0,
        results: [],
        done: false,
        cancelled: false,
      });
      return true;
    } catch (error) {
      const err = toMeridianError(error);
      set({ starting: false, scanning: false, error: err.message });
      return fail("Couldn't start scan", error);
    }
  },

  async cancelScan() {
    const scanId = get().scanId;
    if (!scanId || get().cancelling) return false;
    set({ cancelling: true });
    try {
      await api.discoveryCancel(scanId);
      set({ cancelling: false });
      return true;
    } catch (error) {
      set({ cancelling: false, error: toMeridianError(error).message });
      return fail("Couldn't cancel scan", error);
    }
  },

  applyProgress(scanId, scanned, total, found) {
    const current = get().scanId;
    if (current !== null && current !== scanId) return;
    set({
      scanId,
      scanning: true,
      scanned,
      total,
      results: found,
      done: false,
    });
  },

  applyDone(scanId, found, cancelled) {
    const current = get().scanId;
    if (current !== null && current !== scanId) return;
    set((s) => ({
      scanning: false,
      cancelling: false,
      done: true,
      cancelled,
      results: found,
      scanned: cancelled ? s.scanned : Math.max(s.scanned, s.total),
    }));
  },

  resetScan() {
    set({
      scanId: null,
      scanning: false,
      scanned: 0,
      total: 0,
      results: [],
      done: false,
      cancelled: false,
      error: null,
      starting: false,
      cancelling: false,
    });
  },
}));
