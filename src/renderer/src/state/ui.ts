import { create } from "zustand";
import type { ReactNode } from "react";
import type { MonitoringState, ToastKind } from "@shared/types";
import { navigate, type Route } from "../lib/router";

/* -------------------------------------------------------------------------- */
/* Toasts                                                                      */
/* -------------------------------------------------------------------------- */

export interface Toast {
  id: string;
  kind: ToastKind;
  title: string;
  message?: string;
  durationMs?: number;
}

export interface ToastInput {
  kind: ToastKind;
  title: string;
  message?: string;
  durationMs?: number;
}

/* -------------------------------------------------------------------------- */
/* Confirm                                                                     */
/* -------------------------------------------------------------------------- */

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
}

export interface ConfirmRequest extends ConfirmOptions {
  resolve: (ok: boolean) => void;
}

/* -------------------------------------------------------------------------- */
/* Drawer / Modal                                                              */
/* -------------------------------------------------------------------------- */

export interface DrawerState {
  title?: string;
  body?: ReactNode;
  /** px width; default 420 */
  width?: number;
}

export interface ModalState {
  title?: string;
  body?: ReactNode;
  /** px width; default 480 */
  width?: number;
}

/* -------------------------------------------------------------------------- */
/* Store                                                                       */
/* -------------------------------------------------------------------------- */

const SIDEBAR_KEY = "meridian.sidebarCollapsed";
/** How many toasts the stack shows before collapsing the rest. */
export const MAX_VISIBLE_TOASTS = 3;

function readSidebar(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_KEY) === "1";
  } catch {
    return false;
  }
}

let toastSeq = 0;

interface UiState {
  route: Route;
  sidebarCollapsed: boolean;
  paletteOpen: boolean;
  shortcutsOpen: boolean;
  toasts: Toast[];
  confirmRequest: ConfirmRequest | null;
  drawer: DrawerState | null;
  modal: ModalState | null;
  monitoring: MonitoringState | null;
  /** server id whose edit form should open when the Servers page mounts */
  pendingEditServerId: string | null;
  /** snippet id to select when the Scripts page mounts (command palette) */
  pendingSnippetId: string | null;
  /** server id preselected when the Tunnels page opens a new-tunnel form */
  pendingTunnelServerId: string | null;
  /** server id to scope a new assistant conversation to when Assistant mounts */
  pendingAssistantServerId: string | null;
  /** non-null to open a fresh assistant conversation on next Assistant mount */
  pendingNewAssistant: boolean;
  /** recent server ids for pickers (terminal/files/etc.) */
  recentServers: string[];

  navigate: (route: Route) => void;
  setRoute: (route: Route) => void;
  toggleSidebar: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  openPalette: () => void;
  closePalette: () => void;
  togglePalette: () => void;
  openShortcuts: () => void;
  closeShortcuts: () => void;

  pushToast: (toast: ToastInput) => string;
  dismissToast: (id: string) => void;

  requestConfirm: (options: ConfirmOptions) => Promise<boolean>;
  resolveConfirm: (ok: boolean) => void;

  openDrawer: (drawer: DrawerState) => void;
  closeDrawer: () => void;
  openModal: (modal: ModalState) => void;
  closeModal: () => void;

  setMonitoring: (monitoring: MonitoringState) => void;
  requestEditServer: (id: string) => void;
  clearPendingEditServer: () => void;
  requestSelectSnippet: (id: string) => void;
  clearPendingSnippet: () => void;
  requestNewTunnelForServer: (id: string) => void;
  clearPendingTunnelServer: () => void;
  requestAssistantForServer: (serverId: string) => void;
  requestNewAssistant: () => void;
  clearPendingAssistant: () => void;
  pushRecentServer: (id: string) => void;
}

