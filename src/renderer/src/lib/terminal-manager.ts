import { Terminal } from "@xterm/xterm";
import type { IDisposable } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import type { ISearchOptions, ISearchResultChangeEvent } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import type { TerminalSettings } from "@shared/types";
import { getTerminalTheme } from "@shared/terminal-themes";
import { api, toMeridianError } from "../api/client";
import { useAppStore } from "../state/app";
import { useUiStore } from "../state/ui";
import {
  paneOfTab,
  terminalState,
  type PaneState,
  type TabState,
} from "../state/terminal";
import {
  AckBatcher,
  buildSequenceWithSticky,
  collectPaneIds,
  createLeaf,
  dedupeTitle,
  firstPaneId,
  focusAfterRemoval,
  hasPane,
  isMultilineText,
  newTerminalId,
  removePaneFromLayout,
  splitLayoutPane,
  type FocusDirection,
  type LayoutDirection,
} from "./terminal-pure";

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export type TerminalKeyAction =
  | { type: "copy" }
  | { type: "paste" }
  | { type: "font-increase" }
  | { type: "font-decrease" }
  | { type: "font-reset" }
  | { type: "focus"; direction: FocusDirection };

export interface PaneCallbacks {
  /** Pane became visible/focused-capable (clear unread, set focus). */
  onActivate?: () => void;
  /** Return true when the key action was handled by the pane UI. */
  onKeyAction?: (action: TerminalKeyAction) => boolean;
  onSearchResults?: (info: ISearchResultChangeEvent) => void;
}

interface TermEntry {
  paneId: string;
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  container: HTMLElement | null;
  sessionId: string | null;
  visible: boolean;
  callbacks: PaneCallbacks;
  ackBatcher: AckBatcher;
  resizeTimer: number | null;
  resizeObserver: ResizeObserver | null;
  disposables: IDisposable[];
  lastSentCols: number;
  lastSentRows: number;
  /** Keystrokes typed before the backend session existed. */
  pendingInput: string[];
  disposed: boolean;
}

const DEFAULT_TERMINAL_SETTINGS: TerminalSettings = {
  fontFamily: "JetBrains Mono Variable",
  fontSize: 14,
  themeId: "meridian-dark",
  cursorStyle: "block",
  cursorBlink: true,
  scrollback: 10000,
};

const entries = new Map<string, TermEntry>();
const sessionToPane = new Map<string, string>();
/** Output for sessions whose pane/terminal does not exist yet. */
const pendingBySession = new Map<string, Uint8Array[]>();
let initialized = false;

function currentTerminalSettings(): TerminalSettings {
  return (
    useAppStore.getState().snapshot?.settings.terminal ?? DEFAULT_TERMINAL_SETTINGS
  );
}

function toastError(title: string, error: unknown): void {
  const err = toMeridianError(error);
  useUiStore.getState().pushToast({ kind: "error", title, message: err.message });
}

function formatFontFamily(family: string): string {
  const trimmed = family.trim();
  if (!trimmed) return DEFAULT_TERMINAL_SETTINGS.fontFamily;
  if (trimmed.includes(",")) return trimmed;
  return `"${trimmed}", ui-monospace, monospace`;
}

function clampDims(cols: number, rows: number): { cols: number; rows: number } {
  return {
    cols: Math.min(500, Math.max(2, Math.round(cols) || 80)),
    rows: Math.min(300, Math.max(2, Math.round(rows) || 24)),
  };
}

/* -------------------------------------------------------------------------- */
/* Initialisation (subscribe once, before any open)                           */
/* -------------------------------------------------------------------------- */

