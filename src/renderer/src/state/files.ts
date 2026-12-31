/**
 * Files page state: per-server SFTP browser state (path, listing, selection,
 * sort/filter, back/forward history), the text-editor session, and the
 * transfer queue fed by `sftp:transfer` events.
 */
import { create } from "zustand";
import type {
  ServerSnapshot,
  SftpBookmark,
  SftpEntry,
  SftpListing,
  SftpRecentEntry,
  TransferSnapshot,
} from "@shared/types";
import type { SftpUploadPathsResult } from "@shared/ipc";
import { api, MeridianApiError, toMeridianError } from "../api/client";
import {
  baseName,
  estimateSpeed,
  joinPosix,
  parentPath,
  smoothSpeed,
  type FileSortDirection,
  type FileSortKey,
} from "../lib/files";
import { useUiStore } from "./ui";

/* -------------------------------------------------------------------------- */
/* Types                                                                       */
/* -------------------------------------------------------------------------- */

export interface BrowserError {
  code: string;
  message: string;
}

export interface ServerBrowser {
  serverId: string;
  currentPath: string | null;
  listing: SftpListing | null;
  loading: boolean;
  error: BrowserError | null;
  selection: string[];
  focusedPath: string | null;
  anchorPath: string | null;
  sortKey: FileSortKey;
  sortDir: FileSortDirection;
  filter: string;
  showHidden: boolean;
  history: string[];
  historyIndex: number;
  loaded: boolean;
  /** Sequence token of the latest listing request for this server. */
  requestSeq: number;
  /** Path of the in-flight latest listing request, if any. */
  pendingPath: string | null;
  /** Path whose load produced `error` (for Retry), if any. */
  errorPath: string | null;
}

export interface EditorState {
  serverId: string;
  path: string;
  /** Path of the entry returned by the last save (symlink target aware). */
  savedPath: string;
  originalContent: string;
  content: string;
  expectedModifiedAt: string;
  size: number;
  modifiedAt: string;
  dirty: boolean;
  loading: boolean;
  saving: boolean;
  error: string | null;
  /** A save was rejected because the file changed on the server. */
  conflict: boolean;
  /** Set when a save was refused and can be tried with sudo; `overwrite`
   *  remembers that it was meant to replace a newer version. */
  sudoOffer: { overwrite: boolean } | null;
  /** Set when the file cannot be opened as text (binary / too large). */
  readOnlyReason: string | null;
}

function freshBrowser(serverId: string): ServerBrowser {
  return {
    serverId,
    currentPath: null,
    listing: null,
    loading: false,
    error: null,
    selection: [],
    focusedPath: null,
    anchorPath: null,
    sortKey: "name",
    sortDir: "asc",
    filter: "",
    showHidden: false,
    history: [],
    historyIndex: -1,
    loaded: false,
    requestSeq: 0,
    pendingPath: null,
    errorPath: null,
  };
}

function toBrowserError(error: unknown): BrowserError {
  const err = toMeridianError(error);
  return { code: err.code, message: err.message };
}

export function isFinishedTransfer(t: TransferSnapshot): boolean {
  return t.state === "done" || t.state === "error" || t.state === "cancelled";
}

/* -------------------------------------------------------------------------- */
/* Store                                                                       */
/* -------------------------------------------------------------------------- */

interface FilesState {
  browsers: Record<string, ServerBrowser>;
  bookmarksByServer: Record<string, SftpBookmark[]>;
  recentsByServer: Record<string, SftpRecentEntry[]>;
  editor: EditorState | null;
  transfers: TransferSnapshot[];
  speedById: Record<string, number>;
  transfersOpen: boolean;
  transfersSeeded: boolean;

  /* browser lifecycle */
  ensureServer: (server: ServerSnapshot) => Promise<void>;
  navigateTo: (serverId: string, path: string) => Promise<void>;
  refresh: (serverId: string) => Promise<void>;
  goBack: (serverId: string) => Promise<void>;
  goForward: (serverId: string) => Promise<void>;
  goUp: (serverId: string) => Promise<void>;
  goHome: (serverId: string) => Promise<void>;

  setSort: (serverId: string, key: FileSortKey) => void;
  setFilter: (serverId: string, filter: string) => void;
  setShowHidden: (serverId: string, show: boolean) => void;
  setSelection: (
    serverId: string,
    selection: string[],
    focusedPath: string | null,
    anchorPath?: string | null,
  ) => void;
  clearSelection: (serverId: string) => void;
  dismissError: (serverId: string) => void;

