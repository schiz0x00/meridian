/**
 * App-lock store (T8d). Fed by `lock:state` events and the bootstrap's
 * redacted snapshot; loaded before anything else at app start.
 *
 * When the lock engages, every store that holds server data is cleared so no
 * server names, counts or page content can remain in the renderer while the
 * lock screen is shown. The lock screen itself is rendered by App.tsx purely
 * from `status.locked`.
 */
import { create } from "zustand";
import type { LockStatus, LockUnlockResult } from "@shared/types";
import { api, registerLockedHandler } from "../api/client";
import { shouldReportActivity } from "../lib/security";
import { useAlertsStore } from "./alerts";
import { useAppStore } from "./app";
import { useAssistantStore } from "./assistant";
import { useContainersStore } from "./containers";
import { useDiscoveryStore } from "./discovery";
import { useFilesStore } from "./files";
import { useMetricsStore } from "./metrics";
import { useScriptsStore } from "./scripts";
import { useTerminalStore } from "./terminal";
import { useTunnelsStore } from "./tunnels";
import { useUiStore } from "./ui";

/** Clear every store that holds server-derived data (lock engagement). */
export function clearServerDataStores(): void {
  const app = useAppStore.getState();
  const snapshot = app.snapshot;
  if (snapshot) {
    useAppStore.setState({
      snapshot: {
        ...snapshot,
        servers: [],
        groups: [],
        keys: [],
        alertRules: [],
        tunnels: [],
        snippets: [],
        knownHosts: [],
        assistant: { providers: [], conversationCount: 0 },
      },
    });
  }
  useMetricsStore.setState({
    runtimeById: {},
    historyById: {},
    historyLoadedById: {},
    error: null,
  });
  useAlertsStore.setState({
    rules: [],
    alerts: [],
    activeCount: 0,
    loaded: false,
    error: null,
    busy: {},
  });
  useFilesStore.setState({
    browsers: {},
    editor: null,
    transfers: [],
    speedById: {},
    transfersSeeded: false,
  });
  useTerminalStore.setState({ tabs: [], panes: {}, activeTabId: null });
  // Feature stores that hold server-derived data (snippets and run output,
  // tunnels, container listings, discovery results) go back to their
  // initial state; they reload after unlock.
  useScriptsStore.setState(useScriptsStore.getInitialState(), true);
  useTunnelsStore.setState(useTunnelsStore.getInitialState(), true);
  useContainersStore.setState(useContainersStore.getInitialState(), true);
  useDiscoveryStore.setState(useDiscoveryStore.getInitialState(), true);
  // Conversations and provider names are server-adjacent data too.
  useAssistantStore.setState(useAssistantStore.getInitialState(), true);
  useUiStore.setState({
    toasts: [],
    paletteOpen: false,
    confirmRequest: null,
    drawer: null,
    modal: null,
    recentServers: [],
    pendingEditServerId: null,
  });
}

interface LockState {
  status: LockStatus | null;
  /** True once the initial status has been loaded (status or bootstrap). */
  loaded: boolean;
  /** Epoch-ms deadline of the current unlock lockout (0 when none). */
  retryUntil: number;
  lastActivityReportedAt: number;

  applyStatus: (status: LockStatus) => void;
  /** Central LOCKED: handler entry point (api/client.ts). */
  enterLocked: () => void;
  loadInitial: () => Promise<LockStatus | null>;
  refreshStatus: () => Promise<LockStatus | null>;
  unlock: (passcode: string) => Promise<LockUnlockResult>;
  lockNow: () => Promise<LockStatus | null>;
  reportActivity: () => void;
}

export const useLockStore = create<LockState>((set, get) => ({
  status: null,
  loaded: false,
  retryUntil: 0,
  lastActivityReportedAt: 0,

  applyStatus(status) {
    const wasLocked = get().status?.locked ?? false;
    set({
      status,
      loaded: true,
      retryUntil: status.retryAfterMs > 0 ? Date.now() + status.retryAfterMs : 0,
      lastActivityReportedAt: status.locked ? 0 : get().lastActivityReportedAt,
    });
    if (status.locked && !wasLocked) {
      clearServerDataStores();
    }
  },

  enterLocked() {
    const current = get().status;
    if (current?.locked) return;
    get().applyStatus({
      enabled: current?.enabled ?? true,
      locked: true,
      retryAfterMs: current?.retryAfterMs ?? 0,
      autoLockMinutes: current?.autoLockMinutes ?? 0,
      lockOnMinimize: current?.lockOnMinimize ?? false,
    });
  },

  async loadInitial() {
    try {
      const status = await api.lockStatus();
      get().applyStatus(status);
      return status;
    } catch {
      // Bootstrap (allowed while locked) carries the lock status when the
      // snapshot is redacted; App.tsx applies it. Mark loaded either way so
      // the shell does not wait forever on a broken lock channel.
      set({ loaded: true });
      return null;
    }
  },

  async refreshStatus() {
    try {
      const status = await api.lockStatus();
      get().applyStatus(status);
      return status;
    } catch {
      return null;
    }
  },

  async unlock(passcode) {
    const result = await api.lockUnlock(passcode);
    if (result.ok) {
      // The backend also emits lock:state; apply our best-known status now
      // so the transition to unlocked is immediate.
      const current = get().status;
      if (current) {
        get().applyStatus({ ...current, locked: false, retryAfterMs: 0 });
      }
      set({ retryUntil: 0, lastActivityReportedAt: 0 });
    } else if (result.retryAfterMs && result.retryAfterMs > 0) {
      set({ retryUntil: Date.now() + result.retryAfterMs });
      const current = get().status;
      if (current) {
        get().applyStatus({ ...current, retryAfterMs: result.retryAfterMs });
      }
    }
    return result;
  },

  async lockNow() {
    const status = await api.lockNow();
    get().applyStatus(status);
    return status;
  },

  reportActivity() {
    const state = get();
    const status = state.status;
    if (!status?.enabled || status.locked) return;
    const now = Date.now();
    if (!shouldReportActivity(state.lastActivityReportedAt, now)) return;
    set({ lastActivityReportedAt: now });
    void api.lockActivity().catch(() => undefined);
  },
}));

// Central LOCKED: handling — any gated API rejection flips the UI to the
// lock screen (registered once, at module load).
registerLockedHandler(() => {
  useLockStore.getState().enterLocked();
});

/** Convenience selector: is the app currently locked? */
export function isLockLoadedAndLocked(): boolean {
  const { status, loaded } = useLockStore.getState();
  return loaded && Boolean(status?.locked);
}