export function initTerminalManager(): void {
  if (initialized) return;
  initialized = true;

  api.onTerminalData((sessionId, data) => {
    handleSessionData(sessionId, data);
  });

  api.onEvent((event) => {
    if (event.type === "terminal:exit") {
      handleExit(event.sessionId, event.reason, event.message, event.exitCode);
    }
  });

  // Apply settings changes live to every open terminal, even while the
  // Terminal page is unmounted (entries survive route changes).
  useAppStore.subscribe((state, prev) => {
    const next = state.snapshot?.settings.terminal;
    const before = prev.snapshot?.settings.terminal;
    if (!next || next === before) return;
    if (JSON.stringify(next) === JSON.stringify(before)) return;
    applyTerminalSettings(next);
  });
}

/* -------------------------------------------------------------------------- */
/* Pane / tab lifecycle                                                       */
/* -------------------------------------------------------------------------- */

function createPaneState(serverId: string, serverName: string): PaneState {
  const state = terminalState();
  const titles = Object.values(state.panes).map((p) => p.title);
  return {
    id: newTerminalId("pane"),
    serverId,
    serverName,
    title: dedupeTitle(serverName, titles),
    sessionId: null,
    status: "connecting",
    cols: 80,
    rows: 24,
    unread: false,
    fontSizeOverride: null,
  };
}

/** Open a new tab with one session for `serverId`. Returns the pane id. */
export function openNewTab(serverId: string, serverName: string): string {
  initTerminalManager();
  const pane = createPaneState(serverId, serverName);
  const tab: TabState = {
    id: newTerminalId("tab"),
    layout: createLeaf(pane.id),
    focusedPaneId: pane.id,
    broadcast: false,
  };
  terminalState().addTab(tab, [pane]);
  void openForPane(pane.id);
  return pane.id;
}

/** Split `sourcePaneId`, opening a new session for the same server. */
export function splitPane(
  tabId: string,
  sourcePaneId: string,
  direction: LayoutDirection,
): string | null {
  const state = terminalState();
  const tab = state.tabs.find((t) => t.id === tabId);
  const source = state.panes[sourcePaneId];
  if (!tab || !source) return null;
  initTerminalManager();
  const pane = createPaneState(source.serverId, source.serverName);
  const layout = splitLayoutPane(tab.layout, sourcePaneId, direction, pane.id);
  state.addPane(pane);
  state.setTabLayout(tabId, layout);
  state.setFocusedPane(tabId, pane.id);
  void openForPane(pane.id);
  return pane.id;
}

/** Close one pane (backend session + xterm), collapsing the layout. */
export function closePane(paneId: string): void {
  const state = terminalState();
  const found = paneOfTab(state, paneId);
  if (!found) return;
  const { tab } = found;
  teardownPane(paneId);

  const layout = removePaneFromLayout(tab.layout, paneId);
  if (layout === null) {
    state.removeTab(tab.id);
  } else {
    const focus = focusAfterRemoval(tab.layout, paneId) ?? firstPaneId(layout);
    state.setTabLayout(tab.id, layout);
    state.setFocusedPane(tab.id, focus);
  }
  state.removePanes([paneId]);
}

export function closeTab(tabId: string): void {
  const state = terminalState();
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  const paneIds = collectPaneIds(tab.layout);
  for (const paneId of paneIds) teardownPane(paneId);
  state.removeTab(tabId);
  state.removePanes(paneIds);
}

export function closeOtherTabs(keepTabId: string): void {
  const state = terminalState();
  for (const tab of [...state.tabs]) {
    if (tab.id !== keepTabId) closeTab(tab.id);
  }
  state.setActiveTab(keepTabId);
}

