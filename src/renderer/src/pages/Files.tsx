import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDownWideNarrow,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Download,
  File,
  FilePlus2,
  FileCode2,
  Folder,
  FolderPlus,
  Home,
  Link2,
  Lock,
  Pencil,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  formatBytes,
  formatDateTime,
  formatDuration,
  formatRate,
  relativeTime,
} from "@shared/format";
import type { SftpEntry } from "@shared/types";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Button } from "../components/ui/Button";
import { Card } from "../components/ui/Card";
import { Checkbox } from "../components/ui/Checkbox";
import { EmptyState } from "../components/ui/EmptyState";
import { Field } from "../components/ui/Field";
import { IconButton } from "../components/ui/IconButton";
import { Input } from "../components/ui/Input";
import { Modal } from "../components/ui/Modal";
import { Skeleton } from "../components/ui/Skeleton";
import { Select } from "../components/ui/Select";
import { Switch } from "../components/ui/Switch";
import { FileEditor } from "../components/files/FileEditor";
import { api, toMeridianError } from "../api/client";
import { copyText, useMediaMaxWidth } from "../lib/hooks";
import {
  aggregateTransfers,
  baseName,
  breadcrumbs,
  computeWindow,
  isBrokenSymlink,
  isSymlinkToDirectory,
  entryIconKind,
  estimateEtaSeconds,
  findExistingNames,
  formatModeOctal,
  formatPermissions,
  isFileDrag,
  modeToPermissionBits,
  parseAbsolutePath,
  parseModeOctal,
  permissionBitsToMode,
  resolveDropFolder,
  transferProgress,
  validateNewName,
  visibleEntries,
  type PermissionBits,
  type PermissionTriplet,
} from "../lib/files";
import { useAppStore } from "../state/app";
import { useFilesStore } from "../state/files";
import { useUiStore } from "../state/ui";
import { ServerSelector } from "./ServerSelector";

const ROW_HEIGHT = 32;
const OVERSCAN = 12;
const NARROW_QUERY = 1100;

type NameDialogKind = "folder" | "file" | "rename";

interface NameDialogState {
  kind: NameDialogKind;
  entry: SftpEntry | null;
  value: string;
  error: string | null;
  busy: boolean;
}

interface PermissionsState {
  entry: SftpEntry;
  bits: PermissionBits;
  octal: string;
  error: string | null;
  busy: boolean;
}

