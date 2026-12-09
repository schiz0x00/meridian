import { create } from "zustand";
import type { TunnelInput } from "@shared/schemas";
import type { TunnelSnapshot } from "@shared/types";
import { api, toMeridianError } from "../api/client";
import { trafficRates, type CounterSample, type TrafficRates } from "../lib/networking";
import { useUiStore } from "./ui";

/**
 * Tunnels store: snapshots fed by `tunnels:changed` events (see
 * state/events.ts) and loaded at app start. Per-id busy flags plus
 * per-row error messages (e.g. CONFLICT port-in-use on start).
 */

interface TunnelsState {
  tunnels: TunnelSnapshot[];
  loading: boolean;
  loaded: boolean;
  error: string | null;
  busy: Record<string, boolean>;
  /** Last start/stop error per tunnel id, shown inline on the row. */
  rowErrors: Record<string, string>;
  /** Live traffic rates per tunnel id (bytes/s), from successive counters. */
  rates: Record<string, TrafficRates>;
  counters: Record<string, CounterSample>;

  load: () => Promise<void>;
  applyChanged: (tunnels: TunnelSnapshot[], nowMs?: number) => void;
  create: (input: TunnelInput) => Promise<boolean>;
  update: (id: string, input: TunnelInput) => Promise<boolean>;
  remove: (id: string) => Promise<boolean>;
  start: (id: string) => Promise<boolean>;
  stop: (id: string) => Promise<boolean>;
  duplicate: (tunnel: TunnelSnapshot) => Promise<boolean>;
}

function fail(title: string, error: unknown): boolean {
  const err = toMeridianError(error);
  useUiStore.getState().pushToast({ kind: "error", title, message: err.message });
  return false;
}

function upsert(list: TunnelSnapshot[], next: TunnelSnapshot): TunnelSnapshot[] {
  const idx = list.findIndex((t) => t.id === next.id);
  if (idx < 0) return [...list, next];
  const copy = [...list];
  copy[idx] = next;
  return copy;
}

/** Unique "name copy" / "name copy 2" … name for duplicates. */
export function duplicateTunnelName(
  tunnel: TunnelSnapshot,
  existing: readonly TunnelSnapshot[],
): string {
  const taken = new Set(existing.map((t) => t.name.trim().toLowerCase()));
  const base = `${tunnel.name} copy`;
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${tunnel.name} copy ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export const useTunnelsStore = create<TunnelsState>((set, get) => ({
  tunnels: [],
  loading: false,
  loaded: false,
  error: null,
  busy: {},
  rowErrors: {},
  rates: {},
  counters: {},

  async load() {
    if (get().loading) return;
    set({ loading: true });
    try {
      const tunnels = await api.listTunnels();
      get().applyChanged(tunnels);
      set({ loading: false, loaded: true, error: null });
    } catch (error) {
      const err = toMeridianError(error);
      set({ loading: false, error: err.message });
    }
  },

  applyChanged(tunnels, nowMs = Date.now()) {
    const prevCounters = get().counters;
    const counters: Record<string, CounterSample> = {};
    const rates: Record<string, TrafficRates> = { ...get().rates };
    for (const t of tunnels) {
      const sample: CounterSample = {
        bytesIn: t.runtime.bytesIn,
        bytesOut: t.runtime.bytesOut,
        atMs: nowMs,
      };
      counters[t.id] = sample;
      const prev = prevCounters[t.id];
      if (prev && t.runtime.state === "running") {
        rates[t.id] = trafficRates(prev, sample);
      } else if (t.runtime.state !== "running") {
        rates[t.id] = { inPerSec: 0, outPerSec: 0 };
      }
    }
    set({ tunnels, counters, rates, loaded: true });
  },

  async create(input) {
    set((s) => ({ busy: { ...s.busy, create: true }, error: null }));
    try {
      const created = await api.createTunnel(input);
      set((s) => ({
        tunnels: upsert(s.tunnels, created),
        busy: { ...s.busy, create: false },
      }));
      return true;
    } catch (error) {
      set((s) => ({
        busy: { ...s.busy, create: false },
        error: toMeridianError(error).message,
      }));
      return fail("Couldn't create tunnel", error);
    }
  },

  async update(id, input) {
    set((s) => ({ busy: { ...s.busy, [id]: true }, error: null }));
    try {
      const updated = await api.updateTunnel(id, input);
      set((s) => ({
        tunnels: upsert(s.tunnels, updated),
        busy: { ...s.busy, [id]: false },
      }));
      return true;
    } catch (error) {
      set((s) => ({
        busy: { ...s.busy, [id]: false },
        error: toMeridianError(error).message,
      }));
      return fail("Couldn't update tunnel", error);
    }
  },

  async remove(id) {
    set((s) => ({ busy: { ...s.busy, [id]: true }, error: null }));
    try {
      await api.removeTunnel(id);
      set((s) => {
        const rowErrors = { ...s.rowErrors };
        delete rowErrors[id];
        return {
          tunnels: s.tunnels.filter((t) => t.id !== id),
          busy: { ...s.busy, [id]: false },
          rowErrors,
        };
      });
      return true;
    } catch (error) {
      set((s) => ({
        busy: { ...s.busy, [id]: false },
        error: toMeridianError(error).message,
      }));
      return fail("Couldn't delete tunnel", error);
    }
  },

  async start(id) {
    set((s) => ({
      busy: { ...s.busy, [id]: true },
      rowErrors: { ...s.rowErrors, [id]: "" },
    }));
    try {
      const started = await api.startTunnel(id);
      set((s) => {
        const rowErrors = { ...s.rowErrors };
        delete rowErrors[id];
        return {
          tunnels: upsert(s.tunnels, started),
          busy: { ...s.busy, [id]: false },
          rowErrors,
        };
      });
      return true;
    } catch (error) {
      const err = toMeridianError(error);
      set((s) => ({
        busy: { ...s.busy, [id]: false },
        rowErrors: { ...s.rowErrors, [id]: err.message },
        error: err.message,
      }));
      return fail("Couldn't start tunnel", error);
    }
  },

  async stop(id) {
    set((s) => ({ busy: { ...s.busy, [id]: true } }));
    try {
      const stopped = await api.stopTunnel(id);
      set((s) => {
        const rowErrors = { ...s.rowErrors };
        delete rowErrors[id];
        return {
          tunnels: upsert(s.tunnels, stopped),
          busy: { ...s.busy, [id]: false },
          rowErrors,
        };
      });
      return true;
    } catch (error) {
      const err = toMeridianError(error);
      set((s) => ({
        busy: { ...s.busy, [id]: false },
        rowErrors: { ...s.rowErrors, [id]: err.message },
      }));
      return fail("Couldn't stop tunnel", error);
    }
  },

  async duplicate(tunnel) {
    const input: TunnelInput = {
      name: duplicateTunnelName(tunnel, get().tunnels),
      serverId: tunnel.serverId,
      type: tunnel.type,
      bindHost: tunnel.bindHost,
      localPort: tunnel.localPort,
      remoteHost: tunnel.remoteHost,
      remotePort: tunnel.remotePort,
      autoStart: false,
    };
    return get().create(input);
  },
}));