/** Duplicate a tab: fresh panes/sessions for the same servers, same layout. */
export function duplicateTab(tabId: string): void {
  const state = terminalState();
  const sourceTab = state.tabs.find((t) => t.id === tabId);
  if (!sourceTab) return;
  initTerminalManager();
  const mapping = new Map<string, string>();
  const newPanes: PaneState[] = [];
  for (const oldPaneId of collectPaneIds(sourceTab.layout)) {
    const old = state.panes[oldPaneId];
    if (!old) continue;
    const pane = createPaneState(old.serverId, old.serverName);
    mapping.set(oldPaneId, pane.id);
    newPanes.push(pane);
  }
  const cloneLayout = (node: TabState["layout"]): TabState["layout"] => {
    if (node.type === "leaf") {
      return { type: "leaf", paneId: mapping.get(node.paneId) ?? node.paneId };
    }
    return {
      ...node,
      id: newTerminalId("split"),
      first: cloneLayout(node.first),
      second: cloneLayout(node.second),
    };
  };
  const tab: TabState = {
    id: newTerminalId("tab"),
    layout: cloneLayout(sourceTab.layout),
    focusedPaneId:
      mapping.get(sourceTab.focusedPaneId) ?? firstPaneId(sourceTab.layout),
    broadcast: sourceTab.broadcast,
  };
  // Resolve focused id through the cloned layout in case of partial clones.
  if (!hasPane(tab.layout, tab.focusedPaneId))
    tab.focusedPaneId = firstPaneId(tab.layout);
  state.addTab(tab, newPanes);
  for (const pane of newPanes) void openForPane(pane.id);
}

/** Reconnect every ended pane in the tab (or the focused pane if it ended). */
export function reconnectTab(tabId: string): void {
  const state = terminalState();
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  const ended = collectPaneIds(tab.layout).filter((paneId) => {
    const pane = state.panes[paneId];
    return pane && (pane.status === "closed" || pane.status === "error");
  });
  for (const paneId of ended) reconnectPane(paneId);
}

/** Reconnect a pane: new backend session, same xterm (scrollback kept). */
export function reconnectPane(paneId: string): void {
  const pane = terminalState().panes[paneId];
  if (!pane) return;
  initTerminalManager();
  const entry = entries.get(paneId);
  entry?.ackBatcher.flush();
  if (entry?.sessionId && sessionToPane.get(entry.sessionId) === paneId) {
    sessionToPane.delete(entry.sessionId);
  }
  if (entry) entry.sessionId = null;
  void openForPane(paneId, {
    separator: "\r\n── session ended · reconnected ────────────────────\r\n",
  });
}

function teardownPane(paneId: string): void {
  const entry = entries.get(paneId);
  const pane = terminalState().panes[paneId];
  const sessionId = entry?.sessionId ?? pane?.sessionId ?? null;
  if (sessionId) {
    sessionToPane.delete(sessionId);
    pendingBySession.delete(sessionId);
    if (pane?.status === "open" || pane?.status === "connecting") {
      void api.closeTerminal(sessionId).catch(() => undefined);
    }
  }
  if (entry) disposeEntry(entry);
}

/* -------------------------------------------------------------------------- */
/* Opening / binding backend sessions                                         */
/* -------------------------------------------------------------------------- */

interface OpenOptions {
  separator?: string;
}

async function openForPane(paneId: string, options: OpenOptions = {}): Promise<void> {
  initTerminalManager();
  const state = terminalState();
  const pane = state.panes[paneId];
  if (!pane) return;
  const entry = entries.get(paneId);
  const dims = clampDims(entry?.term.cols ?? pane.cols, entry?.term.rows ?? pane.rows);

  state.updatePane(paneId, {
    status: "connecting",
    sessionId: null,
    cols: dims.cols,
    rows: dims.rows,
    errorCode: undefined,
    errorMessage: undefined,
    exitReason: undefined,
    exitMessage: undefined,
    exitCode: undefined,
  });

  let sessionId: string;
  try {
    const session = await api.openTerminal({
      serverId: pane.serverId,
      cols: dims.cols,
      rows: dims.rows,
    });
    sessionId = session.id;
  } catch (error) {
    const err = toMeridianError(error);
    // Pane may have been closed while connecting.
    if (terminalState().panes[paneId]) {
      terminalState().updatePane(paneId, {
        status: "error",
        errorCode: err.code,
        errorMessage: err.message,
      });
    }
    return;
  }

  // Pane closed while the open was in flight: close the orphan session.
  if (!terminalState().panes[paneId]) {
    pendingBySession.delete(sessionId);
    void api.closeTerminal(sessionId).catch(() => undefined);
    return;
  }

  sessionToPane.set(sessionId, paneId);
  const liveEntry = entries.get(paneId);
  if (liveEntry) {
    liveEntry.sessionId = sessionId;
    liveEntry.lastSentCols = dims.cols;
    liveEntry.lastSentRows = dims.rows;
  }
  terminalState().updatePane(paneId, {
    sessionId,
    status: "open",
    cols: dims.cols,
    rows: dims.rows,
  });

  if (options.separator && liveEntry) {
    liveEntry.term.write(options.separator);
  }

  flushPendingForSession(sessionId);

  if (liveEntry && liveEntry.pendingInput.length > 0) {
    const data = liveEntry.pendingInput.join("");
    liveEntry.pendingInput = [];
    void api.writeTerminal(sessionId, data).catch((error) => {
      toastError("Couldn't send input", error);
    });
  }
}