export function Files({ serverId }: { serverId?: string }) {
  const snapshot = useAppStore((s) => s.snapshot);
  const navigate = useUiStore((s) => s.navigate);
  const pushToast = useUiStore((s) => s.pushToast);
  const requestConfirm = useUiStore((s) => s.requestConfirm);
  const servers = snapshot?.servers ?? [];
  const selectedServer = servers.find((s) => s.id === serverId) ?? null;

  const browsers = useFilesStore((s) => s.browsers);
  const transfers = useFilesStore((s) => s.transfers);
  const speedById = useFilesStore((s) => s.speedById);
  const transfersOpen = useFilesStore((s) => s.transfersOpen);
  const ensureServer = useFilesStore((s) => s.ensureServer);
  const seedTransfers = useFilesStore((s) => s.seedTransfers);

  const browser = selectedServer ? browsers[selectedServer.id] : undefined;

  const [pathDraft, setPathDraft] = useState<string | null>(null);
  const [pathError, setPathError] = useState<string | null>(null);
  const [nameDialog, setNameDialog] = useState<NameDialogState | null>(null);
  const [permissions, setPermissions] = useState<PermissionsState | null>(null);
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    entry: SftpEntry;
  } | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(480);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  /* Drag-and-drop upload (T5c): a Files drag is over the window, and the
     folder-row path under the pointer (null = the folder shown). */
  const [dragActive, setDragActive] = useState(false);
  const [dropTargetEntryPath, setDropTargetEntryPath] = useState<string | null>(null);
  const dragCounterRef = useRef(0);

  /* Seed the transfer queue once and initialise the selected server. */
  useEffect(() => {
    void seedTransfers();
  }, [seedTransfers]);

  useEffect(() => {
    if (selectedServer) void ensureServer(selectedServer);
  }, [selectedServer, ensureServer]);

  const currentPath = browser?.currentPath ?? null;

  /* Reset the path draft/scroll window when navigation changes the path
     (render-phase adjustment, per React docs for derived state). */
  const [prevCurrentPath, setPrevCurrentPath] = useState<string | null>(null);
  if (currentPath !== prevCurrentPath) {
    setPrevCurrentPath(currentPath);
    // Keep a draft the user typed before this navigation landed; only clear
    // a draft that still shows the previous path unchanged.
    if (pathDraft !== null && pathDraft === prevCurrentPath) {
      setPathDraft(null);
    }
    setPathError(null);
    setScrollTop(0);
  }

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [currentPath]);

  const pathText = pathDraft ?? currentPath ?? "";

  const visible = useMemo(() => {
    if (!browser?.listing) return [];
    return visibleEntries(browser.listing.entries, {
      filter: browser.filter,
      showHidden: browser.showHidden,
      sortKey: browser.sortKey,
      sortDir: browser.sortDir,
    });
  }, [browser]);

  const narrow = useMediaMaxWidth(NARROW_QUERY);

  /* Reset the scroll window whenever the visible row set changes shape, so a
     stale offset can never hide the (filtered) first rows. Render-phase
     adjustment (like the path draft above) plus a DOM scroll reset. */
  const filterText = browser?.filter ?? "";
  const sortKey = browser?.sortKey ?? "name";
  const sortDir = browser?.sortDir ?? "asc";
  const showHidden = browser?.showHidden ?? false;
  const viewKey = `${currentPath ?? ""}|${filterText}|${sortKey}|${sortDir}|${String(showHidden)}`;
  const [prevViewKey, setPrevViewKey] = useState("");
  if (viewKey !== prevViewKey) {
    setPrevViewKey(viewKey);
    setScrollTop(0);
  }
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, [viewKey]);

  const selectedEntries = useMemo(() => {
    if (!browser || browser.selection.length === 0) return [];
    const byPath = new Map((browser.listing?.entries ?? []).map((e) => [e.path, e]));
    return browser.selection
      .map((p) => byPath.get(p))
      .filter((e): e is SftpEntry => Boolean(e));
  }, [browser]);

  const focusedEntry = useMemo(() => {
    if (!browser?.focusedPath) return null;
    return visible.find((e) => e.path === browser.focusedPath) ?? null;
  }, [browser, visible]);

  /** Guard navigation away from a dirty editor. */
  const confirmDiscardIfDirty = async (): Promise<boolean> => {
    const current = useFilesStore.getState().editor;
    if (!current?.dirty) return true;
    const ok = await requestConfirm({
      title: "Discard unsaved changes?",
      message: `“${baseName(current.path)}” has unsaved changes. Navigating away will discard them.`,
      confirmLabel: "Discard changes",
      destructive: true,
    });
    if (ok) useFilesStore.getState().closeEditor();
    return ok;
  };

  const store = useFilesStore.getState;

  const doNavigate = async (path: string): Promise<void> => {
    if (!selectedServer || !browser) return;
    if (!(await confirmDiscardIfDirty())) return;
    setContextMenu(null);
    await store()
      .navigateTo(selectedServer.id, path)
      .catch((error: unknown) => {
        const err = toMeridianError(error);
        pushToast({
          kind: "error",
          title: "Couldn't open directory",
          message: err.message,
        });
      });
  };

  const doRefresh = async (): Promise<void> => {
    if (!selectedServer) return;
    await store().refresh(selectedServer.id);
    const err = useFilesStore.getState().browsers[selectedServer.id]?.error;
    if (err) {
      pushToast({
        kind: "error",
        title: "Couldn't refresh listing",
        message: err.message,
      });
    }
  };

  /** Retry the failed load (errorPath) or refresh the displayed folder. */
  const retryLoad = async (): Promise<void> => {
    if (!selectedServer) return;
    const errorPath = useFilesStore.getState().browsers[selectedServer.id]?.errorPath;
    if (errorPath) {
      await store()
        .navigateTo(selectedServer.id, errorPath)
        .catch(() => undefined);
    } else {
      await doRefresh();
    }
  };

  /** Dismiss the inline error and restore the path field to the shown folder. */
  const dismissLoadError = (): void => {
    if (!selectedServer) return;
    store().dismissError(selectedServer.id);
    setPathDraft(null);
  };

  const openEntry = async (entry: SftpEntry): Promise<void> => {
    if (!selectedServer) return;
    if (entry.type === "directory" || isSymlinkToDirectory(entry)) {
      // Navigate using the link path itself (the listing keeps that path).
      await doNavigate(entry.path);
      return;
    }
    if (isBrokenSymlink(entry)) {
      pushToast({
        kind: "error",
        title: "Broken link",
        message: `“${entry.name}” points to a target that doesn't exist.`,
      });
      return;
    }
    const activeEditor = useFilesStore.getState().editor;
    if (activeEditor && activeEditor.dirty && activeEditor.path !== entry.path) {
      if (!(await confirmDiscardIfDirty())) return;
    }
    try {
      await store().openFile(selectedServer.id, entry.path);
    } catch (error) {
      const err = toMeridianError(error);
      pushToast({ kind: "error", title: "Couldn't open file", message: err.message });
      useFilesStore.getState().closeEditor();
    }
  };

  const onSelectServer = (id: string): void => {
    void (async () => {
      if (!(await confirmDiscardIfDirty())) return;
      useUiStore.getState().pushRecentServer(id);
      navigate({ name: "files", serverId: id });
    })();
  };

  /* --- selection helpers ------------------------------------------------- */

  const selectEntry = (entry: SftpEntry, event: React.MouseEvent): void => {
    if (!selectedServer || !browser) return;
    const id = selectedServer.id;
    if (event.shiftKey && browser.anchorPath) {
      const anchorIdx = visible.findIndex((e) => e.path === browser.anchorPath);
      const targetIdx = visible.findIndex((e) => e.path === entry.path);
      if (anchorIdx >= 0 && targetIdx >= 0) {
        const [lo, hi] =
          anchorIdx < targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx];
        const range = visible.slice(lo, hi + 1).map((e) => e.path);
        store().setSelection(id, range, entry.path);
        return;
      }
    }
    if (event.ctrlKey || event.metaKey) {
      const has = browser.selection.includes(entry.path);
      const next = has
        ? browser.selection.filter((p) => p !== entry.path)
        : [...browser.selection, entry.path];
      store().setSelection(id, next, entry.path, browser.anchorPath ?? entry.path);
      return;
    }
    store().setSelection(id, [entry.path], entry.path, entry.path);
  };

  const ensureRowVisible = (index: number): void => {
    const el = scrollRef.current;
    if (!el) return;
    const top = index * ROW_HEIGHT;
    const bottom = top + ROW_HEIGHT;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (bottom > el.scrollTop + el.clientHeight) {
      el.scrollTop = bottom - el.clientHeight;
    }
  };

  const moveFocus = (nextIndex: number, extend: boolean): void => {
    if (!selectedServer || visible.length === 0) return;
    const clamped = Math.max(0, Math.min(visible.length - 1, nextIndex));
    const target = visible[clamped]!;
    ensureRowVisible(clamped);
    const id = selectedServer.id;
    const browserNow = useFilesStore.getState().browsers[id];
    if (extend && browserNow?.focusedPath) {
      const anchor = browserNow.anchorPath ?? browserNow.focusedPath;
      const anchorIdx = visible.findIndex((e) => e.path === anchor);
      const [lo, hi] =
        anchorIdx >= 0 && anchorIdx < clamped
          ? [anchorIdx, clamped]
          : [clamped, Math.max(anchorIdx, 0)];
      const range = visible.slice(lo, hi + 1).map((e) => e.path);
      store().setSelection(id, range, target.path, anchor);
    } else {
      store().setSelection(id, [target.path], target.path, target.path);
    }
  };

  /* --- actions ------------------------------------------------------------ */

  const openNameDialog = (
    kind: NameDialogKind,
    entry: SftpEntry | null = null,
  ): void => {
    setNameDialog({
      kind,
      entry,
      value: entry ? entry.name : "",
      error: null,
      busy: false,
    });
  };

  const submitNameDialog = async (): Promise<void> => {
    if (!selectedServer || !browser?.currentPath || !nameDialog) return;
    const validation = validateNewName(nameDialog.value);
    if (validation) {
      setNameDialog({ ...nameDialog, error: validation });
      return;
    }
    setNameDialog({ ...nameDialog, busy: true, error: null });
    const id = selectedServer.id;
    const dir = browser.currentPath;
    try {
      if (nameDialog.kind === "folder") {
        await store().createFolder(id, dir, nameDialog.value);
        pushToast({
          kind: "success",
          title: "Folder created",
          message: nameDialog.value,
        });
        setNameDialog(null);
      } else if (nameDialog.kind === "file") {
        const createdPath = await store().createFile(id, dir, nameDialog.value);
        setNameDialog(null);
        await store().openFile(id, createdPath);
      } else if (nameDialog.entry) {
        await store().renameEntry(id, nameDialog.entry, nameDialog.value);
        pushToast({ kind: "success", title: "Renamed", message: nameDialog.value });
        setNameDialog(null);
      }
    } catch (error) {
      const err = toMeridianError(error);
      setNameDialog((prev) =>
        prev ? { ...prev, busy: false, error: err.message } : prev,
      );
    }
  };

  const deleteEntries = async (entries: SftpEntry[]): Promise<void> => {
    if (!selectedServer || entries.length === 0) return;
    const id = selectedServer.id;
    const confirmed = await requestConfirm({
      title:
        entries.length === 1
          ? `Delete “${entries[0]!.name}”?`
          : `Delete ${entries.length} items?`,
      message:
        entries.length === 1
          ? "This permanently deletes the item on the server. This cannot be undone."
          : "These items are permanently deleted on the server. This cannot be undone.",
      confirmLabel: entries.length === 1 ? "Delete" : `Delete ${entries.length} items`,
      destructive: true,
    });
    if (!confirmed) return;
    setContextMenu(null);
    for (const entry of entries) {
      try {
        await store().removeEntry(id, entry.path, false);
      } catch (error) {
        const err = toMeridianError(error);
        const notEmpty = err.code === "CONFLICT" && /not empty/i.test(err.message);
        if (notEmpty && entry.type === "directory") {
          const recursive = await requestConfirm({
            title: `“${entry.name}” is not empty`,
            message: `Delete everything inside “${entry.name}”, then the folder itself? This cannot be undone.`,
            confirmLabel: "Delete everything inside",
            destructive: true,
          });
          if (!recursive) continue;
          try {
            await store().removeEntry(id, entry.path, true);
            pushToast({ kind: "success", title: "Deleted", message: entry.name });
          } catch (retryError) {
            const retryErr = toMeridianError(retryError);
            pushToast({
              kind: "error",
              title: "Couldn't delete",
              message: retryErr.message,
            });
          }
          continue;
        }
        pushToast({ kind: "error", title: "Couldn't delete", message: err.message });
      }
    }
    await store().refresh(id);
  };

  const openPermissions = (entry: SftpEntry): void => {
    setPermissions({
      entry,
      bits: modeToPermissionBits(entry.mode),
      octal: formatModeOctal(entry.mode),
      error: null,
      busy: false,
    });
    setContextMenu(null);
  };

  const submitPermissions = async (): Promise<void> => {
    if (!selectedServer || !permissions) return;
    const mode = parseModeOctal(permissions.octal);
    if (mode === null) {
      setPermissions({
        ...permissions,
        error: "Enter 3–4 octal digits, e.g. 755 or 4755",
      });
      return;
    }
    setPermissions({ ...permissions, busy: true, error: null });
    try {
      await store().chmodEntry(selectedServer.id, permissions.entry.path, mode);
      pushToast({
        kind: "success",
        title: "Permissions updated",
        message: `${permissions.entry.name} → ${formatModeOctal(mode)}`,
      });
      setPermissions(null);
    } catch (error) {
      const err = toMeridianError(error);
      setPermissions((prev) =>
        prev ? { ...prev, busy: false, error: err.message } : prev,
      );
    }
  };

  const downloadEntries = async (entries: SftpEntry[]): Promise<void> => {
    if (!selectedServer) return;
    setContextMenu(null);
    for (const entry of entries) {
      if (
        entry.type === "directory" ||
        isSymlinkToDirectory(entry) ||
        isBrokenSymlink(entry)
      ) {
        continue;
      }
      try {
        await store().downloadFile(selectedServer.id, entry.path);
      } catch (error) {
        const err = toMeridianError(error);
        pushToast({ kind: "error", title: "Couldn't download", message: err.message });
      }
    }
  };

  const handleUpload = async (): Promise<void> => {
    if (!selectedServer || !currentPath) return;
    try {
      await store().uploadHere(selectedServer.id, currentPath);
    } catch (error) {
      const err = toMeridianError(error);
      pushToast({
        kind: "error",
        title: "Couldn't start upload",
        message: err.message,
      });
    }
  };

  /* --- drag-and-drop upload (T5c) ------------------------------------------ */

  /** Folder the current drag would land in (row under pointer, else shown). */
  const dropTargetEntry = (): SftpEntry | null => {
    if (!dropTargetEntryPath || !browser) return null;
    return browser.listing?.entries.find((e) => e.path === dropTargetEntryPath) ?? null;
  };
  const dragTargetDir = resolveDropFolder(
    browser?.currentPath ?? "/",
    dropTargetEntry(),
  );

  const handleFilesDrop = async (event: DragEvent): Promise<void> => {
    const transfer = event.dataTransfer;
    if (!transfer) return;
    const files = Array.from(transfer.files ?? []);
    if (files.length === 0) return;
    const serverId = selectedServer?.id;
    const current = browser?.currentPath;
    if (!serverId || !current) {
      pushToast({
        kind: "warning",
        title: "Open a folder first",
        message: "Choose a server and folder, then drop files to upload them.",
      });
      return;
    }
    // Resolve the folder row under the pointer (if any) against the
    // freshest store state, not this render's possibly-stale browser.
    const targetEl =
      event.target instanceof Element ? event.target.closest("[data-drop-path]") : null;
    const targetPath = targetEl?.getAttribute("data-drop-path") ?? null;
    const freshBrowser = useFilesStore.getState().browsers[serverId];
    const freshCurrent = freshBrowser?.currentPath ?? current;
    const targetEntry = targetPath
      ? (freshBrowser?.listing?.entries.find((e) => e.path === targetPath) ?? null)
      : null;
    const targetDir = resolveDropFolder(freshCurrent, targetEntry);

    let targetEntries: SftpEntry[];
    if (targetDir === freshCurrent) {
      targetEntries = freshBrowser?.listing?.entries ?? [];
    } else {
      try {
        targetEntries = (await api.sftp.list(serverId, targetDir)).entries;
      } catch (error) {
        const err = toMeridianError(error);
        pushToast({
          kind: "error",
          title: "Couldn't check the drop folder",
          message: err.message,
        });
        return;
      }
    }

    // The picker upload (and the transfer engine behind it) replaces a
    // same-named remote file, so say so before uploading dropped files.
    const duplicates = findExistingNames(
      files.map((f) => f.name),
      targetEntries,
    );
    if (duplicates.length > 0) {
      const confirmed = await requestConfirm({
        title:
          duplicates.length === 1
            ? "Replace an existing file?"
            : `Replace ${duplicates.length} existing files?`,
        message: `These files already exist in ${targetDir} and will be replaced: ${duplicates.join(", ")}`,
        confirmLabel: "Replace and upload",
        destructive: true,
      });
      if (!confirmed) return;
    }

    try {
      const result = await store().uploadDropped(serverId, targetDir, files);
      if (result.skipped.length > 0) {
        pushToast({
          kind: "warning",
          title:
            result.skipped.length === 1
              ? "1 item skipped"
              : `${result.skipped.length} items skipped`,
          message: result.skipped.map((s) => `${s.name} — ${s.reason}`).join("\n"),
        });
      }
    } catch (error) {
      const err = toMeridianError(error);
      pushToast({
        kind: "error",
        title: "Couldn't upload dropped files",
        message: err.message,
      });
    }
  };

  // Always call the latest render's drop handler from the window listeners
  // below (attached once), so server/path/listing are never stale.
  const dropHandlerRef = useRef<(event: DragEvent) => Promise<void>>(
    async () => undefined,
  );
  useEffect(() => {
    dropHandlerRef.current = handleFilesDrop;
  });

  useEffect(() => {
    const targetEntryPathOf = (event: DragEvent): string | null => {
      if (!(event.target instanceof Element)) return null;
      return (
        event.target.closest("[data-drop-path]")?.getAttribute("data-drop-path") ?? null
      );
    };
    const onDragEnter = (event: DragEvent): void => {
      if (!isFileDrag(event.dataTransfer)) return;
      dragCounterRef.current += 1;
      setDragActive(true);
      setDropTargetEntryPath(targetEntryPathOf(event));
    };
    const onDragOver = (event: DragEvent): void => {
      if (!isFileDrag(event.dataTransfer)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      setDragActive(true);
      const path = targetEntryPathOf(event);
      setDropTargetEntryPath((prev) => (prev === path ? prev : path));
    };
    const onDragLeave = (event: DragEvent): void => {
      if (!isFileDrag(event.dataTransfer)) return;
      dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
      if (dragCounterRef.current === 0) {
        setDragActive(false);
        setDropTargetEntryPath(null);
      }
    };
    const onDrop = (event: DragEvent): void => {
      dragCounterRef.current = 0;
      setDragActive(false);
      setDropTargetEntryPath(null);
      if (!isFileDrag(event.dataTransfer)) return;
      event.preventDefault();
      void dropHandlerRef.current(event);
    };
    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, []);

  const handleCopyPath = async (entry: SftpEntry): Promise<void> => {
    const ok = await copyText(entry.path);
    pushToast({
      kind: ok ? "success" : "error",
      title: ok ? "Path copied" : "Couldn't copy path",
      message: ok ? entry.path : "Clipboard unavailable.",
    });
    setContextMenu(null);
  };

  /* --- path bar ------------------------------------------------------------ */

  const submitPath = async (): Promise<void> => {
    const parsed = parseAbsolutePath(pathText);
    if (!parsed.ok) {
      setPathError(parsed.error);
      return;
    }
    setPathError(null);
    await doNavigate(parsed.path);
  };

  /* --- keyboard ------------------------------------------------------------ */

  const onTableKeyDown = (event: React.KeyboardEvent): void => {
    if (!selectedServer || !browser) return;
    const target = event.target as HTMLElement;
    if (
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement ||
      target.isContentEditable
    ) {
      return;
    }
    const id = selectedServer.id;
    const focusedIdx = browser.focusedPath
      ? visible.findIndex((e) => e.path === browser.focusedPath)
      : -1;

    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
      event.preventDefault();
      const paths = visible.map((e) => e.path);
      store().setSelection(
        id,
        paths,
        visible[visible.length - 1]?.path ?? null,
        visible[0]?.path ?? null,
      );
      return;
    }
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        moveFocus(focusedIdx < 0 ? 0 : focusedIdx + 1, event.shiftKey);
        break;
      case "ArrowUp":
        event.preventDefault();
        moveFocus(focusedIdx < 0 ? visible.length - 1 : focusedIdx - 1, event.shiftKey);
        break;
      case "Home":
        event.preventDefault();
        moveFocus(0, event.shiftKey);
        break;
      case "End":
        event.preventDefault();
        moveFocus(visible.length - 1, event.shiftKey);
        break;
      case "PageDown":
        event.preventDefault();
        moveFocus(
          (focusedIdx < 0 ? 0 : focusedIdx) +
            Math.max(1, Math.floor(viewportHeight / ROW_HEIGHT)),
          event.shiftKey,
        );
        break;
      case "PageUp":
        event.preventDefault();
        moveFocus(
          (focusedIdx < 0 ? 0 : focusedIdx) -
            Math.max(1, Math.floor(viewportHeight / ROW_HEIGHT)),
          event.shiftKey,
        );
        break;
      case "Enter": {
        const entry = focusedIdx >= 0 ? visible[focusedIdx] : focusedEntry;
        if (entry) {
          event.preventDefault();
          void openEntry(entry);
        }
        break;
      }
      case "Backspace":
        event.preventDefault();
        void (async () => {
          if (!(await confirmDiscardIfDirty())) return;
          await store()
            .goUp(id)
            .catch(() => undefined);
        })();
        break;
      case "F2": {
        const entry = focusedIdx >= 0 ? visible[focusedIdx] : focusedEntry;
        if (entry) {
          event.preventDefault();
          openNameDialog("rename", entry);
        }
        break;
      }
      case "Delete": {
        const targets =
          selectedEntries.length > 0
            ? selectedEntries
            : focusedEntry
              ? [focusedEntry]
              : [];
        if (targets.length > 0) {
          event.preventDefault();
          void deleteEntries(targets);
        }
        break;
      }
      case "Escape":
        store().clearSelection(id);
        setContextMenu(null);
        break;
      default:
        break;
    }
  };

  /* --- windowing ----------------------------------------------------------- */

  const windowRange = computeWindow({
    scrollTop,
    viewportHeight,
    rowHeight: ROW_HEIGHT,
    rowCount: visible.length,
    overscan: OVERSCAN,
  });
  const windowedRows = visible.slice(windowRange.startIndex, windowRange.endIndex);

  const onScroll = (event: React.UIEvent<HTMLDivElement>): void => {
    setScrollTop(event.currentTarget.scrollTop);
    setViewportHeight(event.currentTarget.clientHeight || 480);
  };

  const onContextMenuRow = (event: React.MouseEvent, entry: SftpEntry): void => {
    event.preventDefault();
    if (!selectedServer || !browser) return;
    if (!browser.selection.includes(entry.path)) {
      store().setSelection(selectedServer.id, [entry.path], entry.path, entry.path);
    }
    setContextMenu({ x: event.clientX, y: event.clientY, entry });
  };

  const renderEntryIcon = (entry: SftpEntry): React.ReactNode => {
    switch (entryIconKind(entry)) {
      case "folder":
        return <Folder size={16} aria-hidden="true" />;
      case "symlink":
        return <Link2 size={16} aria-hidden="true" />;
      case "code":
        return <FileCode2 size={16} aria-hidden="true" />;
      case "other":
        return <Lock size={16} aria-hidden="true" />;
      default:
        return <File size={16} aria-hidden="true" />;
    }
  };

  const sortHeader = (
    label: string,
    key: "name" | "size" | "modified",
  ): React.ReactNode => {
    if (!browser) return label;
    const active = browser.sortKey === key;
    return (
      <button
        type="button"
        className="files-sort-btn"
        onClick={() => selectedServer && store().setSort(selectedServer.id, key)}
        aria-label={`Sort by ${label}`}
      >
        {label}
        {active ? (
          browser.sortDir === "asc" ? (
            <ChevronUp size={12} aria-hidden="true" />
          ) : (
            <ChevronDown size={12} aria-hidden="true" />
          )
        ) : (
          <ArrowDownWideNarrow size={12} aria-hidden="true" />
        )}
      </button>
    );
  };

  const aggregate = aggregateTransfers(transfers);
  const authOrHostKeyError =
    browser?.error &&
    (browser.error.code === "HOST_KEY_UNKNOWN" ||
      browser.error.code === "HOST_KEY_MISMATCH" ||
      browser.error.code === "AUTH_FAILED");

  return (
    <Page transitionKey="files">
      <PageHeader
        eyebrow="Operate"
        title="Files"
        subtitle={
          selectedServer
            ? `${selectedServer.name} · ${selectedServer.username}@${selectedServer.host}`
            : "Browse, edit and transfer files over SFTP"
        }
      />
      <div className="page__body">
        <div className="split-layout">
          {narrow ? null : (
            <ServerSelector
              servers={servers}
              selectedId={selectedServer?.id ?? null}
              onSelect={onSelectServer}
              label="Server"
            />
          )}
          <div className="files-panel">
            {narrow && servers.length > 0 ? (
              <div className="files-server-compact" data-testid="files-server-select">
                <Select
                  label="Server"
                  value={selectedServer?.id ?? ""}
                  options={servers.map((s) => ({
                    value: s.id,
                    label: s.name,
                    description: `${s.username}@${s.host}`,
                  }))}
                  placeholder="Choose a server…"
                  onChange={onSelectServer}
                />
              </div>
            ) : null}
            {!selectedServer ? (
              <Card className="feature-panel">
                <EmptyState
                  icon={<Folder size={36} />}
                  title="Choose a server to browse files"
                  body={
                    narrow
                      ? "Pick a server above to browse its files over SFTP."
                      : "Pick a server on the left to browse its files over SFTP."
                  }
                />
              </Card>
            ) : (
              <>
                {/* Path bar */}
                <div className="files-pathbar">
                  <div className="files-pathbar__nav">
                    <IconButton
                      label="Back"
                      icon={<ChevronRight size={16} className="files-flip" />}
                      disabled={
                        !browser || browser.historyIndex <= 0 || browser.loading
                      }
                      onClick={() =>
                        void (async () => {
                          if (!(await confirmDiscardIfDirty())) return;
                          await store()
                            .goBack(selectedServer.id)
                            .catch(() => undefined);
                        })()
                      }
                      data-testid="files-back"
                    />
                    <IconButton
                      label="Forward"
                      icon={<ChevronRight size={16} />}
                      disabled={
                        !browser ||
                        browser.historyIndex < 0 ||
                        browser.historyIndex >= browser.history.length - 1 ||
                        browser.loading
                      }
                      onClick={() =>
                        void (async () => {
                          if (!(await confirmDiscardIfDirty())) return;
                          await store()
                            .goForward(selectedServer.id)
                            .catch(() => undefined);
                        })()
                      }
                      data-testid="files-forward"
                    />
                    <IconButton
                      label="Up one level"
                      icon={<ArrowUp size={16} />}
                      disabled={!browser?.currentPath || browser.currentPath === "/"}
                      onClick={() =>
                        void (async () => {
                          if (!(await confirmDiscardIfDirty())) return;
                          await store()
                            .goUp(selectedServer.id)
                            .catch(() => undefined);
                        })()
                      }
                      data-testid="files-up"
                    />
                    <IconButton
                      label="Home directory"
                      icon={<Home size={16} />}
                      onClick={() =>
                        void (async () => {
                          if (!(await confirmDiscardIfDirty())) return;
                          await store()
                            .goHome(selectedServer.id)
                            .catch((error: unknown) => {
                              const err = toMeridianError(error);
                              pushToast({
                                kind: "error",
                                title: "Couldn't open home",
                                message: err.message,
                              });
                            });
                        })()
                      }
                      data-testid="files-home"
                    />
                    <IconButton
                      label="Refresh"
                      icon={<RefreshCw size={16} />}
                      disabled={!browser?.currentPath || browser.loading}
                      onClick={() => void doRefresh()}
                      data-testid="files-refresh"
                    />
                  </div>
                  <div className="files-pathbar__main">
                    {currentPath ? (
                      <nav
                        className="files-breadcrumbs"
                        aria-label="Directory breadcrumbs"
                        data-testid="files-breadcrumbs"
                      >
                        {breadcrumbs(currentPath).map((crumb, i, arr) => (
                          <span key={crumb.path} className="files-breadcrumb-wrap">
                            {i > 0 ? (
                              <ChevronRight
                                size={12}
                                aria-hidden="true"
                                className="files-breadcrumb-sep"
                              />
                            ) : null}
                            <button
                              type="button"
                              className={`files-breadcrumb${i === arr.length - 1 ? " files-breadcrumb--current" : ""}`}
                              onClick={() => void doNavigate(crumb.path)}
                              aria-current={i === arr.length - 1 ? "page" : undefined}
                              data-testid={`breadcrumb-${crumb.path}`}
                            >
                              {crumb.label}
                            </button>
                          </span>
                        ))}
                      </nav>
                    ) : null}
                    <div className="files-pathbar__field">
                      <label className="sr-only" htmlFor="files-path-input">
                        Remote path
                      </label>
                      <Input
                        id="files-path-input"
                        className="files-path-input"
                        mono
                        value={pathText}
                        invalid={pathError !== null}
                        placeholder="/absolute/path"
                        onChange={(e) => {
                          setPathDraft(e.target.value);
                          setPathError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void submitPath();
                          }
                        }}
                        data-testid="files-path-input"
                      />
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => void submitPath()}
                        data-testid="files-path-go"
                      >
                        Go
                      </Button>
                    </div>
                    {pathError ? (
                      <p
                        className="files-pathbar__error"
                        role="alert"
                        data-testid="files-path-error"
                      >
                        {pathError}
                      </p>
                    ) : null}
                  </div>
                  <div className="files-pathbar__filter">
                    <Search size={14} aria-hidden="true" />
                    <Input
                      type="search"
                      placeholder="Filter…"
                      value={browser?.filter ?? ""}
                      onChange={(e) =>
                        selectedServer &&
                        store().setFilter(selectedServer.id, e.target.value)
                      }
                      aria-label="Filter files by name"
                      data-testid="files-filter"
                    />
                    <Switch
                      checked={browser?.showHidden ?? false}
                      onChange={(checked) =>
                        selectedServer &&
                        store().setShowHidden(selectedServer.id, checked)
                      }
                      label="Hidden"
                      aria-label="Show hidden files"
                      id="files-show-hidden"
                    />
                  </div>
                </div>

                {/* Actions toolbar */}
                <div className="files-actions" role="toolbar" aria-label="File actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    leftIcon={<FolderPlus size={15} />}
                    disabled={!currentPath}
                    onClick={() => openNameDialog("folder")}
                    data-testid="files-new-folder"
                  >
                    New folder
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    leftIcon={<FilePlus2 size={15} />}
                    disabled={!currentPath}
                    onClick={() => openNameDialog("file")}
                    data-testid="files-new-file"
                  >
                    New file
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    leftIcon={<Pencil size={15} />}
                    disabled={selectedEntries.length !== 1}
                    onClick={() =>
                      selectedEntries[0] && openNameDialog("rename", selectedEntries[0])
                    }
                    data-testid="files-rename"
                  >
                    Rename
                  </Button>
                  <Button
                    variant="danger"
                    size="sm"
                    leftIcon={<Trash2 size={15} />}
                    disabled={selectedEntries.length === 0}
                    onClick={() => void deleteEntries(selectedEntries)}
                    data-testid="files-delete"
                  >
                    Delete
                    {selectedEntries.length > 1 ? ` (${selectedEntries.length})` : ""}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    leftIcon={<Lock size={15} />}
                    disabled={selectedEntries.length !== 1}
                    onClick={() =>
                      selectedEntries[0] && openPermissions(selectedEntries[0])
                    }
                    data-testid="files-permissions"
                  >
                    Permissions
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    leftIcon={<Download size={15} />}
                    disabled={
                      selectedEntries.length === 0 ||
                      selectedEntries.every(
                        (e) =>
                          e.type === "directory" ||
                          isSymlinkToDirectory(e) ||
                          isBrokenSymlink(e),
                      )
                    }
                    onClick={() => void downloadEntries(selectedEntries)}
                    data-testid="files-download"
                  >
                    Download
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    leftIcon={<Upload size={15} />}
                    disabled={!currentPath}
                    onClick={() => void handleUpload()}
                    data-testid="files-upload"
                  >
                    Upload here
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    leftIcon={<Copy size={15} />}
                    disabled={selectedEntries.length !== 1}
                    onClick={() =>
                      selectedEntries[0] && void handleCopyPath(selectedEntries[0])
                    }
                    data-testid="files-copy-path"
                  >
                    Copy path
                  </Button>
                </div>

                {/* Listing / error */}
                {browser?.error && !browser.listing ? (
                  <div className="files-error" role="alert" data-testid="files-error">
                    <h3>Couldn't list this directory</h3>
                    <p>
                      <span className="mono">{browser.error.code}</span> —{" "}
                      {browser.error.message}
                    </p>
                    <div className="files-error__actions">
                      <Button
                        variant="primary"
                        size="sm"
                        leftIcon={<RefreshCw size={14} />}
                        onClick={() => void retryLoad()}
                        data-testid="files-error-retry"
                      >
                        Retry
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={dismissLoadError}
                        data-testid="files-error-dismiss"
                      >
                        Dismiss
                      </Button>
                      {authOrHostKeyError ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            navigate({ name: "server", id: selectedServer.id })
                          }
                          data-testid="files-error-edit-server"
                        >
                          Edit server
                        </Button>
                      ) : null}
                    </div>
                  </div>
                ) : browser?.loading && !browser?.listing ? (
                  <div className="files-table-wrap" data-testid="files-loading">
                    <Skeleton lines={8} />
                  </div>
                ) : (
                  <>
                    {browser?.error && browser.listing ? (
                      <div
                        className="files-inline-error"
                        role="alert"
                        data-testid="files-inline-error"
                      >
                        <AlertTriangle size={16} aria-hidden="true" />
                        <span className="files-inline-error__message">
                          <span className="mono">{browser.error.code}</span> —{" "}
                          {browser.error.message}
                          {browser.errorPath ? (
                            <>
                              {" "}
                              <span className="mono muted">{browser.errorPath}</span>
                            </>
                          ) : null}
                        </span>
                        <Button
                          variant="secondary"
                          size="sm"
                          leftIcon={<RefreshCw size={13} />}
                          onClick={() => void retryLoad()}
                          data-testid="files-error-retry-inline"
                        >
                          Retry
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={dismissLoadError}
                          data-testid="files-error-dismiss-inline"
                        >
                          Dismiss
                        </Button>
                      </div>
                    ) : null}
                    <div className="files-table-outer">
                      <div
                        className={`files-table-wrap${browser?.loading ? " files-table-wrap--loading" : ""}`}
                        ref={scrollRef}
                        onScroll={onScroll}
                        onKeyDown={onTableKeyDown}
                        tabIndex={0}
                        role="region"
                        aria-busy={browser?.loading || undefined}
                        aria-label="Files in current directory. Use arrow keys to move, Enter to open."
                        data-testid="files-table-scroll"
                      >
                        <div
                          className="files-table-inner"
                          style={{
                            paddingTop: windowRange.topPad,
                            paddingBottom: windowRange.bottomPad,
                          }}
                        >
                          <div data-testid="files-table">
                            <table className="data-table files-table">
                              <colgroup>
                                <col className="files-col-name" />
                                <col className="files-col-size" />
                                <col className="files-col-perms" />
                                <col className="files-col-owner" />
                                <col className="files-col-modified" />
                              </colgroup>
                              <thead>
                                <tr>
                                  <th
                                    scope="col"
                                    aria-sort={
                                      browser?.sortKey === "name"
                                        ? browser.sortDir === "asc"
                                          ? "ascending"
                                          : "descending"
                                        : "none"
                                    }
                                  >
                                    {sortHeader("Name", "name")}
                                  </th>
                                  <th
                                    scope="col"
                                    className="data-table__num"
                                    aria-sort={
                                      browser?.sortKey === "size"
                                        ? browser.sortDir === "asc"
                                          ? "ascending"
                                          : "descending"
                                        : "none"
                                    }
                                  >
                                    {sortHeader("Size", "size")}
                                  </th>
                                  <th scope="col">Permissions</th>
                                  <th scope="col" className="files-col-owner">
                                    Owner
                                  </th>
                                  <th
                                    scope="col"
                                    aria-sort={
                                      browser?.sortKey === "modified"
                                        ? browser.sortDir === "asc"
                                          ? "ascending"
                                          : "descending"
                                        : "none"
                                    }
                                  >
                                    {sortHeader("Modified", "modified")}
                                  </th>
                                </tr>
                              </thead>
                              <tbody>
                                {visible.length === 0 ? (
                                  <tr className="data-table__empty-row">
                                    <td colSpan={5}>
                                      <EmptyState
                                        compact
                                        icon={<Folder size={24} />}
                                        title={
                                          (browser?.listing?.entries.length ?? 0) === 0
                                            ? "This directory is empty"
                                            : "No files match your filter"
                                        }
                                        body={
                                          (browser?.listing?.entries.length ?? 0) === 0
                                            ? "Create a folder or file, or upload something here."
                                            : undefined
                                        }
                                        action={
                                          (browser?.listing?.entries.length ?? 0) >
                                          0 ? (
                                            <Button
                                              variant="secondary"
                                              size="sm"
                                              onClick={() =>
                                                store().setFilter(selectedServer.id, "")
                                              }
                                              data-testid="files-clear-filter"
                                            >
                                              Clear filter
                                            </Button>
                                          ) : undefined
                                        }
                                      />
                                    </td>
                                  </tr>
                                ) : (
                                  <>
                                    {windowedRows.map((entry) => {
                                      const isSelected = browser?.selection.includes(
                                        entry.path,
                                      );
                                      const isFocused =
                                        browser?.focusedPath === entry.path;
                                      return (
                                        <tr
                                          key={entry.path}
                                          data-testid={`file-row-${entry.path}`}
                                          data-path={entry.path}
                                          data-drop-path={entry.path}
                                          className={`files-table__row${isSelected ? " files-table__row--selected" : ""}${isFocused ? " files-table__row--focused" : ""}${dragActive && dropTargetEntryPath === entry.path && (entry.type === "directory" || isSymlinkToDirectory(entry)) ? " files-table__row--drop-target" : ""}`}
                                          style={{ height: ROW_HEIGHT }}
                                          aria-selected={isSelected || undefined}
                                          onClick={(event) => {
                                            selectEntry(entry, event);
                                            // Give the table keyboard focus.
                                            scrollRef.current?.focus({
                                              preventScroll: true,
                                            });
                                          }}
                                          onDoubleClick={() => void openEntry(entry)}
                                          onContextMenu={(event) =>
                                            onContextMenuRow(event, entry)
                                          }
                                        >
                                          <td className="files-table__name">
                                            <span
                                              className="files-table__icon"
                                              aria-hidden="true"
                                            >
                                              {renderEntryIcon(entry)}
                                            </span>
                                            <span className="files-table__label">
                                              {isBrokenSymlink(entry)
                                                ? entry.linkTarget
                                                  ? `${entry.name} → ${entry.linkTarget} (Broken link)`
                                                  : `${entry.name} (Broken link)`
                                                : entry.type === "symlink" &&
                                                    entry.linkTarget
                                                  ? `${entry.name} → ${entry.linkTarget}`
                                                  : entry.name}
                                            </span>
                                          </td>
                                          <td className="data-table__num mono">
                                            {entry.type === "directory"
                                              ? "—"
                                              : formatBytes(entry.size)}
                                          </td>
                                          <td className="mono files-table__perms">
                                            {formatPermissions(entry.mode, entry.type)}
                                          </td>
                                          <td className="mono files-col-owner">
                                            {entry.uid}:{entry.gid}
                                          </td>
                                          <td
                                            className="files-table__modified"
                                            title={formatDateTime(entry.modifiedAt)}
                                          >
                                            {relativeTime(entry.modifiedAt)}
                                          </td>
                                        </tr>
                                      );
                                    })}
                                  </>
                                )}
                              </tbody>
                            </table>
                          </div>
                        </div>
                      </div>
                      {dragActive && browser?.currentPath ? (
                        <div
                          className="files-drop-overlay"
                          data-testid="files-drop-overlay"
                          role="status"
                          aria-live="polite"
                        >
                          <Upload size={22} aria-hidden="true" />
                          <span>
                            Drop to upload to{" "}
                            <span className="mono">{dragTargetDir}</span>
                          </span>
                        </div>
                      ) : null}
                      {browser?.loading && browser.listing ? (
                        <div
                          className="files-loading-overlay"
                          data-testid="files-loading-overlay"
                          role="status"
                        >
                          <RefreshCw
                            size={18}
                            className="files-loading-overlay__icon"
                            aria-hidden="true"
                          />
                          <span>
                            Loading{" "}
                            <span className="mono">
                              {browser.pendingPath ?? currentPath}
                            </span>
                            …
                          </span>
                        </div>
                      ) : null}
                    </div>
                    <p
                      className="files-status muted small"
                      data-testid="files-status"
                      aria-live="polite"
                    >
                      {browser?.listing
                        ? `${visible.length} item${visible.length === 1 ? "" : "s"}`
                        : ""}
                      {selectedEntries.length > 0
                        ? ` · ${selectedEntries.length} selected`
                        : ""}
                      {browser?.loading ? " · Loading…" : ""}
                    </p>
                  </>
                )}

                {/* Transfers */}
                <section
                  className="files-transfers"
                  data-testid="transfers-panel"
                  aria-label="Transfers"
                >
                  <button
                    type="button"
                    className="files-transfers__head"
                    aria-expanded={transfersOpen}
                    onClick={() => store().toggleTransfersOpen()}
                    data-testid="transfers-toggle"
                  >
                    <ChevronDown
                      size={15}
                      aria-hidden="true"
                      className={transfersOpen ? "" : "files-flip"}
                    />
                    <span>Transfers</span>
                    {transfers.length > 0 ? (
                      <span
                        className="files-transfers__badge"
                        data-testid="transfers-count"
                      >
                        {aggregate.activeCount > 0
                          ? `${aggregate.activeCount} active`
                          : `${transfers.length} total`}
                      </span>
                    ) : null}
                  </button>
                  {transfersOpen ? (
                    <div className="files-transfers__body">
                      {transfers.length === 0 ? (
                        <p className="muted small">
                          No transfers yet. Uploads and downloads will appear here.
                        </p>
                      ) : (
                        <>
                          <ul className="files-transfers__list">
                            {transfers.map((transfer) => {
                              const fraction = transferProgress(transfer);
                              const percent =
                                fraction !== null ? Math.round(fraction * 100) : null;
                              const speed = speedById[transfer.id] ?? 0;
                              const eta =
                                transfer.state === "running" && transfer.bytesTotal > 0
                                  ? estimateEtaSeconds(
                                      Math.max(
                                        0,
                                        transfer.bytesTotal - transfer.bytesDone,
                                      ),
                                      speed,
                                    )
                                  : null;
                              return (
                                <li
                                  key={transfer.id}
                                  className="files-transfer"
                                  data-testid={`transfer-row-${transfer.id}`}
                                  data-state={transfer.state}
                                >
                                  <span
                                    className="files-transfer__icon"
                                    aria-hidden="true"
                                  >
                                    {transfer.direction === "upload" ? (
                                      <Upload size={14} />
                                    ) : (
                                      <Download size={14} />
                                    )}
                                  </span>
                                  <div className="files-transfer__main">
                                    <div className="files-transfer__top">
                                      <span className="files-transfer__name">
                                        {transfer.localName}
                                      </span>
                                      <span
                                        className={`files-transfer__state files-transfer__state--${transfer.state}`}
                                        data-testid={`transfer-state-${transfer.id}`}
                                      >
                                        {transfer.state === "running" &&
                                        percent !== null
                                          ? `${percent}%`
                                          : transfer.state}
                                      </span>
                                    </div>
                                    <div
                                      className="files-transfer__path mono"
                                      title={transfer.remotePath}
                                    >
                                      {transfer.remotePath}
                                    </div>
                                    <div
                                      className="files-transfer__bar"
                                      role="progressbar"
                                      aria-valuemin={0}
                                      aria-valuemax={100}
                                      aria-valuenow={percent ?? undefined}
                                      aria-label={`Transfer ${transfer.localName} ${transfer.state}`}
                                    >
                                      <span
                                        className="files-transfer__fill"
                                        style={{
                                          width: `${percent ?? (transfer.state === "done" ? 100 : 0)}%`,
                                        }}
                                      />
                                    </div>
                                    <div className="files-transfer__meta mono">
                                      <span>
                                        {formatBytes(transfer.bytesDone)}
                                        {transfer.bytesTotal > 0
                                          ? ` / ${formatBytes(transfer.bytesTotal)}`
                                          : ""}
                                      </span>
                                      {transfer.state === "running" && speed > 0 ? (
                                        <span>
                                          {formatRate(speed)}
                                          {eta !== null
                                            ? ` · ~${formatDuration(eta)} left`
                                            : ""}
                                        </span>
                                      ) : null}
                                    </div>
                                    {transfer.state === "error" && transfer.error ? (
                                      <p className="files-transfer__error" role="alert">
                                        {transfer.error.code}: {transfer.error.message}
                                      </p>
                                    ) : null}
                                  </div>
                                  {transfer.state === "queued" ||
                                  transfer.state === "running" ? (
                                    <Button
                                      variant="ghost"
                                      size="sm"
                                      onClick={() =>
                                        void store()
                                          .cancelTransfer(transfer.id)
                                          .catch((error: unknown) => {
                                            const err = toMeridianError(error);
                                            pushToast({
                                              kind: "error",
                                              title: "Couldn't cancel transfer",
                                              message: err.message,
                                            });
                                          })
                                      }
                                      data-testid={`transfer-cancel-${transfer.id}`}
                                    >
                                      Cancel
                                    </Button>
                                  ) : null}
                                </li>
                              );
                            })}
                          </ul>
                          <div className="files-transfers__foot">
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() =>
                                void store()
                                  .clearFinished()
                                  .catch((error: unknown) => {
                                    const err = toMeridianError(error);
                                    pushToast({
                                      kind: "error",
                                      title: "Couldn't clear transfers",
                                      message: err.message,
                                    });
                                  })
                              }
                              data-testid="transfers-clear-finished"
                            >
                              Clear finished
                            </Button>
                          </div>
                        </>
                      )}
                    </div>
                  ) : null}
                </section>
              </>
            )}
          </div>
        </div>
      </div>

      <FileEditor />

      {nameDialog ? (
        <NameDialog
          state={nameDialog}
          onChange={(value) =>
            setNameDialog((prev) => (prev ? { ...prev, value, error: null } : prev))
          }
          onClose={() => setNameDialog(null)}
          onSubmit={() => void submitNameDialog()}
        />
      ) : null}

      {permissions ? (
        <PermissionsDialog
          state={permissions}
          onBitsChange={(bits) =>
            setPermissions((prev) =>
              prev
                ? { ...prev, bits, octal: formatModeOctal(permissionBitsToMode(bits)) }
                : prev,
            )
          }
          onOctalChange={(octal) => {
            setPermissions((prev) => {
              if (!prev) return prev;
              const parsed = parseModeOctal(octal);
              return {
                ...prev,
                octal,
                error: null,
                ...(parsed !== null ? { bits: modeToPermissionBits(parsed) } : {}),
              };
            });
          }}
          onClose={() => setPermissions(null)}
          onSubmit={() => void submitPermissions()}
        />
      ) : null}

      {contextMenu ? (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          entry={contextMenu.entry}
          onClose={() => setContextMenu(null)}
          onOpen={(entry) => {
            setContextMenu(null);
            void openEntry(entry);
          }}
          onRename={(entry) => {
            setContextMenu(null);
            openNameDialog("rename", entry);
          }}
          onDelete={(entry) => {
            void deleteEntries(
              selectedEntries.length > 0 &&
                selectedEntries.some((e) => e.path === entry.path)
                ? selectedEntries
                : [entry],
            );
          }}
          onPermissions={(entry) => openPermissions(entry)}
          onDownload={(entry) => void downloadEntries([entry])}
          onCopyPath={(entry) => void handleCopyPath(entry)}
        />
      ) : null}
    </Page>
  );
}