  /* mutations (throw MeridianApiError for inline dialog handling) */
  createFolder: (serverId: string, dirPath: string, name: string) => Promise<void>;
  createFile: (serverId: string, dirPath: string, name: string) => Promise<string>;
  renameEntry: (serverId: string, entry: SftpEntry, newName: string) => Promise<void>;
  removeEntry: (serverId: string, path: string, recursive?: boolean) => Promise<void>;
  chmodEntry: (serverId: string, path: string, mode: number) => Promise<void>;

  /* editor */
  openFile: (serverId: string, path: string) => Promise<void>;
  setEditorContent: (content: string) => void;
  saveEditor: (options?: { overwrite?: boolean }) => Promise<boolean>;
  /** Save as root, once a save was refused (`editor.sudoOffer`). */
  saveEditorWithSudo: () => Promise<boolean>;
  reloadEditor: () => Promise<void>;
  discardEditorIfClean: () => boolean;
  closeEditor: () => void;
  setEditorError: (message: string | null) => void;

  /* transfers */
  seedTransfers: () => Promise<void>;
  applyTransfer: (transfer: TransferSnapshot) => void;
  toggleTransfersOpen: () => void;
  setTransfersOpen: (open: boolean) => void;
  cancelTransfer: (id: string) => Promise<void>;
  clearFinished: () => Promise<void>;
  uploadHere: (serverId: string, remoteDir: string) => Promise<TransferSnapshot[]>;
  /** Upload desktop-dropped files (T5c); opens the transfer panel. */
  uploadDropped: (
    serverId: string,
    remoteDir: string,
    files: File[],
  ) => Promise<SftpUploadPathsResult>;
  downloadFile: (
    serverId: string,
    remotePath: string,
  ) => Promise<TransferSnapshot | null>;
  /* Files extras (T10c) */
  loadBookmarks: (serverId: string) => Promise<void>;
  loadRecents: (serverId: string) => Promise<void>;
  saveBookmark: (input: {
    serverId: string;
    path: string;
    name?: string;
    kind?: "folder" | "file";
    id?: string;
  }) => Promise<SftpBookmark>;
  removeBookmark: (serverId: string, id: string) => Promise<void>;
  recordRecent: (input: {
    serverId: string;
    path: string;
    kind: "folder" | "file";
  }) => Promise<void>;
  clearRecent: (serverId: string) => Promise<void>;
  copyFile: (input: {
    sourceServerId: string;
    sourcePath: string;
    destinationServerId: string;
    destinationDir: string;
    overwrite?: boolean;
  }) => Promise<TransferSnapshot>;
}

/** Last progress sample per transfer id, for speed estimation. */
const progressSamples = new Map<string, { bytes: number; at: number }>();
/** Transfer ids already toasted as finished, to avoid duplicate toasts. */
const toastedFinished = new Set<string>();

function upsertTransfer(
  list: TransferSnapshot[],
  incoming: TransferSnapshot,
): TransferSnapshot[] {
  const idx = list.findIndex((t) => t.id === incoming.id);
  if (idx < 0) return [...list, incoming];
  const next = [...list];
  next[idx] = incoming;
  return next;
}