function flushPendingForSession(sessionId: string): void {
  const chunks = pendingBySession.get(sessionId);
  if (!chunks || chunks.length === 0) return;
  const paneId = sessionToPane.get(sessionId);
  const entry = paneId ? entries.get(paneId) : undefined;
  if (!entry || entry.disposed) return; // keep buffered until attach
  pendingBySession.delete(sessionId);
  for (const chunk of chunks) writeChunkToTerm(entry, chunk);
}

function writeChunkToTerm(entry: TermEntry, chunk: Uint8Array): void {
  const sessionId = entry.sessionId;
  entry.term.write(chunk, () => {
    if (sessionId) entry.ackBatcher.add(chunk.byteLength);
  });
}

function handleSessionData(sessionId: string, data: Uint8Array): void {
  const paneId = sessionToPane.get(sessionId);
  const entry = paneId ? entries.get(paneId) : undefined;
  if (!entry || entry.disposed || !entry.term) {
    const buffered = pendingBySession.get(sessionId) ?? [];
    buffered.push(data);
    pendingBySession.set(sessionId, buffered);
    return;
  }
  const state = terminalState();
  const pane = state.panes[entry.paneId];
  if (pane && !entry.visible && pane.status === "open" && !pane.unread) {
    state.updatePane(entry.paneId, { unread: true });
  }
  writeChunkToTerm(entry, data);
}

function handleExit(
  sessionId: string,
  reason: "closed" | "disconnected" | "error",
  message?: string,
  exitCode?: number,
): void {
  const paneId = sessionToPane.get(sessionId);
  if (!paneId) return;
  const state = terminalState();
  const pane = state.panes[paneId];
  if (!pane) return;
  if (pane.sessionId !== null && pane.sessionId !== sessionId) return; // stale
  sessionToPane.delete(sessionId);
  const entry = entries.get(paneId);
  entry?.ackBatcher.flush();
  if (entry && entry.sessionId === sessionId) entry.sessionId = null;
  pendingBySession.delete(sessionId);
  state.updatePane(paneId, {
    status: reason === "error" ? "error" : "closed",
    exitReason: reason,
    exitMessage: message,
    exitCode,
  });
}

/* -------------------------------------------------------------------------- */
/* Input routing (typing, quick keys, broadcast, sticky modifiers)            */
/* -------------------------------------------------------------------------- */