/* -------------------------------------------------------------------------- */
/* Dialogs                                                                     */
/* -------------------------------------------------------------------------- */

function NameDialog({
  state,
  onChange,
  onClose,
  onSubmit,
}: {
  state: NameDialogState;
  onChange: (value: string) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const title =
    state.kind === "folder"
      ? "New folder"
      : state.kind === "file"
        ? "New file"
        : `Rename “${state.entry?.name ?? ""}”`;
  const submitLabel =
    state.kind === "folder"
      ? "Create folder"
      : state.kind === "file"
        ? "Create file"
        : "Rename";
  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      width={420}
      ariaLabel={title}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} data-testid="name-dialog-cancel">
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={state.busy}
            onClick={onSubmit}
            data-testid="name-dialog-submit"
          >
            {submitLabel}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
        data-testid="name-dialog-form"
      >
        <Field label={state.kind === "rename" ? "New name" : "Name"} error={null}>
          {(props) => (
            <Input
              {...props}
              autoFocus
              placeholder={state.kind === "folder" ? "New folder" : "file.txt"}
              value={state.value}
              invalid={state.error !== null}
              onChange={(e) => onChange(e.target.value)}
              data-testid="files-name-input"
            />
          )}
        </Field>
        {state.error ? (
          <p
            className="files-dialog-error"
            role="alert"
            data-testid="name-dialog-error"
          >
            {state.error}
          </p>
        ) : null}
      </form>
    </Modal>
  );
}