export const useUiStore = create<UiState>((set, get) => ({
  route: { name: "overview" },
  sidebarCollapsed: readSidebar(),
  paletteOpen: false,
  shortcutsOpen: false,
  toasts: [],
  confirmRequest: null,
  drawer: null,
  modal: null,
  monitoring: null,
  pendingEditServerId: null,
  pendingSnippetId: null,
  pendingTunnelServerId: null,
  pendingAssistantServerId: null,
  pendingNewAssistant: false,
  recentServers: [],

  navigate(route) {
    navigate(route);
    set({ route });
  },

  setRoute(route) {
    set({ route });
  },

  toggleSidebar() {
    const next = !get().sidebarCollapsed;
    set({ sidebarCollapsed: next });
    try {
      window.localStorage.setItem(SIDEBAR_KEY, next ? "1" : "0");
    } catch {
      // ignore
    }
  },

  setSidebarCollapsed(collapsed) {
    set({ sidebarCollapsed: collapsed });
    try {
      window.localStorage.setItem(SIDEBAR_KEY, collapsed ? "1" : "0");
    } catch {
      // ignore
    }
  },

  openPalette() {
    set({ paletteOpen: true });
  },
  closePalette() {
    set({ paletteOpen: false });
  },
  togglePalette() {
    set({ paletteOpen: !get().paletteOpen });
  },
  openShortcuts() {
    set({ shortcutsOpen: true });
  },
  closeShortcuts() {
    set({ shortcutsOpen: false });
  },

  pushToast(toast) {
    const id = `toast-${++toastSeq}`;
    const next: Toast = { id, ...toast };
    set((state) => ({
      // The store keeps every toast; the Toasts stack shows only the
      // most recent MAX_TOASTS and collapses the rest into "+N more"
      // (T11b), so older errors are never silently dropped.
      toasts: [...state.toasts, next],
    }));
    return id;
  },

  dismissToast(id) {
    set((state) => ({ toasts: state.toasts.filter((t) => t.id !== id) }));
  },

  requestConfirm(options) {
    return new Promise<boolean>((resolve) => {
      // Resolve any in-flight request as cancelled before replacing it.
      const existing = get().confirmRequest;
      existing?.resolve(false);
      set({ confirmRequest: { ...options, resolve } });
    });
  },

  resolveConfirm(ok) {
    const req = get().confirmRequest;
    if (!req) return;
    req.resolve(ok);
    set({ confirmRequest: null });
  },

  openDrawer(drawer) {
    set({ drawer });
  },
  closeDrawer() {
    set({ drawer: null });
  },
  openModal(modal) {
    set({ modal });
  },
  closeModal() {
    set({ modal: null });
  },

  setMonitoring(monitoring) {
    set({ monitoring });
  },

  requestEditServer(id) {
    set({ pendingEditServerId: id });
    navigate({ name: "servers" });
  },

  clearPendingEditServer() {
    set({ pendingEditServerId: null });
  },

  requestSelectSnippet(id) {
    set({ pendingSnippetId: id });
    navigate({ name: "scripts" });
  },

  clearPendingSnippet() {
    set({ pendingSnippetId: null });
  },

  requestNewTunnelForServer(id) {
    set({ pendingTunnelServerId: id });
    navigate({ name: "tunnels" });
  },

  clearPendingTunnelServer() {
    set({ pendingTunnelServerId: null });
  },

  requestAssistantForServer(serverId) {
    set({ pendingAssistantServerId: serverId, pendingNewAssistant: true });
    navigate({ name: "assistant" });
  },

  requestNewAssistant() {
    set({ pendingAssistantServerId: null, pendingNewAssistant: true });
    navigate({ name: "assistant" });
  },

  clearPendingAssistant() {
    set({ pendingAssistantServerId: null, pendingNewAssistant: false });
  },

  pushRecentServer(id) {
    set((state) => ({
      recentServers: [id, ...state.recentServers.filter((x) => x !== id)].slice(0, 8),
    }));
  },
}));

/* Convenience non-hook access. */
export const ui = {
  pushToast: (toast: ToastInput): string => useUiStore.getState().pushToast(toast),
  requestConfirm: (options: ConfirmOptions): Promise<boolean> =>
    useUiStore.getState().requestConfirm(options),
};