function routeInput(sourcePaneId: string, data: string, applySticky: boolean): void {
  const state = terminalState();
  let outgoing = data;
  if (applySticky && (state.stickyCtrl || state.stickyAlt)) {
    outgoing = buildSequenceWithSticky(data, {
      ctrl: state.stickyCtrl,
      alt: state.stickyAlt,
    });
    state.clearSticky();
  }

  const found = paneOfTab(state, sourcePaneId);
  if (!found) return;
  const targets: PaneState[] = [];
  if (found.tab.broadcast) {
    for (const paneId of collectPaneIds(found.tab.layout)) {
      const pane = state.panes[paneId];
      if (pane && pane.status === "open" && pane.sessionId) targets.push(pane);
    }
  }
  if (targets.length === 0) {
    const pane = found.pane;
    if (pane.sessionId && pane.status === "open") targets.push(pane);
    else if (pane.status === "connecting") {
      const entry = entries.get(sourcePaneId);
      entry?.pendingInput.push(outgoing);
      return;
    } else {
      return;
    }
  }
  for (const target of targets) {
    void api.writeTerminal(target.sessionId!, outgoing).catch((error) => {
      toastError("Couldn't send input", error);
    });
  }
}

/** Send a quick-key sequence to the pane (sticky modifiers applied). */
export function sendQuickKey(sourcePaneId: string, sequence: string): void {
  routeInput(sourcePaneId, sequence, true);
}

/* -------------------------------------------------------------------------- */
/* xterm attach / detach / dispose                                            */
/* -------------------------------------------------------------------------- */

export function attachPane(
  paneId: string,
  container: HTMLElement,
  callbacks: PaneCallbacks,
): TermEntry {
  initTerminalManager();
  let entry = entries.get(paneId);
  if (!entry) {
    entry = createEntry(paneId, callbacks);
    entries.set(paneId, entry);
    entry.term.open(container);
  } else {
    entry.callbacks = callbacks;
    if (entry.term.element && entry.term.element.parentElement !== container) {
      container.appendChild(entry.term.element);
    }
  }
  entry.container = container;
  entry.visible = true;

  if (entry.resizeObserver) {
    entry.resizeObserver.disconnect();
    entry.resizeObserver.observe(container);
  }

  const pane = terminalState().panes[paneId];
  if (pane?.sessionId) flushPendingForSession(pane.sessionId);

  // Fit now and again after layout settles (fonts / split animation).
  fitPane(paneId);
  requestAnimationFrame(() => {
    if (!entry?.disposed) fitPane(paneId);
  });
  return entry;
}

/** Detach the DOM node but keep the Terminal alive (scrollback preserved). */
export function detachPane(paneId: string): void {
  const entry = entries.get(paneId);
  if (!entry) return;
  entry.visible = false;
  entry.resizeObserver?.disconnect();
  const el = entry.term.element;
  if (el?.parentElement) el.parentElement.removeChild(el);
  entry.container = null;
}

function createEntry(paneId: string, callbacks: PaneCallbacks): TermEntry {
  const settings = currentTerminalSettings();
  const pane = terminalState().panes[paneId];
  const theme = getTerminalTheme(settings.themeId).theme;
  const term = new Terminal({
    allowProposedApi: true,
    fontFamily: formatFontFamily(settings.fontFamily),
    fontSize: pane?.fontSizeOverride ?? settings.fontSize,
    cursorStyle: settings.cursorStyle,
    cursorBlink: settings.cursorBlink,
    scrollback: settings.scrollback,
    theme,
    cols: pane?.cols ?? 80,
    rows: pane?.rows ?? 24,
  });
  const fit = new FitAddon();
  const search = new SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  term.loadAddon(
    new WebLinksAddon((_event, uri) => {
      try {
        const url = new URL(uri);
        if (url.protocol === "http:" || url.protocol === "https:") {
          void api.openExternal(uri).catch((error) => {
            toastError("Couldn't open link", error);
          });
        }
      } catch {
        // Malformed URI from the link provider: ignore.
      }
    }),
  );

  const entry: TermEntry = {
    paneId,
    term,
    fit,
    search,
    container: null,
    sessionId: pane?.sessionId ?? null,
    visible: false,
    callbacks,
    ackBatcher: new AckBatcher((bytes) => {
      const sid = entry.sessionId;
      if (sid) void api.ackTerminal(sid, bytes).catch(() => undefined);
    }),
    resizeTimer: null,
    resizeObserver: null,
    disposables: [],
    lastSentCols: pane?.cols ?? 80,
    lastSentRows: pane?.rows ?? 24,
    pendingInput: [],
    disposed: false,
  };

  entry.disposables.push(
    term.onData((data) => {
      routeInput(paneId, data, true);
    }),
  );
  // Result counts (e.g. "2 of 7") fire when decorations are enabled on a search.
  entry.disposables.push(
    search.onDidChangeResults((info) => {
      entry.callbacks.onSearchResults?.(info);
    }),
  );
  term.attachCustomKeyEventHandler((event) => handleKeyEvent(paneId, event));

  const ro = new ResizeObserver(() => {
    if (entry.resizeTimer !== null) window.clearTimeout(entry.resizeTimer);
    entry.resizeTimer = window.setTimeout(() => {
      entry.resizeTimer = null;
      fitPane(paneId);
    }, 100);
  });
  entry.resizeObserver = ro;
  return entry;
}