function TripletRow({
  label,
  value,
  onChange,
  testIdPrefix,
}: {
  label: string;
  value: PermissionTriplet;
  onChange: (triplet: PermissionTriplet) => void;
  testIdPrefix: string;
}) {
  return (
    <div className="files-perms__row">
      <span className="files-perms__row-label">
        <strong>{label}</strong>
      </span>
      <Checkbox
        checked={value.read}
        onChange={(checked) => onChange({ ...value, read: checked })}
        label="Read"
        id={`${testIdPrefix}-read`}
      />
      <Checkbox
        checked={value.write}
        onChange={(checked) => onChange({ ...value, write: checked })}
        label="Write"
        id={`${testIdPrefix}-write`}
      />
      <Checkbox
        checked={value.execute}
        onChange={(checked) => onChange({ ...value, execute: checked })}
        label="Execute"
        id={`${testIdPrefix}-execute`}
      />
    </div>
  );
}

function PermissionsDialog({
  state,
  onBitsChange,
  onOctalChange,
  onClose,
  onSubmit,
}: {
  state: PermissionsState;
  onBitsChange: (bits: PermissionBits) => void;
  onOctalChange: (octal: string) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const { bits, entry } = state;
  const title = `Permissions for “${entry.name}”`;
  return (
    <Modal
      open
      onClose={onClose}
      title={title}
      width={460}
      ariaLabel={title}
      footer={
        <>
          <span className="mono muted" data-testid="permissions-preview">
            {formatPermissions(permissionBitsToMode(bits), entry.type)}
          </span>
          <Button variant="ghost" onClick={onClose} data-testid="permissions-cancel">
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={state.busy}
            onClick={onSubmit}
            data-testid="permissions-submit"
          >
            Apply
          </Button>
        </>
      }
    >
      <div className="files-perms" data-testid="permissions-dialog">
        <Field
          label="Octal mode"
          error={null}
          help="3–4 octal digits (e.g. 755, 0644, 4755)"
        >
          {(props) => (
            <Input
              {...props}
              mono
              autoFocus
              value={state.octal}
              invalid={state.error !== null}
              onChange={(e) => onOctalChange(e.target.value)}
              data-testid="permissions-octal"
              aria-label="Octal mode"
            />
          )}
        </Field>
        {state.error ? (
          <p
            className="files-dialog-error"
            role="alert"
            data-testid="permissions-error"
          >
            {state.error}
          </p>
        ) : null}
        <TripletRow
          label="Owner"
          value={bits.owner}
          testIdPrefix="perm-owner"
          onChange={(owner) => onBitsChange({ ...bits, owner })}
        />
        <TripletRow
          label="Group"
          value={bits.group}
          testIdPrefix="perm-group"
          onChange={(group) => onBitsChange({ ...bits, group })}
        />
        <TripletRow
          label="Others"
          value={bits.other}
          testIdPrefix="perm-other"
          onChange={(other) => onBitsChange({ ...bits, other })}
        />
        <div className="files-perms__special">
          <Checkbox
            checked={bits.setuid}
            onChange={(checked) => onBitsChange({ ...bits, setuid: checked })}
            label="Setuid"
            id="perm-setuid"
          />
          <Checkbox
            checked={bits.setgid}
            onChange={(checked) => onBitsChange({ ...bits, setgid: checked })}
            label="Setgid"
            id="perm-setgid"
          />
          <Checkbox
            checked={bits.sticky}
            onChange={(checked) => onBitsChange({ ...bits, sticky: checked })}
            label="Sticky"
            id="perm-sticky"
          />
        </div>
      </div>
    </Modal>
  );
}

/* -------------------------------------------------------------------------- */
/* Context menu                                                                */
/* -------------------------------------------------------------------------- */

function ContextMenu({
  x,
  y,
  entry,
  onClose,
  onOpen,
  onRename,
  onDelete,
  onPermissions,
  onDownload,
  onCopyPath,
}: {
  x: number;
  y: number;
  entry: SftpEntry;
  onClose: () => void;
  onOpen: (entry: SftpEntry) => void;
  onRename: (entry: SftpEntry) => void;
  onDelete: (entry: SftpEntry) => void;
  onPermissions: (entry: SftpEntry) => void;
  onDownload: (entry: SftpEntry) => void;
  onCopyPath: (entry: SftpEntry) => void;
}) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const onDown = (event: MouseEvent): void => {
      if (ref.current && !ref.current.contains(event.target as Node)) onClose();
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const left = Math.min(x, window.innerWidth - 220);
  const top = Math.min(y, window.innerHeight - 300);

  const item = (
    label: string,
    icon: React.ReactNode,
    action: () => void,
    testId: string,
    danger = false,
  ): React.ReactNode => (
    <button
      type="button"
      role="menuitem"
      className={`files-context-menu__item${danger ? " files-context-menu__item--danger" : ""}`}
      onClick={action}
      data-testid={testId}
    >
      {icon}
      {label}
    </button>
  );

  return (
    <div
      ref={ref}
      className="files-context-menu"
      role="menu"
      aria-label={`Actions for ${entry.name}`}
      style={{ left, top }}
      data-testid="files-context-menu"
    >
      {isBrokenSymlink(entry)
        ? null
        : item(
            entry.type === "directory" || isSymlinkToDirectory(entry)
              ? "Open"
              : "Open in editor",
            <Folder size={14} aria-hidden="true" />,
            () => onOpen(entry),
            "context-open",
          )}
      {item(
        "Rename",
        <Pencil size={14} aria-hidden="true" />,
        () => onRename(entry),
        "context-rename",
      )}
      {entry.type !== "directory" &&
      !isSymlinkToDirectory(entry) &&
      !isBrokenSymlink(entry)
        ? item(
            "Download",
            <Download size={14} aria-hidden="true" />,
            () => onDownload(entry),
            "context-download",
          )
        : null}
      {isBrokenSymlink(entry)
        ? null
        : item(
            "Permissions…",
            <Lock size={14} aria-hidden="true" />,
            () => onPermissions(entry),
            "context-permissions",
          )}
      {item(
        "Copy path",
        <Copy size={14} aria-hidden="true" />,
        () => onCopyPath(entry),
        "context-copy-path",
      )}
      {item(
        "Delete",
        <Trash2 size={14} aria-hidden="true" />,
        () => onDelete(entry),
        "context-delete",
        true,
      )}
      <button
        type="button"
        role="menuitem"
        className="files-context-menu__item"
        onClick={onClose}
        data-testid="context-close"
      >
        <X size={14} aria-hidden="true" />
        Close menu
      </button>
    </div>
  );
}
