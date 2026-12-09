import { create } from "zustand";
import type {
  AlertRule,
  BootstrapSnapshot,
  Group,
  KeyMeta,
  KnownHostSnapshot,
  ProxySnapshot,
  ServerSnapshot,
  Settings,
} from "@shared/types";
import type { SettingsPatch } from "@shared/schemas";
import { api, toMeridianError } from "../api/client";
import { applyDocumentSettings } from "../lib/theme";
import { useUiStore } from "./ui";

export type AppStatus = "loading" | "ready" | "error";

interface AppState {
  status: AppStatus;
  snapshot: BootstrapSnapshot | null;
  error: string | null;
  refresh: () => Promise<BootstrapSnapshot | null>;
  updateSettings: (patch: SettingsPatch) => Promise<boolean>;
  applySettings: (settings: Settings) => void;
  applyServers: (servers: ServerSnapshot[]) => void;
  applyGroups: (groups: Group[]) => void;
  applyKeys: (keys: KeyMeta[]) => void;
  applyKnownHosts: (knownHosts: KnownHostSnapshot[]) => void;
  applyProxies: (proxies: ProxySnapshot[]) => void;
  applyAlertRules: (rules: AlertRule[]) => void;
  setSnapshot: (snapshot: BootstrapSnapshot) => void;
}

/** Deep-merge a SettingsPatch onto Settings (mirrors main-process merge). */
export function mergeSettings(settings: Settings, patch: SettingsPatch): Settings {
  return {
    ...settings,
    ...patch,
    terminal: { ...settings.terminal, ...(patch.terminal ?? {}) },
    monitoring: { ...settings.monitoring, ...(patch.monitoring ?? {}) },
    notifications: { ...settings.notifications, ...(patch.notifications ?? {}) },
    security: { ...settings.security, ...(patch.security ?? {}) },
    network: { ...settings.network, ...(patch.network ?? {}) },
    assistant: { ...settings.assistant, ...(patch.assistant ?? {}) },
    tray: {
      showIcon: patch.tray?.showIcon ?? settings.tray?.showIcon ?? false,
      keepRunningInTray:
        patch.tray?.keepRunningInTray ?? settings.tray?.keepRunningInTray ?? false,
    },
  };
}

export const useAppStore = create<AppState>((set, get) => ({
  status: "loading",
  snapshot: null,
  error: null,

  async refresh() {
    const isFirst = get().snapshot === null;
    if (isFirst) set({ status: "loading", error: null });
    try {
      const snapshot = await api.bootstrap();
      set({ status: "ready", snapshot, error: null });
      applyDocumentSettings(snapshot.settings);
      return snapshot;
    } catch (error) {
      const err = toMeridianError(error);
      set({ status: "error", error: err.message });
      if (!isFirst) {
        useUiStore.getState().pushToast({
          kind: "error",
          title: "Couldn't refresh",
          message: err.message,
        });
      }
      return null;
    }
  },

  async updateSettings(patch: SettingsPatch) {
    const current = get().snapshot;
    if (!current) return false;
    const previousSettings = current.settings;
    const optimistic = mergeSettings(previousSettings, patch);

    // Optimistic update.
    set({ snapshot: { ...current, settings: optimistic } });
    applyDocumentSettings(optimistic);

    try {
      const settings = await api.updateSettings(patch);
      const latest = get().snapshot;
      if (latest) set({ snapshot: { ...latest, settings } });
      applyDocumentSettings(settings);
      return true;
    } catch (error) {
      const err = toMeridianError(error);
      // Rollback.
      const latest = get().snapshot;
      if (latest) set({ snapshot: { ...latest, settings: previousSettings } });
      applyDocumentSettings(previousSettings);
      useUiStore.getState().pushToast({
        kind: "error",
        title: "Couldn't save settings",
        message: err.message,
      });
      return false;
    }
  },

  applySettings(settings: Settings) {
    const current = get().snapshot;
    if (current) set({ snapshot: { ...current, settings } });
    applyDocumentSettings(settings);
  },

  applyServers(servers: ServerSnapshot[]) {
    const current = get().snapshot;
    if (current) set({ snapshot: { ...current, servers } });
  },

  applyGroups(groups: Group[]) {
    const current = get().snapshot;
    if (current) set({ snapshot: { ...current, groups } });
  },

  applyKeys(keys: KeyMeta[]) {
    const current = get().snapshot;
    if (current) set({ snapshot: { ...current, keys } });
  },

  applyKnownHosts(knownHosts: KnownHostSnapshot[]) {
    const current = get().snapshot;
    if (current) set({ snapshot: { ...current, knownHosts } });
  },

  applyProxies(proxies: ProxySnapshot[]) {
    const current = get().snapshot;
    if (current) set({ snapshot: { ...current, proxyProfiles: proxies } });
  },

  applyAlertRules(rules: AlertRule[]) {
    const current = get().snapshot;
    if (current) set({ snapshot: { ...current, alertRules: rules } });
  },

  setSnapshot(snapshot: BootstrapSnapshot) {
    set({ status: "ready", snapshot, error: null });
    applyDocumentSettings(snapshot.settings);
  },
}));