function handleKeyEvent(paneId: string, event: KeyboardEvent): boolean {
  if (event.type !== "keydown") return true;
  const entry = entries.get(paneId);
  const action = keyActionFor(event);
  if (!action) return true;
  entry?.callbacks.onActivate?.();
  if (entry?.callbacks.onKeyAction?.(action)) return false;
  // Unhandled copy/paste/font/focus actions still swallow the chord so the
  // browser does not also act on it (e.g. zoom on Ctrl+0).
  return false;
}

function keyActionFor(event: KeyboardEvent): TerminalKeyAction | null {
  const mod = event.ctrlKey || event.metaKey;
  if (!mod) return null;
  const key = event.key;
  if (event.shiftKey) {
    const lower = key.toLowerCase();
    if (lower === "c") return { type: "copy" };
    if (lower === "v") return { type: "paste" };
    if (key === "ArrowLeft") return { type: "focus", direction: "left" };
    if (key === "ArrowRight") return { type: "focus", direction: "right" };
    if (key === "ArrowUp") return { type: "focus", direction: "up" };
    if (key === "ArrowDown") return { type: "focus", direction: "down" };
    return null;
  }
  if (key === "=" || key === "+") return { type: "font-increase" };
  if (key === "-" || key === "_") return { type: "font-decrease" };
  if (key === "0") return { type: "font-reset" };
  return null;
}

function disposeEntry(entry: TermEntry): void {
  entry.disposed = true;
  entry.ackBatcher.dispose();
  if (entry.resizeTimer !== null) window.clearTimeout(entry.resizeTimer);
  entry.resizeObserver?.disconnect();
  for (const disposable of entry.disposables) disposable.dispose();
  entries.delete(entry.paneId);
  try {
    entry.term.dispose();
  } catch {
    // best effort
  }
}

/* -------------------------------------------------------------------------- */
/* Resize / fit                                                               */
/* -------------------------------------------------------------------------- */

export function fitPane(paneId: string): void {
  const entry = entries.get(paneId);
  if (!entry || entry.disposed) return;
  const container = entry.container;
  if (!container || container.clientWidth === 0 || container.clientHeight === 0) {
    return;
  }
  try {
    entry.fit.fit();
  } catch {
    return;
  }
  const { cols, rows } = clampDims(entry.term.cols, entry.term.rows);
  const state = terminalState();
  const pane = state.panes[paneId];
  if (!pane) return;
  if (pane.cols !== cols || pane.rows !== rows) {
    state.updatePane(paneId, { cols, rows });
  }
  if (
    entry.sessionId &&
    pane.status === "open" &&
    (cols !== entry.lastSentCols || rows !== entry.lastSentRows)
  ) {
    entry.lastSentCols = cols;
    entry.lastSentRows = rows;
    void api.resizeTerminal(entry.sessionId, cols, rows).catch((error) => {
      toastError("Couldn't resize session", error);
    });
  }
}

