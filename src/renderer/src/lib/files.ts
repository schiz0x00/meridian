/**
 * Pure helpers for the SFTP file browser: POSIX path maths, sorting and
 * filtering listings, permission-bit formatting, new-name validation,
 * editor language detection and transfer progress maths. No I/O here so the
 * helpers are unit-testable in a plain node environment.
 */
import type { SftpEntry, TransferSnapshot } from "@shared/types";

/* -------------------------------------------------------------------------- */
/* POSIX paths                                                                 */
/* -------------------------------------------------------------------------- */

/** Collapse duplicate slashes, `.` and `..` in an absolute POSIX path. */
export function normalizePosixPath(path: string): string {
  const absolute = path.startsWith("/") ? path : `/${path}`;
  const parts: string[] = [];
  for (const segment of absolute.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return parts.length === 0 ? "/" : `/${parts.join("/")}`;
}

export type PathParseResult = { ok: true; path: string } | { ok: false; error: string };

/** Validate + normalise a user-typed absolute path (path bar input). */
export function parseAbsolutePath(input: string): PathParseResult {
  const trimmed = input.trim();
  if (trimmed === "") return { ok: false, error: "Path must not be empty" };
  if (trimmed.includes("\0")) {
    return { ok: false, error: "Path must not contain NUL characters" };
  }
  if (!trimmed.startsWith("/")) {
    return { ok: false, error: "Path must be absolute (start with /)" };
  }
  return { ok: true, path: normalizePosixPath(trimmed) };
}

/** Parent directory of a POSIX path (`/` is its own parent). */
export function parentPath(path: string): string {
  const normalized = normalizePosixPath(path);
  if (normalized === "/") return "/";
  const idx = normalized.lastIndexOf("/");
  return idx <= 0 ? "/" : normalized.slice(0, idx);
}

/** Final segment of a POSIX path (`/` yields `/`). */
export function baseName(path: string): string {
  const normalized = normalizePosixPath(path);
  if (normalized === "/") return "/";
  return normalized.slice(normalized.lastIndexOf("/") + 1);
}

/** Join a directory and a single (or relative) name using POSIX rules. */
export function joinPosix(dir: string, name: string): string {
  if (name.startsWith("/")) return normalizePosixPath(name);
  const base = normalizePosixPath(dir);
  return normalizePosixPath(base === "/" ? `/${name}` : `${base}/${name}`);
}

export interface Breadcrumb {
  label: string;
  path: string;
}

/** Breadcrumbs for a path: root first, then one crumb per segment. */
export function breadcrumbs(path: string): Breadcrumb[] {
  const normalized = normalizePosixPath(path);
  const crumbs: Breadcrumb[] = [{ label: "/", path: "/" }];
  if (normalized === "/") return crumbs;
  let current = "";
  for (const segment of normalized.slice(1).split("/")) {
    current += `/${segment}`;
    crumbs.push({ label: segment, path: current });
  }
  return crumbs;
}

/* -------------------------------------------------------------------------- */
/* Sorting / filtering                                                         */
/* -------------------------------------------------------------------------- */

export type FileSortKey = "name" | "size" | "modified";
export type FileSortDirection = "asc" | "desc";

export function isHiddenName(name: string): boolean {
  return name.startsWith(".") && name !== "." && name !== "..";
}

function compareLowered(an: string, a: string, bn: string, b: string): number {
  if (an < bn) return -1;
  if (an > bn) return 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Sort entries with directories first (in both directions), then by the
 * chosen key. Name ties break case-insensitively, then case-sensitively.
 * Lowercase names and timestamps are computed once per entry
 * (decorate-sort-undecorate) so sorting a 5 000-entry listing stays cheap.
 */
export function sortEntries(
  entries: readonly SftpEntry[],
  sortKey: FileSortKey,
  direction: FileSortDirection,
): SftpEntry[] {
  const dir = direction === "asc" ? 1 : -1;
  const decorated = entries.map((entry) => ({
    entry,
    lower: entry.name.toLowerCase(),
    // Only needed for the modified key; parse once here, not per comparison.
    modifiedMs: sortKey === "modified" ? Date.parse(entry.modifiedAt) : 0,
  }));
  decorated.sort((x, y) => {
    const a = x.entry;
    const b = y.entry;
    if (a.type !== b.type) {
      if (a.type === "directory") return -1;
      if (b.type === "directory") return 1;
    }
    const byName = (): number => compareLowered(x.lower, a.name, y.lower, b.name) * dir;
    switch (sortKey) {
      case "size": {
        const primary = a.size - b.size;
        if (primary !== 0) return primary * dir;
        return compareLowered(x.lower, a.name, y.lower, b.name);
      }
      case "modified": {
        const am = Number.isNaN(x.modifiedMs) ? 0 : x.modifiedMs;
        const bm = Number.isNaN(y.modifiedMs) ? 0 : y.modifiedMs;
        const primary = am - bm;
        if (primary !== 0) return primary * dir;
        return compareLowered(x.lower, a.name, y.lower, b.name);
      }
      default:
        return byName();
    }
  });
  return decorated.map((d) => d.entry);
}

/* -------------------------------------------------------------------------- */
/* Row windowing                                                               */
/* -------------------------------------------------------------------------- */

export interface WindowInput {
  scrollTop: number;
  viewportHeight: number;
  rowHeight: number;
  rowCount: number;
  overscan?: number;
}

export interface WindowRange {
  startIndex: number;
  endIndex: number;
  topPad: number;
  bottomPad: number;
}

/**
 * Compute the rendered slice for a virtualised list. The window is always
 * clamped to the current row count, so a stale scroll offset (e.g. after
 * filtering a scrolled-down 5 000-row list down to 10 matches) can never
 * produce an empty slice while matches exist.
 */
export function computeWindow(input: WindowInput): WindowRange {
  const rowCount = Math.max(0, Math.floor(input.rowCount));
  const rowHeight = Math.max(1, input.rowHeight);
  const overscan = Math.max(0, Math.floor(input.overscan ?? 8));
  if (rowCount === 0) {
    return { startIndex: 0, endIndex: 0, topPad: 0, bottomPad: 0 };
  }
  const maxStart = rowCount - 1;
  const firstVisible = Math.max(
    0,
    Math.min(maxStart, Math.floor(Math.max(0, input.scrollTop) / rowHeight)),
  );
  const startIndex = Math.max(0, firstVisible - overscan);
  const visibleCount = Math.ceil(Math.max(rowHeight, input.viewportHeight) / rowHeight);
  const endIndex = Math.min(rowCount, firstVisible + visibleCount + overscan);
  return {
    startIndex,
    endIndex: Math.max(endIndex, startIndex),
    topPad: startIndex * rowHeight,
    bottomPad: (rowCount - endIndex) * rowHeight,
  };
}

export interface EntryFilterOptions {
  filter: string;
  showHidden: boolean;
}

/** Apply the hidden-file toggle and the free-text name filter. */
export function filterEntries(
  entries: readonly SftpEntry[],
  options: EntryFilterOptions,
): SftpEntry[] {
  const needle = options.filter.trim().toLowerCase();
  return entries.filter((entry) => {
    if (!options.showHidden && isHiddenName(entry.name)) return false;
    if (needle !== "" && !entry.name.toLowerCase().includes(needle)) return false;
    return true;
  });
}

/** The visible (filtered + sorted) entries for a listing. */
export function visibleEntries(
  entries: readonly SftpEntry[],
  options: EntryFilterOptions & { sortKey: FileSortKey; sortDir: FileSortDirection },
): SftpEntry[] {
  return sortEntries(filterEntries(entries, options), options.sortKey, options.sortDir);
}

/* -------------------------------------------------------------------------- */
/* New-name validation                                                         */
/* -------------------------------------------------------------------------- */

/** Returns an error message, or null when `name` is a usable file name. */
export function validateNewName(name: string): string | null {
  if (name.trim() === "") return "Name must not be empty";
  if (name === "." || name === "..") return 'Name must not be "." or ".."';
  if (name.includes("/")) return 'Name must not contain "/"';
  if (name.includes("\0")) return "Name must not contain NUL characters";
  if (name.length > 255) return "Name is too long (max 255 characters)";
  return null;
}

/* -------------------------------------------------------------------------- */
/* Permissions                                                                 */
/* -------------------------------------------------------------------------- */

export interface PermissionTriplet {
  read: boolean;
  write: boolean;
  execute: boolean;
}

export interface PermissionBits {
  owner: PermissionTriplet;
  group: PermissionTriplet;
  other: PermissionTriplet;
  setuid: boolean;
  setgid: boolean;
  sticky: boolean;
}

const PERM_MASK = 0o7777;

export function modeToPermissionBits(mode: number): PermissionBits {
  const m = mode & PERM_MASK;
  const triplet = (shift: number): PermissionTriplet => ({
    read: (m & (0o4 << shift)) !== 0,
    write: (m & (0o2 << shift)) !== 0,
    execute: (m & (0o1 << shift)) !== 0,
  });
  return {
    owner: triplet(6),
    group: triplet(3),
    other: triplet(0),
    setuid: (m & 0o4000) !== 0,
    setgid: (m & 0o2000) !== 0,
    sticky: (m & 0o1000) !== 0,
  };
}

export function permissionBitsToMode(bits: PermissionBits): number {
  const tripletValue = (t: PermissionTriplet): number =>
    (t.read ? 0o4 : 0) | (t.write ? 0o2 : 0) | (t.execute ? 0o1 : 0);
  return (
    ((bits.owner !== undefined ? tripletValue(bits.owner) << 6 : 0) |
      (tripletValue(bits.group) << 3) |
      tripletValue(bits.other) |
      (bits.setuid ? 0o4000 : 0) |
      (bits.setgid ? 0o2000 : 0) |
      (bits.sticky ? 0o1000 : 0)) &
    PERM_MASK
  );
}

type EntryKindForPerms = "file" | "directory" | "symlink" | "other";

/** Format mode bits as the classic 10-char string, e.g. `drwxr-xr-x`. */
export function formatPermissions(
  mode: number,
  type: EntryKindForPerms = "file",
): string {
  const m = mode & PERM_MASK;
  const bits = modeToPermissionBits(m);
  const first =
    type === "directory"
      ? "d"
      : type === "symlink"
        ? "l"
        : type === "other"
          ? "?"
          : "-";
  const triplet = (
    t: PermissionTriplet,
    special: boolean,
    specialChar: string,
  ): string => {
    const x = special
      ? t.execute
        ? specialChar
        : specialChar.toUpperCase()
      : t.execute
        ? "x"
        : "-";
    return `${t.read ? "r" : "-"}${t.write ? "w" : "-"}${x}`;
  };
  return (
    first +
    triplet(bits.owner, bits.setuid, "s") +
    triplet(bits.group, bits.setgid, "s") +
    triplet(bits.other, bits.sticky, "t")
  );
}

/** Octal field value for a mode: `755`, `0644`, `4755` (special bits shown). */
export function formatModeOctal(mode: number): string {
  const m = mode & PERM_MASK;
  if (m > 0o777) return m.toString(8).padStart(4, "0");
  return m.toString(8).padStart(3, "0");
}

/** Parse an octal mode field (3–4 octal digits). Returns null when invalid. */
export function parseModeOctal(value: string): number | null {
  const trimmed = value.trim();
  if (!/^[0-7]{3,4}$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 8);
  return parsed >= 0 && parsed <= PERM_MASK ? parsed : null;
}

/* -------------------------------------------------------------------------- */
/* Editor language detection                                                   */
/* -------------------------------------------------------------------------- */

export type EditorLanguage =
  | "javascript"
  | "typescript"
  | "json"
  | "css"
  | "html"
  | "markdown"
  | "python"
  | "sql"
  | "plain";

const LANGUAGE_BY_EXTENSION: Readonly<Record<string, EditorLanguage>> = {
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "javascript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  json: "json",
  jsonc: "json",
  css: "css",
  scss: "css",
  html: "html",
  htm: "html",
  md: "markdown",
  markdown: "markdown",
  py: "python",
  sql: "sql",
  sh: "plain",
  txt: "plain",
  log: "plain",
  yml: "plain",
  yaml: "plain",
  toml: "plain",
  ini: "plain",
  conf: "plain",
  xml: "plain",
};

const LANGUAGE_BY_BASENAME: Readonly<Record<string, EditorLanguage>> = {
  dockerfile: "plain",
  makefile: "plain",
  ".gitignore": "plain",
  ".env": "plain",
  license: "plain",
};

/** Detect an editor language from a file name (case-insensitive). */
export function detectLanguage(fileName: string): EditorLanguage {
  const base = baseName(fileName).toLowerCase();
  const byName = LANGUAGE_BY_BASENAME[base];
  if (byName) return byName;
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "plain";
  const ext = base.slice(dot + 1);
  return LANGUAGE_BY_EXTENSION[ext] ?? "plain";
}

/* -------------------------------------------------------------------------- */
/* Transfer maths                                                              */
/* -------------------------------------------------------------------------- */

/** Transfer progress fraction in [0, 1], or null when the total is unknown. */
export function transferProgress(transfer: TransferSnapshot): number | null {
  if (transfer.bytesTotal <= 0) return null;
  const fraction = transfer.bytesDone / transfer.bytesTotal;
  if (!Number.isFinite(fraction)) return null;
  return Math.min(1, Math.max(0, fraction));
}

export interface TransferAggregate {
  activeCount: number;
  finishedCount: number;
  totalCount: number;
  bytesDone: number;
  bytesTotal: number;
  /** 0..1 aggregate fraction, null when nothing has a known total. */
  fraction: number | null;
}

export function aggregateTransfers(
  transfers: readonly TransferSnapshot[],
): TransferAggregate {
  let activeCount = 0;
  let finishedCount = 0;
  let bytesDone = 0;
  let bytesTotal = 0;
  for (const t of transfers) {
    if (t.state === "queued" || t.state === "running") activeCount += 1;
    else finishedCount += 1;
    bytesDone += t.bytesDone;
    if (t.bytesTotal > 0) bytesTotal += t.bytesTotal;
  }
  return {
    activeCount,
    finishedCount,
    totalCount: transfers.length,
    bytesDone,
    bytesTotal,
    fraction: bytesTotal > 0 ? Math.min(1, bytesDone / bytesTotal) : null,
  };
}

/** Bytes-per-second from a delta over an elapsed window; 0 when unusable. */
export function estimateSpeed(bytesDelta: number, elapsedMs: number): number {
  if (!Number.isFinite(bytesDelta) || !Number.isFinite(elapsedMs)) return 0;
  if (bytesDelta <= 0 || elapsedMs <= 0) return 0;
  return bytesDelta / (elapsedMs / 1000);
}

/** Seconds remaining at `bytesPerSecond`, or null when it cannot be estimated. */
export function estimateEtaSeconds(
  bytesRemaining: number,
  bytesPerSecond: number,
): number | null {
  if (!Number.isFinite(bytesRemaining) || bytesRemaining < 0) return null;
  if (bytesRemaining === 0) return 0;
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return null;
  return bytesRemaining / bytesPerSecond;
}

/** Smoothed speed sample (exponential moving average). */
export function smoothSpeed(previous: number, instant: number, alpha = 0.35): number {
  if (!Number.isFinite(previous) || previous <= 0) {
    return Number.isFinite(instant) && instant > 0 ? instant : 0;
  }
  if (!Number.isFinite(instant) || instant <= 0) return previous;
  const a = Math.min(1, Math.max(0, alpha));
  return previous * (1 - a) + instant * a;
}

/* -------------------------------------------------------------------------- */
/* Entry presentation                                                          */
/* -------------------------------------------------------------------------- */

export type EntryIconKind = "folder" | "file" | "symlink" | "other" | "code";

/** Icon category for a listing entry (symlinks are not followed). */
export function entryIconKind(entry: SftpEntry): EntryIconKind {
  switch (entry.type) {
    case "directory":
      return "folder";
    case "symlink":
      return "symlink";
    case "other":
      return "other";
    default:
      return detectLanguage(entry.name) === "plain" ? "file" : "code";
  }
}

/** Whether an entry can plausibly be opened (dirs navigate, files edit). */
export function isOpenableFile(entry: SftpEntry): boolean {
  return entry.type === "file" || entry.type === "symlink";
}

/** True for a symlink whose target could not be resolved (broken link). */
export function isBrokenSymlink(entry: SftpEntry): boolean {
  return entry.type === "symlink" && entry.linkTargetType === undefined;
}

/** True for a symlink that points at a directory. */
export function isSymlinkToDirectory(entry: SftpEntry): boolean {
  return entry.type === "symlink" && entry.linkTargetType === "directory";
}

/* -------------------------------------------------------------------------- */
/* Drag-and-drop upload (T5c)                                                  */
/* -------------------------------------------------------------------------- */

/** Minimal `DataTransfer` shape the drop helpers need (unit-testable). */
export interface DragTransferLike {
  types?: readonly string[] | null;
  files?: ArrayLike<{ name: string }> | null;
}

/**
 * True only for drags carrying OS files. Text/HTML drags (and anything
 * else) are ignored so dropping text into the app does nothing.
 */
export function isFileDragTypes(types: readonly string[] | null | undefined): boolean {
  if (!types) return false;
  return types.includes("Files");
}

/** True when the transfer is a file drag (see {@link isFileDragTypes}). */
export function isFileDrag(transfer: DragTransferLike | null | undefined): boolean {
  return isFileDragTypes(transfer?.types);
}

/**
 * Remote folder a drop lands in: the folder row under the pointer when
 * one is given (directories and symlinks to directories count), otherwise
 * the folder currently shown.
 */
export function resolveDropFolder(
  currentPath: string,
  entry: SftpEntry | null | undefined,
): string {
  if (entry && (entry.type === "directory" || isSymlinkToDirectory(entry))) {
    return normalizePosixPath(entry.path);
  }
  return normalizePosixPath(currentPath);
}

/**
 * Dropped names that already exist in the target listing, in drop order
 * and de-duplicated. The picker upload replaces a same-named remote file
 * (part-file upload + rename), so the UI confirms these before uploading.
 */
/* -------------------------------------------------------------------------- */
/* Latest-request gate (T10c r1): only the newest async request may apply     */
/* -------------------------------------------------------------------------- */

export interface LatestRequestGate {
  /** Start a new request; returns its token. Older tokens become stale. */
  begin(): number;
  /** Mark any in-flight request stale without starting a new one. */
  invalidate(): void;
  isCurrent(token: number): boolean;
}

export function createLatestRequestGate(): LatestRequestGate {
  let seq = 0;
  return {
    begin(): number {
      seq += 1;
      return seq;
    },
    invalidate(): void {
      seq += 1;
    },
    isCurrent(token: number): boolean {
      return token === seq;
    },
  };
}

/** Files extras (T10c). */
export function isLogPath(path: string): boolean {
  return path.endsWith(".log") || path === "/var/log" || path.startsWith("/var/log/");
}
export function bookmarkNameForPath(path: string): string {
  return baseName(path);
}
export function findExistingNames(
  droppedNames: readonly string[],
  entries: readonly SftpEntry[],
): string[] {
  const existing = new Set(entries.map((e) => e.name));
  const found: string[] = [];
  const seen = new Set<string>();
  for (const name of droppedNames) {
    if (name === "" || seen.has(name)) continue;
    seen.add(name);
    if (existing.has(name)) found.push(name);
  }
  return found;
}
