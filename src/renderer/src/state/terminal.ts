import { create } from "zustand";
import {
  collectPaneIds,
  type LayoutNode,
  type StickyModifiers,
} from "../lib/terminal-pure";

/** Lifecycle of the backend session shown in a pane. */
export type PaneStatus = "connecting" | "open" | "closed" | "error";

export interface PaneState {
  id: string;
  serverId: string;
  serverName: string;
  /** De-duplicated display title (server name, with counter for duplicates). */
  title: string;
  /** Backend session id once `terminal.open` resolves; null while connecting. */
  sessionId: string | null;
  status: PaneStatus;
  cols: number;
  rows: number;
  /** Output arrived while this pane was not visible (background tab). */
  unread: boolean;
  /** Per-pane font-size override; null = follow settings. */
  fontSizeOverride: number | null;
  /** Open failure (status "error" before a session existed). */
  errorCode?: string;
  errorMessage?: string;
  /** Ended-session details (from `terminal:exit`). */
  exitReason?: "closed" | "disconnected" | "error";
  exitMessage?: string;
  exitCode?: number;
}

export interface TabState {
  id: string;
  layout: LayoutNode;
  focusedPaneId: string;
  /** Typing goes to every open pane in this tab. */
  broadcast: boolean;
}

interface TerminalStore {
  tabs: TabState[];
  activeTabId: string | null;
  panes: Record<string, PaneState>;
  stickyCtrl: boolean;
  stickyAlt: boolean;
  quickKeysVisible: boolean;

  setActiveTab: (tabId: string) => void;
  addTab: (tab: TabState, panes: PaneState[]) => void;
  removeTab: (tabId: string) => void;
  updateTab: (tabId: string, patch: Partial<TabState>) => void;
  setTabLayout: (tabId: string, layout: LayoutNode) => void;
  setFocusedPane: (tabId: string, paneId: string) => void;
  setBroadcast: (tabId: string, broadcast: boolean) => void;
  addPane: (pane: PaneState) => void;
  updatePane: (paneId: string, patch: Partial<PaneState>) => void;
  removePanes: (paneIds: string[]) => void;
  setSticky: (sticky: Partial<StickyModifiers>) => void;
  clearSticky: () => void;
  setQuickKeysVisible: (visible: boolean) => void;
}

export const useTerminalStore = create<TerminalStore>((set) => ({
  tabs: [],
  activeTabId: null,
  panes: {},
  stickyCtrl: false,
  stickyAlt: false,
  quickKeysVisible: true,

  setActiveTab(tabId) {
    set((state) => {
      const tab = state.tabs.find((t) => t.id === tabId);
      if (!tab) return state;
      const panes = { ...state.panes };
      for (const paneId of collectPaneIds(tab.layout)) {
        const pane = panes[paneId];
        if (pane?.unread) panes[paneId] = { ...pane, unread: false };
      }
      return { activeTabId: tabId, panes };
    });
  },

  addTab(tab, panes) {
    set((state) => {
      const nextPanes = { ...state.panes };
      for (const pane of panes) nextPanes[pane.id] = pane;
      return {
        tabs: [...state.tabs, tab],
        activeTabId: tab.id,
        panes: nextPanes,
      };
    });
  },

  removeTab(tabId) {
    set((state) => {
      const tabs = state.tabs.filter((t) => t.id !== tabId);
      let activeTabId = state.activeTabId;
      if (activeTabId === tabId) {
        const idx = state.tabs.findIndex((t) => t.id === tabId);
        const next = tabs[Math.min(idx, tabs.length - 1)];
        activeTabId = next?.id ?? null;
      }
      return { tabs, activeTabId };
    });
  },

  updateTab(tabId, patch) {
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, ...patch } : t)),
    }));
  },

  setTabLayout(tabId, layout) {
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, layout } : t)),
    }));
  },

  setFocusedPane(tabId, paneId) {
    set((state) => ({
      tabs: state.tabs.map((t) =>
        t.id === tabId ? { ...t, focusedPaneId: paneId } : t,
      ),
    }));
  },

  setBroadcast(tabId, broadcast) {
    set((state) => ({
      tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, broadcast } : t)),
    }));
  },

  addPane(pane) {
    set((state) => ({ panes: { ...state.panes, [pane.id]: pane } }));
  },

  updatePane(paneId, patch) {
    set((state) => {
      const pane = state.panes[paneId];
      if (!pane) return state;
      return { panes: { ...state.panes, [paneId]: { ...pane, ...patch } } };
    });
  },

  removePanes(paneIds) {
    set((state) => {
      const panes = { ...state.panes };
      for (const id of paneIds) delete panes[id];
      return { panes };
    });
  },

  setSticky(sticky) {
    set((state) => ({
      stickyCtrl: sticky.ctrl ?? state.stickyCtrl,
      stickyAlt: sticky.alt ?? state.stickyAlt,
    }));
  },

  clearSticky() {
    set({ stickyCtrl: false, stickyAlt: false });
  },

  setQuickKeysVisible(visible) {
    set({ quickKeysVisible: visible });
  },
}));

/** Snapshot helper for non-React code (the session manager). */
export function terminalState(): TerminalStore {
  return useTerminalStore.getState();
}

export function paneOfTab(
  state: TerminalStore,
  paneId: string,
): { tab: TabState; pane: PaneState } | null {
  const pane = state.panes[paneId];
  if (!pane) return null;
  const tab = state.tabs.find((t) => collectPaneIds(t.layout).includes(paneId));
  return tab ? { tab, pane } : null;
}

export function activeTab(state: TerminalStore): TabState | null {
  return state.tabs.find((t) => t.id === state.activeTabId) ?? null;
}