/* -------------------------------------------------------------------------- */
/* Per-pane operations used by the toolbar / menus                            */
/* -------------------------------------------------------------------------- */

export function focusPane(paneId: string): void {
  entries.get(paneId)?.term.focus();
}

export function clearPane(paneId: string): void {
  entries.get(paneId)?.term.clear();
}

export function selectAllPane(paneId: string): void {
  entries.get(paneId)?.term.selectAll();
}

export function pasteIntoPane(paneId: string, text: string): void {
  // Multi-line pastes are sent as raw input so each line executes in the
  // shell. term.paste() would use bracketed-paste markers, which leave the
  // lines sitting in the readline buffer instead of running them.
  if (isMultilineText(text)) {
    routeInput(paneId, text, false);
    return;
  }
  entries.get(paneId)?.term.paste(text);
}

export function getPaneSelection(paneId: string): string {
  return entries.get(paneId)?.term.getSelection() ?? "";
}

export async function copyPaneSelection(paneId: string): Promise<boolean> {
  const selection = getPaneSelection(paneId);
  if (!selection) return false;
  try {
    await navigator.clipboard.writeText(selection);
    return true;
  } catch (error) {
    toastError("Couldn't copy to clipboard", error);
    return false;
  }
}

function hexColor(value: string | undefined, fallback: string): string {
  return value && /^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback;
}

/**
 * Search with decorations enabled so matches (and the active match) are
 * visibly highlighted and `onDidChangeResults` reports position/count.
 * Decoration colours must be #RRGGBB; quarter-alpha theme selection colours
 * are replaced by the theme cursor/foreground.
 */
export function searchPane(
  paneId: string,
  query: string,
  options: ISearchOptions,
  direction: "next" | "previous",
): boolean {
  const entry = entries.get(paneId);
  if (!entry || !query) return false;
  const theme = getTerminalTheme(currentTerminalSettings().themeId).theme;
  const cursor = hexColor(theme.cursor, "#FF6B3D");
  const foreground = hexColor(theme.foreground, "#F3F1EC");
  const withDecorations: ISearchOptions = {
    ...options,
    decorations: {
      matchBackground: hexColor(theme.selectionBackground, cursor),
      matchOverviewRuler: cursor,
      activeMatchBackground: foreground,
      activeMatchColorOverviewRuler: foreground,
    },
  };
  return direction === "next"
    ? entry.search.findNext(query, withDecorations)
    : entry.search.findPrevious(query, withDecorations);
}

export function clearPaneSearch(paneId: string): void {
  entries.get(paneId)?.search.clearDecorations();
}

export function setPaneFontSize(paneId: string, size: number | null): void {
  const state = terminalState();
  state.updatePane(paneId, { fontSizeOverride: size });
  const entry = entries.get(paneId);
  if (entry) {
    entry.term.options.fontSize = size ?? currentTerminalSettings().fontSize;
    requestAnimationFrame(() => fitPane(paneId));
  }
}

/** Apply terminal settings to every live xterm instance without reopening. */
export function applyTerminalSettings(settings: TerminalSettings): void {
  const theme = getTerminalTheme(settings.themeId).theme;
  for (const entry of entries.values()) {
    if (entry.disposed) continue;
    const pane = terminalState().panes[entry.paneId];
    entry.term.options.theme = theme;
    entry.term.options.fontFamily = formatFontFamily(settings.fontFamily);
    entry.term.options.fontSize = pane?.fontSizeOverride ?? settings.fontSize;
    entry.term.options.cursorStyle = settings.cursorStyle;
    entry.term.options.cursorBlink = settings.cursorBlink;
    entry.term.options.scrollback = settings.scrollback;
  }
  requestAnimationFrame(() => {
    for (const entry of entries.values()) {
      if (!entry.disposed && entry.visible) fitPane(entry.paneId);
    }
  });
}

export function paneThemeBackground(paneId: string): string | undefined {
  return entries.get(paneId)?.term.options.theme?.background;
}