export const useFilesStore = create<FilesState>((set, get) => {
  const patchBrowser = (serverId: string, patch: Partial<ServerBrowser>): void => {
    set((state) => {
      const current = state.browsers[serverId];
      if (!current) return state;
      return {
        browsers: { ...state.browsers, [serverId]: { ...current, ...patch } },
      };
    });
  };

  /** Claim the next listing sequence for a server; older ones become stale. */
  const nextSeq = (serverId: string, pendingPath: string): number => {
    const seq = (get().browsers[serverId]?.requestSeq ?? 0) + 1;
    patchBrowser(serverId, {
      requestSeq: seq,
      loading: true,
      error: null,
      errorPath: null,
      pendingPath,
    });
    return seq;
  };

  const isCurrentSeq = (serverId: string, seq: number): boolean =>
    (get().browsers[serverId]?.requestSeq ?? -1) === seq;

  const loadListing = async (
    serverId: string,
    path: string,
    historyMode: "push" | "replace" | "none",
  ): Promise<void> => {
    const seq = nextSeq(serverId, path);
    try {
      const listing = await api.sftp.list(serverId, path);
      // A newer navigation/refresh/back/forward superseded this request:
      // discard the late response instead of showing the wrong folder.
      if (!isCurrentSeq(serverId, seq)) return;
      const browser = get().browsers[serverId];
      if (!browser) return;
      let { history, historyIndex } = browser;
      if (historyMode === "push") {
        const trimmed = history.slice(0, historyIndex + 1);
        if (trimmed[trimmed.length - 1] !== listing.path) trimmed.push(listing.path);
        history = trimmed;
        historyIndex = history.length - 1;
      } else if (historyMode === "replace") {
        history = [...history];
        if (historyIndex >= 0) history[historyIndex] = listing.path;
        else {
          history = [listing.path];
          historyIndex = 0;
        }
      }
      patchBrowser(serverId, {
        loading: false,
        pendingPath: null,
        error: null,
        errorPath: null,
        listing,
        currentPath: listing.path,
        loaded: true,
        selection: [],
        focusedPath: null,
        anchorPath: null,
        history,
        historyIndex,
      });
      void get()
        .recordRecent({ serverId, path: listing.path, kind: "folder" })
        .catch(() => undefined);
    } catch (error) {
      if (!isCurrentSeq(serverId, seq)) return;
      patchBrowser(serverId, {
        loading: false,
        pendingPath: null,
        error: toBrowserError(error),
        errorPath: path,
      });
      throw toMeridianError(error);
    }
  };

  return {
    browsers: {},
    bookmarksByServer: {},
    recentsByServer: {},
    editor: null,
    transfers: [],
    speedById: {},
    transfersOpen: false,
    transfersSeeded: false,

    async ensureServer(server) {
      const existing = get().browsers[server.id];
      if (existing) {
        if (existing.loaded || existing.loading) return;
        if (existing.currentPath) {
          await loadListing(server.id, existing.currentPath, "replace").catch(
            () => undefined,
          );
        }
        return;
      }
      set((state) => ({
        browsers: { ...state.browsers, [server.id]: freshBrowser(server.id) },
      }));
      try {
        const start =
          server.sftpDefaultDir && server.sftpDefaultDir.trim() !== ""
            ? server.sftpDefaultDir
            : await api.sftp.home(server.id);
        await loadListing(server.id, start, "push");
      } catch {
        // Error is surfaced on the browser state; the page shows Retry.
      }
    },

    async navigateTo(serverId, path) {
      await loadListing(serverId, path, "push");
    },

    async refresh(serverId) {
      const browser = get().browsers[serverId];
      if (!browser?.currentPath) return;
      // A navigation to a different folder is in flight; refreshing the old
      // folder would win the sequence race and strand the user there.
      if (browser.pendingPath && browser.pendingPath !== browser.currentPath) return;
      // Keep selection/focus where possible: reload without clearing, then
      // prune selection to entries that still exist.
      const seq = nextSeq(serverId, browser.currentPath);
      try {
        const listing = await api.sftp.list(serverId, browser.currentPath);
        if (!isCurrentSeq(serverId, seq)) return;
        const stillThere = new Set(listing.entries.map((e) => e.path));
        const current = get().browsers[serverId];
        const selection = (current?.selection ?? []).filter((p) => stillThere.has(p));
        patchBrowser(serverId, {
          loading: false,
          pendingPath: null,
          error: null,
          errorPath: null,
          listing,
          currentPath: listing.path,
          loaded: true,
          selection,
          focusedPath:
            current?.focusedPath && stillThere.has(current.focusedPath)
              ? current.focusedPath
              : null,
        });
      } catch (error) {
        if (!isCurrentSeq(serverId, seq)) return;
        patchBrowser(serverId, {
          loading: false,
          pendingPath: null,
          error: toBrowserError(error),
          errorPath: browser.currentPath,
        });
      }
    },

    async goBack(serverId) {
      const browser = get().browsers[serverId];
      if (!browser || browser.historyIndex <= 0) return;
      const target = browser.history[browser.historyIndex - 1]!;
      patchBrowser(serverId, { historyIndex: browser.historyIndex - 1 });
      await loadListing(serverId, target, "none");
    },

    async goForward(serverId) {
      const browser = get().browsers[serverId];
      if (!browser || browser.historyIndex < 0) return;
      const target = browser.history[browser.historyIndex + 1];
      if (target === undefined) return;
      patchBrowser(serverId, { historyIndex: browser.historyIndex + 1 });
      await loadListing(serverId, target, "none");
    },

    async goUp(serverId) {
      const browser = get().browsers[serverId];
      if (!browser?.currentPath) return;
      const parent = parentPath(browser.currentPath);
      if (parent === browser.currentPath) return;
      await loadListing(serverId, parent, "push");
    },

    async goHome(serverId) {
      const home = await api.sftp.home(serverId);
      await loadListing(serverId, home, "push");
    },

    setSort(serverId, key) {
      const browser = get().browsers[serverId];
      if (!browser) return;
      if (browser.sortKey === key) {
        patchBrowser(serverId, { sortDir: browser.sortDir === "asc" ? "desc" : "asc" });
      } else {
        patchBrowser(serverId, { sortKey: key, sortDir: "asc" });
      }
    },

    setFilter(serverId, filter) {
      patchBrowser(serverId, { filter });
    },

    setShowHidden(serverId, show) {
      patchBrowser(serverId, { showHidden: show });
    },

    setSelection(serverId, selection, focusedPath, anchorPath) {
      patchBrowser(serverId, {
        selection,
        focusedPath,
        ...(anchorPath !== undefined ? { anchorPath } : {}),
      });
    },

    clearSelection(serverId) {
      patchBrowser(serverId, { selection: [], focusedPath: null, anchorPath: null });
    },

    dismissError(serverId) {
      patchBrowser(serverId, { error: null, errorPath: null });
    },

    async createFolder(serverId, dirPath, name) {
      await api.sftp.mkdir(serverId, joinPosix(dirPath, name));
      await get().refresh(serverId);
    },

    async createFile(serverId, dirPath, name) {
      const target = joinPosix(dirPath, name);
      const entry = await api.sftp.writeText(serverId, target, "", { create: true });
      await get().refresh(serverId);
      return entry.path;
    },

    async renameEntry(serverId, entry, newName) {
      const dir = parentPath(entry.path);
      await api.sftp.rename(serverId, entry.path, joinPosix(dir, newName));
      await get().refresh(serverId);
    },

    async removeEntry(serverId, path, recursive = false) {
      await api.sftp.remove(serverId, path, recursive);
      await get().refresh(serverId);
    },

    async chmodEntry(serverId, path, mode) {
      await api.sftp.chmod(serverId, path, mode);
      await get().refresh(serverId);
    },

    async openFile(serverId, path) {
      set({
        editor: {
          serverId,
          path,
          savedPath: path,
          originalContent: "",
          content: "",
          expectedModifiedAt: "",
          size: 0,
          modifiedAt: "",
          dirty: false,
          loading: true,
          saving: false,
          error: null,
          conflict: false,
          sudoOffer: null,
          readOnlyReason: null,
        },
      });
      try {
        const file = await api.sftp.readText(serverId, path);
        const current = get().editor;
        if (!current || current.path !== path || current.serverId !== serverId) return;
        set({
          editor: {
            ...current,
            path: file.path,
            savedPath: file.path,
            originalContent: file.content,
            content: file.content,
            expectedModifiedAt: file.modifiedAt,
            size: file.size,
            modifiedAt: file.modifiedAt,
            loading: false,
            dirty: false,
          },
        });
        void get()
          .recordRecent({ serverId, path: file.path, kind: "file" })
          .catch(() => undefined);
      } catch (error) {
        const err = toMeridianError(error);
        const current = get().editor;
        if (!current || current.path !== path) return;
        if (err.code === "QUOTA" || err.code === "UNSUPPORTED") {
          set({
            editor: {
              ...current,
              loading: false,
              readOnlyReason: err.message,
              error: null,
            },
          });
          return;
        }
        set({ editor: { ...current, loading: false, error: err.message } });
        throw err;
      }
    },

    setEditorContent(content) {
      const editor = get().editor;
      if (!editor) return;
      set({
        editor: { ...editor, content, dirty: content !== editor.originalContent },
      });
    },

    async saveEditor(options = {}) {
      const editor = get().editor;
      if (!editor || editor.readOnlyReason) return false;
      set({ editor: { ...editor, saving: true, error: null, sudoOffer: null } });
      try {
        const entry = await api.sftp.writeText(
          editor.serverId,
          editor.path,
          editor.content,
          options.overwrite ? {} : { expectedModifiedAt: editor.expectedModifiedAt },
        );
        const current = get().editor;
        if (current && current.path === editor.path) {
          set({
            editor: {
              ...current,
              savedPath: entry.path,
              path: entry.path,
              expectedModifiedAt: entry.modifiedAt,
              modifiedAt: entry.modifiedAt,
              size: entry.size,
              originalContent: current.content,
              dirty: false,
              saving: false,
              conflict: false,
            },
          });
        }
        await get().refresh(editor.serverId);
        return true;
      } catch (error) {
        const err = toMeridianError(error);
        const current = get().editor;
        if (current && current.path === editor.path) {
          set({
            editor: {
              ...current,
              saving: false,
              conflict: err.code === "CONFLICT",
              error: err.code === "CONFLICT" ? null : err.message,
              sudoOffer:
                err.code === "PERMISSION_DENIED"
                  ? { overwrite: options.overwrite === true }
                  : null,
            },
          });
        }
        if (err.code === "CONFLICT") return false;
        throw err;
      }
    },

    async saveEditorWithSudo() {
      const editor = get().editor;
      if (!editor?.sudoOffer || editor.saving) return false;
      const isSameFile = (other: EditorState | null): other is EditorState =>
        other?.serverId === editor.serverId && other.path === editor.path;
      set({ editor: { ...editor, saving: true, error: null } });
      try {
        const entry = await api.sftp.writeTextSudo(
          editor.serverId,
          editor.path,
          editor.content,
          editor.sudoOffer.overwrite
            ? {}
            : { expectedModifiedAt: editor.expectedModifiedAt },
        );
        const current = get().editor;
        if (isSameFile(current)) {
          // Text typed while the save ran is not saved. Changing the path or
          // the original content would rebuild the view and drop it.
          const unchanged = current.content === editor.content;
          set({
            editor: {
              ...current,
              ...(unchanged
                ? { path: entry.path, originalContent: editor.content }
                : {}),
              savedPath: entry.path,
              expectedModifiedAt: entry.modifiedAt,
              modifiedAt: entry.modifiedAt,
              size: entry.size,
              dirty: !unchanged,
              saving: false,
              conflict: false,
              sudoOffer: null,
            },
          });
        }
      } catch (error) {
        const err = toMeridianError(error);
        const conflict = err.code === "CONFLICT";
        const current = get().editor;
        if (isSameFile(current)) {
          set({
            editor: {
              ...current,
              saving: false,
              conflict,
              error: conflict ? null : err.message,
              sudoOffer: conflict ? null : current.sudoOffer,
            },
          });
        }
        if (conflict) return false;
        throw err;
      }
      await get().refresh(editor.serverId);
      return true;
    },

    async reloadEditor() {
      const editor = get().editor;
      if (!editor) return;
      await get().openFile(editor.serverId, editor.path);
    },

    discardEditorIfClean() {
      const editor = get().editor;
      return !editor || !editor.dirty;
    },

    closeEditor() {
      set({ editor: null });
    },

    setEditorError(message) {
      const editor = get().editor;
      if (!editor) return;
      set({ editor: { ...editor, error: message } });
    },

    async seedTransfers() {
      if (get().transfersSeeded) return;
      try {
        const transfers = await api.sftp.transfers();
        set((state) => {
          let merged = state.transfers;
          for (const t of transfers) merged = upsertTransfer(merged, t);
          return { transfers: merged, transfersSeeded: true };
        });
        for (const t of transfers) {
          if (isFinishedTransfer(t)) toastedFinished.add(t.id);
        }
      } catch {
        // Transfers slice is best-effort at startup; retry happens on events.
      }
    },

    applyTransfer(transfer) {
      const state = get();
      const previous = state.transfers.find((t) => t.id === transfer.id);
      const now = Date.now();
      const sample = progressSamples.get(transfer.id);
      let speed = state.speedById[transfer.id] ?? 0;
      if (transfer.state === "running" && sample) {
        const instant = estimateSpeed(
          transfer.bytesDone - sample.bytes,
          now - sample.at,
        );
        if (instant > 0) speed = smoothSpeed(speed, instant);
      }
      progressSamples.set(transfer.id, { bytes: transfer.bytesDone, at: now });

      const finishedNow =
        isFinishedTransfer(transfer) && previous?.state !== transfer.state;
      const speedById = { ...state.speedById };
      if (isFinishedTransfer(transfer)) {
        delete speedById[transfer.id];
        progressSamples.delete(transfer.id);
      } else {
        speedById[transfer.id] = speed;
      }

      set({
        transfers: upsertTransfer(state.transfers, transfer),
        speedById,
        transfersOpen: state.transfersOpen || !isFinishedTransfer(transfer),
      });

      if (finishedNow && !toastedFinished.has(transfer.id)) {
        toastedFinished.add(transfer.id);
        const name = transfer.localName || baseName(transfer.remotePath);
        if (transfer.state === "done") {
          useUiStore.getState().pushToast({
            kind: "success",
            title:
              transfer.direction === "upload"
                ? `Uploaded ${name}`
                : transfer.direction === "copy"
                  ? `Copied ${name}`
                  : `Downloaded ${name}`,
            message: transfer.remotePath,
          });
          if (transfer.direction === "upload") {
            const dir = parentPath(transfer.remotePath);
            const browser = get().browsers[transfer.serverId];
            if (browser?.currentPath === dir) {
              void get().refresh(transfer.serverId);
            }
          }
        } else if (transfer.state === "error") {
          useUiStore.getState().pushToast({
            kind: "error",
            title:
              transfer.direction === "upload"
                ? `Upload failed: ${name}`
                : transfer.direction === "copy"
                  ? `Copy failed: ${name}`
                  : `Download failed: ${name}`,
            message: transfer.error?.message ?? "Transfer failed",
          });
        }
      }
    },

    toggleTransfersOpen() {
      set((s) => ({ transfersOpen: !s.transfersOpen }));
    },

    setTransfersOpen(open) {
      set({ transfersOpen: open });
    },

    async cancelTransfer(id) {
      await api.sftp.cancelTransfer(id);
    },

    async clearFinished() {
      await api.sftp.clearFinishedTransfers();
      set((state) => ({
        transfers: state.transfers.filter((t) => !isFinishedTransfer(t)),
      }));
      for (const id of [...toastedFinished]) {
        const still = get().transfers.some((t) => t.id === id);
        if (!still) toastedFinished.delete(id);
      }
    },

    async uploadHere(serverId, remoteDir) {
      const queued = await api.sftp.upload(serverId, remoteDir);
      if (queued.length > 0) {
        set((state) => {
          let transfers = state.transfers;
          for (const t of queued) transfers = upsertTransfer(transfers, t);
          return { transfers, transfersOpen: true };
        });
      }
      return queued;
    },

    async uploadDropped(serverId, remoteDir, files) {
      const result = await api.sftp.uploadDropped(serverId, remoteDir, files);
      if (result.transfers.length > 0) {
        set((state) => {
          let transfers = state.transfers;
          for (const t of result.transfers) transfers = upsertTransfer(transfers, t);
          return { transfers, transfersOpen: true };
        });
      }
      return result;
    },

    async downloadFile(serverId, remotePath) {
      const queued = await api.sftp.download(serverId, remotePath);
      if (queued) {
        set((state) => ({
          transfers: upsertTransfer(state.transfers, queued),
          transfersOpen: true,
        }));
      }
      return queued;
    },

    async loadBookmarks(serverId) {
      const list = await api.sftp.listBookmarks(serverId);
      set((s) => ({ bookmarksByServer: { ...s.bookmarksByServer, [serverId]: list } }));
    },
    async loadRecents(serverId) {
      const list = await api.sftp.listRecent(serverId);
      set((s) => ({ recentsByServer: { ...s.recentsByServer, [serverId]: list } }));
    },
    async saveBookmark(input) {
      const bm = await api.sftp.saveBookmark(input);
      await get()
        .loadBookmarks(input.serverId)
        .catch(() => undefined);
      return bm;
    },
    async removeBookmark(serverId, id) {
      await api.sftp.removeBookmark(serverId, id);
      set((s) => ({
        bookmarksByServer: {
          ...s.bookmarksByServer,
          [serverId]: (s.bookmarksByServer[serverId] ?? []).filter((b) => b.id !== id),
        },
      }));
    },
    async recordRecent(input) {
      await api.sftp.recordRecent(input);
      await get()
        .loadRecents(input.serverId)
        .catch(() => undefined);
    },
    async clearRecent(serverId) {
      await api.sftp.clearRecent(serverId);
      set((s) => ({ recentsByServer: { ...s.recentsByServer, [serverId]: [] } }));
    },
    async copyFile(input) {
      const queued = await api.sftp.copy(input);
      set((state) => ({
        transfers: upsertTransfer(state.transfers, queued),
        transfersOpen: true,
      }));
      return queued;
    },
  };
});

export { MeridianApiError };
