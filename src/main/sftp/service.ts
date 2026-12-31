import {
  open as openLocalFile,
  rename as renameLocalFile,
  rm,
  stat,
} from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import { posix } from "node:path";
import { randomUUID } from "node:crypto";
import type { OpenMode, SFTPWrapper, Stats } from "ssh2";
import { MeridianError } from "../../shared/ipc";
import type {
  ErrorCode,
  MeridianEvent,
  SftpUploadPathsResult,
  SftpUploadSkipped,
} from "../../shared/ipc";
import type {
  PersistedState,
  SftpBookmark,
  SftpEntry,
  SftpEntryType,
  SftpListing,
  SftpPreviewResult,
  SftpRecentEntry,
  SftpTextFile,
  TransferSnapshot,
} from "../../shared/types";
import type { SecretStore } from "../store/secrets";
import type { JsonStore } from "../store/store";
import type { AuthPromptBroker } from "../ssh/auth-prompt";
import type { ExecStreamHandle, SshLogger } from "../ssh/connection";
import { ConnectionManager } from "../ssh/connection-manager";
import type { ConnectionLease } from "../ssh/connection-manager";
import { normalizeSshError } from "../ssh/errors";
import {
  assertSudoPath,
  buildSudoCommand,
  classifySudoResult,
  type SudoAttempt,
  type SudoOutcome,
  type SudoRunResult,
} from "./sudo";

/* -------------------------------------------------------------------------- */
/* SFTP (T5a) — constants + pure helpers (unit-tested)                         */
/* -------------------------------------------------------------------------- */

export const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
export const SFTP_CHANNEL_IDLE_MS = 60_000;
export const TRANSFER_CONCURRENCY = 2;
export const MAX_FINISHED_TRANSFERS = 200;
/** Pipelining window for transfers: requests in flight × chunk size. */
export const TRANSFER_CHUNK_BYTES = 32 * 1024;
export const TRANSFER_WINDOW = 32;
const PROGRESS_EMIT_INTERVAL_MS = 100;
const BINARY_SAMPLE_BYTES = 8192;
export const SUDO_TIMEOUT_MS = 30_000;
export const SUDO_PASSWORD_TIMEOUT_MS = 60_000;
const SUDO_STDERR_BYTES = 16 * 1024;

/** Validate + normalise a remote POSIX path. Throws VALIDATION. */
export function validateRemotePath(path: string): string {
  if (typeof path !== "string" || path.length === 0) {
    throw new MeridianError("VALIDATION", "Remote path must not be empty");
  }
  if (path.includes("\0")) {
    throw new MeridianError("VALIDATION", "Remote path must not contain NUL");
  }
  if (path.length > 4096) {
    throw new MeridianError("VALIDATION", "Remote path exceeds 4096 characters");
  }
  if (!path.startsWith("/")) {
    throw new MeridianError("VALIDATION", "Remote path must be absolute");
  }
  const normalized = posix.normalize(path);
  return normalized.length > 1 && normalized.endsWith("/")
    ? normalized.slice(0, -1)
    : normalized;
}

/** Alias kept for readability at call sites. */
export const normalizeRemotePath = validateRemotePath;

/** Map an SFTP v3 status code to a Meridian error code (null = no mapping). */
export function mapSftpStatusCode(code: number): ErrorCode | null {
  switch (code) {
    case 2: // NO_SUCH_FILE
      return "SFTP_NOT_FOUND";
    case 3: // PERMISSION_DENIED
      return "PERMISSION_DENIED";
    case 8: // OP_UNSUPPORTED
      return "UNSUPPORTED";
    case 6: // NO_CONNECTION
    case 7: // CONNECTION_LOST
      return "NETWORK";
    case 4: // FAILURE — message-dependent, handled by caller
      return "INTERNAL";
    default:
      return null;
  }
}

interface ErrorShape {
  message?: unknown;
  code?: unknown;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    const msg = (error as ErrorShape).message;
    if (typeof msg === "string") return msg;
  }
  return String(error ?? "unknown error");
}

/**
 * Map an ssh2/SFTP error to a MeridianError. SFTP status codes arrive as a
 * numeric `code` (2=NO_SUCH_FILE, 3=PERMISSION_DENIED, ...); OpenSSH also
 * puts specifics ("File exists", "No such file") in FAILURE messages.
 */
export function normalizeSftpError(error: unknown, context?: string): MeridianError {
  if (error instanceof MeridianError) return error;
  const where = context ? ` (${context})` : "";
  const message = errorMessage(error).trim();
  const shape =
    typeof error === "object" && error !== null ? (error as ErrorShape) : null;
  const rawCode = shape?.code;

  if (typeof rawCode === "number") {
    const mapped = mapSftpStatusCode(rawCode);
    if (mapped === "SFTP_NOT_FOUND") {
      return new MeridianError("SFTP_NOT_FOUND", `No such file or directory${where}`);
    }
    if (mapped === "PERMISSION_DENIED") {
      return new MeridianError("PERMISSION_DENIED", `Permission denied${where}`);
    }
    if (mapped === "UNSUPPORTED") {
      return new MeridianError("UNSUPPORTED", `Operation not supported${where}`);
    }
    if (mapped === "NETWORK") {
      return new MeridianError("NETWORK", `Connection lost${where}`);
    }
    // FAILURE (4): fall through to message checks below.
  } else if (typeof rawCode === "string") {
    if (rawCode === "ENOENT" || rawCode === "ENOTDIR") {
      return new MeridianError("SFTP_NOT_FOUND", `No such file or directory${where}`);
    }
    if (rawCode === "EACCES" || rawCode === "EPERM") {
      return new MeridianError("PERMISSION_DENIED", `Permission denied${where}`);
    }
    if (rawCode === "EEXIST") {
      return new MeridianError("CONFLICT", `Already exists${where}`);
    }
  }

  if (/already exists|file exists|\bexists\b/i.test(message)) {
    return new MeridianError(
      "CONFLICT",
      message ? `${message}${where}` : `Already exists${where}`,
    );
  }
  if (/no such file|not found|enoent/i.test(message)) {
    return new MeridianError("SFTP_NOT_FOUND", `No such file or directory${where}`);
  }
  if (/permission denied|eperm|eacces/i.test(message)) {
    return new MeridianError("PERMISSION_DENIED", `Permission denied${where}`);
  }
  if (/directory not empty|not a directory|is a directory/i.test(message)) {
    return new MeridianError("CONFLICT", `${message}${where}`);
  }
  if (/not supported|unsupported|operation unsupported/i.test(message)) {
    return new MeridianError("UNSUPPORTED", `${message}${where}`);
  }
  if (/no response from server|connection lost|connection closed/i.test(message)) {
    return new MeridianError("NETWORK", `${message}${where}`);
  }
  // Transport-level failures (socket closed etc.) via the SSH normaliser,
  // but keep SFTP context: only reuse its code when it isn't INTERNAL.
  const ssh = normalizeSshError(error, {});
  if (ssh.code !== "INTERNAL") return ssh;
  return new MeridianError(
    "INTERNAL",
    message
      ? `SFTP operation failed: ${message}${where}`
      : `SFTP operation failed${where}`,
  );
}

/** Binary heuristic for the text editor: NUL or invalid UTF-8 in first 8 KB. */
export function isBinaryContent(data: Buffer): boolean {
  const sample = data.subarray(0, Math.min(data.length, BINARY_SAMPLE_BYTES));
  if (sample.includes(0)) return true;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    decoder.decode(sample);
    return false;
  } catch {
    // A multi-byte character may straddle the 8 KB sample boundary; retry
    // with up to 3 trailing bytes dropped before declaring binary.
    for (let trim = 1; trim <= 3 && trim < sample.length; trim += 1) {
      try {
        decoder.decode(sample.subarray(0, sample.length - trim));
        return false;
      } catch {
        // keep trimming
      }
    }
    return true;
  }
}

/* -------------------------------------------------------------------------- */
/* Files extras (T10c) — preview sniffing + bookmark/recent reducers           */
/* -------------------------------------------------------------------------- */

export const MAX_PREVIEW_IMAGE_BYTES = 8 * 1024 * 1024;
export const PREVIEW_TEXT_CHUNK_BYTES = 256 * 1024;
export const MAX_BOOKMARKS_PER_SERVER = 100;
export const MAX_RECENT_PER_SERVER = 20;

/** Sniff an image MIME type from magic bytes only. SVG returns null (text). */
export function sniffImageMime(data: Buffer | Uint8Array): string | null {
  const b = data;
  const starts = (bytes: readonly number[], off = 0): boolean =>
    b.length >= off + bytes.length && bytes.every((v, i) => b[off + i] === v);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  const gif = Buffer.from(b.subarray(0, 6)).toString("ascii");
  if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";
  if (
    b.length >= 12 &&
    Buffer.from(b.subarray(0, 4)).toString("ascii") === "RIFF" &&
    Buffer.from(b.subarray(8, 12)).toString("ascii") === "WEBP"
  )
    return "image/webp";
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return "image/bmp";
  if (starts([0x00, 0x00, 0x01, 0x00])) return "image/x-icon";
  return null;
}

/**
 * Decode a UTF-8 chunk without splitting a multi-byte character at the end:
 * an incomplete trailing sequence is left unconsumed so the caller can
 * advance by `consumed` bytes and re-read those bytes in the next chunk.
 */
export function decodeUtf8Chunk(buf: Buffer): { text: string; consumed: number } {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (let trim = 0; trim <= 3 && trim <= buf.length; trim += 1) {
    try {
      const text = decoder.decode(buf.subarray(0, buf.length - trim));
      return { text, consumed: buf.length - trim };
    } catch {
      // Maybe an incomplete trailing character; retry with fewer bytes.
    }
  }
  // Genuinely invalid UTF-8 somewhere in the chunk: lossy decode, consume all.
  return { text: buf.toString("utf8"), consumed: buf.length };
}

/** User-facing copy error: names the server, never its id (T10c r1). */
export function sideErrorMessage(
  error: unknown,
  side: "source" | "destination",
  serverName: string,
  path: string,
): MeridianError {
  const normalized = normalizeSftpError(error);
  return new MeridianError(
    normalized.code,
    `${normalized.message} on ${side} ${serverName}: ${path}`,
  );
}

/** True when the preview should treat this path as a log file. */
export function isLogPath(path: string): boolean {
  return path.endsWith(".log") || path === "/var/log" || path.startsWith("/var/log/");
}

export function upsertBookmark(
  list: readonly SftpBookmark[],
  bookmark: SftpBookmark,
): SftpBookmark[] {
  const existingIdx = list.findIndex(
    (x) =>
      x.id === bookmark.id ||
      (x.serverId === bookmark.serverId && x.path === bookmark.path),
  );
  if (existingIdx >= 0) {
    const next = [...list];
    next[existingIdx] = {
      ...bookmark,
      id: list[existingIdx]!.id,
      createdAt: list[existingIdx]!.createdAt,
    };
    return next;
  }
  const forServer = list.filter((x) => x.serverId === bookmark.serverId);
  if (forServer.length >= MAX_BOOKMARKS_PER_SERVER) {
    throw new MeridianError(
      "QUOTA",
      `Bookmark limit (${MAX_BOOKMARKS_PER_SERVER}) reached for this server`,
    );
  }
  return [...list, bookmark];
}

export function removeBookmarkById(
  list: readonly SftpBookmark[],
  serverId: string,
  id: string,
): SftpBookmark[] {
  return list.filter((x) => !(x.serverId === serverId && x.id === id));
}

export function upsertRecent(
  list: readonly SftpRecentEntry[],
  entry: SftpRecentEntry,
): SftpRecentEntry[] {
  const rest = list.filter(
    (x) => !(x.serverId === entry.serverId && x.path === entry.path),
  );
  const sameServer = rest.filter((x) => x.serverId === entry.serverId);
  const others = rest.filter((x) => x.serverId !== entry.serverId);
  const kept = [entry, ...sameServer].slice(0, MAX_RECENT_PER_SERVER);
  return [...others, ...kept];
}

export function bookmarksForServer(
  list: readonly SftpBookmark[] | undefined,
  serverId: string,
): SftpBookmark[] {
  return (list ?? []).filter((x) => x.serverId === serverId);
}
export function recentsForServer(
  list: readonly SftpRecentEntry[] | undefined,
  serverId: string,
): SftpRecentEntry[] {
  return (list ?? []).filter((x) => x.serverId === serverId);
}
export function withoutServerEntries<T extends { serverId: string }>(
  list: readonly T[] | undefined,
  serverId: string,
): T[] {
  return (list ?? []).filter((x) => x.serverId !== serverId);
}

/** Maximum number of paths one drag-and-drop upload may carry (T5c). */
export const MAX_DROPPED_UPLOAD_PATHS = 200;

/** Minimal shape of a local `stat` result the upload classifier needs. */
export interface LocalUploadStatLike {
  isFile(): boolean;
  isDirectory(): boolean;
}

export type LocalPathStatFn = (path: string) => Promise<LocalUploadStatLike>;

export interface ClassifiedUploadPaths {
  /** Paths that exist and are regular files, in input order. */
  accepted: string[];
  /** Everything else, with a human-readable reason, in input order. */
  skipped: SftpUploadSkipped[];
}

/** Display name for a local dropped path (handles POSIX and Windows separators). */
export function localUploadName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const name = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return name === "" ? path : name;
}

/**
 * Classify dropped local paths for upload (T5c): each must be a non-empty,
 * NUL-free, absolute path naming an existing regular file. Directories and
 * other types are reported as skipped (directory upload is out of scope),
 * as are missing/unreadable paths — one bad item never blocks the rest.
 * Throws VALIDATION only for a malformed batch (empty or >200 paths).
 */
export async function classifyLocalUploadPaths(
  paths: readonly string[],
  statFn: LocalPathStatFn = stat,
): Promise<ClassifiedUploadPaths> {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new MeridianError("VALIDATION", "At least one dropped path is required");
  }
  if (paths.length > MAX_DROPPED_UPLOAD_PATHS) {
    throw new MeridianError(
      "VALIDATION",
      `Too many dropped paths (max ${MAX_DROPPED_UPLOAD_PATHS})`,
    );
  }
  const results = await Promise.all(
    paths.map(async (path): Promise<SftpUploadSkipped | string> => {
      const name = localUploadName(path);
      if (typeof path !== "string" || path.length === 0 || path.includes("\0")) {
        return { name: name || "unnamed", reason: "Invalid local path" };
      }
      if (!isAbsolute(path)) {
        return { name, reason: "Path is not absolute" };
      }
      let stats: LocalUploadStatLike;
      try {
        stats = await statFn(path);
      } catch (error) {
        const code =
          typeof error === "object" && error !== null
            ? (error as { code?: unknown }).code
            : undefined;
        if (code === "ENOENT" || code === "ENOTDIR") {
          return { name, reason: "File not found" };
        }
        if (code === "EACCES" || code === "EPERM") {
          return { name, reason: "Permission denied" };
        }
        return { name, reason: "Couldn't read this file" };
      }
      if (stats.isDirectory()) {
        return {
          name,
          reason: "Is a folder — directory uploads are not supported",
        };
      }
      if (!stats.isFile()) {
        return { name, reason: "Not a regular file" };
      }
      return path;
    }),
  );
  const accepted: string[] = [];
  const skipped: SftpUploadSkipped[] = [];
  for (const result of results) {
    if (typeof result === "string") accepted.push(result);
    else skipped.push(result);
  }
  return { accepted, skipped };
}

/** Directories first, then case-insensitive name order. Returns a new array. */
export function sortSftpEntries(entries: SftpEntry[]): SftpEntry[] {
  return [...entries].sort((a, b) => {
    if (a.type !== b.type) {
      if (a.type === "directory") return -1;
      if (b.type === "directory") return 1;
    }
    const an = a.name.toLowerCase();
    const bn = b.name.toLowerCase();
    if (an < bn) return -1;
    if (an > bn) return 1;
    if (a.name < b.name) return -1;
    if (a.name > b.name) return 1;
    return 0;
  });
}

function entryType(stats: Stats): SftpEntryType {
  if (stats.isSymbolicLink()) return "symlink";
  if (stats.isDirectory()) return "directory";
  if (stats.isFile()) return "file";
  return "other";
}

function statsToEntry(
  path: string,
  stats: Stats,
  extra: { linkTarget?: string; linkTargetType?: SftpEntryType } = {},
): SftpEntry {
  return {
    name: path === "/" ? "/" : posix.basename(path),
    path,
    type: entryType(stats),
    size: stats.size,
    mode: stats.mode & 0o7777,
    uid: stats.uid,
    gid: stats.gid,
    modifiedAt: new Date(stats.mtime * 1000).toISOString(),
    ...(extra.linkTarget !== undefined ? { linkTarget: extra.linkTarget } : {}),
    ...(extra.linkTargetType !== undefined
      ? { linkTargetType: extra.linkTargetType }
      : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* SFTP (T5a) — pipelined transfer engine                                      */
/*                                                                             */
/* Streams from ssh2 issue one request and wait for its reply, which bounds    */
/* throughput by round-trip latency. These helpers instead keep a window of    */
/* TRANSFER_WINDOW positioned reads/writes (32 KB each) in flight against a    */
/* single open handle, tolerating out-of-order completion and short reads/     */
/* writes. Cancellation is polled before issuing any new request, so it takes  */
/* effect once the current window drains (bounded by one round trip).         */
/* -------------------------------------------------------------------------- */

/** Minimal SFTP surface the transfer engine needs (SFTPWrapper satisfies it). */
export interface PipelinedSftp {
  open(
    path: string,
    mode: string,
    callback: (err: Error | undefined, handle: Buffer) => void,
  ): void;
  read(
    handle: Buffer,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
    callback: (err: Error | undefined, bytesRead: number) => void,
  ): void;
  write(
    handle: Buffer,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
    callback: (err?: Error | null) => void,
  ): void;
  close(handle: Buffer, callback: (err?: Error | null) => void): void;
}

/** Adapt a full ssh2 SFTPWrapper to the minimal engine surface. */
export function asPipelinedSftp(sftp: SFTPWrapper): PipelinedSftp {
  return {
    open: (path, mode, callback) => sftp.open(path, mode as OpenMode, callback),
    read: (handle, buffer, offset, length, position, callback) =>
      sftp.read(handle, buffer, offset, length, position, callback),
    write: (handle, buffer, offset, length, position, callback) =>
      sftp.write(handle, buffer, offset, length, position, callback),
    close: (handle, callback) => sftp.close(handle, callback),
  };
}

export interface PipelinedTransferOptions {
  total: number;
  isCancelled: () => boolean;
  onProgress: (bytesDelta: number) => void;
}

function cancelledError(): MeridianError {
  return new MeridianError("CANCELLED", "Transfer cancelled");
}

async function runChunkWindow(
  totalBytes: number,
  isCancelled: () => boolean,
  worker: (chunkIndex: number) => Promise<void>,
): Promise<void> {
  const totalChunks = Math.ceil(totalBytes / TRANSFER_CHUNK_BYTES);
  let next = 0;
  let failure: unknown = null;
  let hasFailure = false;
  const inFlight = new Set<Promise<void>>();

  const launch = (index: number): void => {
    const entry: { promise: Promise<void> | null } = { promise: null };
    entry.promise = (async (): Promise<void> => {
      try {
        await worker(index);
      } catch (error) {
        if (!hasFailure) {
          hasFailure = true;
          failure = error;
        }
      } finally {
        const current = entry.promise;
        if (current) inFlight.delete(current);
      }
    })();
    inFlight.add(entry.promise);
  };

  while (next < totalChunks || inFlight.size > 0) {
    while (
      !hasFailure &&
      !isCancelled() &&
      next < totalChunks &&
      inFlight.size < TRANSFER_WINDOW
    ) {
      launch(next);
      next += 1;
    }
    if (inFlight.size === 0) break;
    await Promise.race(inFlight);
  }
  if (isCancelled()) throw cancelledError();
  if (hasFailure) throw failure;
}

function sftpOpen(sftp: PipelinedSftp, path: string, mode: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    try {
      sftp.open(path, mode, (err, handle) => (err ? reject(err) : resolve(handle)));
    } catch (error) {
      reject(error);
    }
  });
}

function sftpRead(
  sftp: PipelinedSftp,
  handle: Buffer,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
): Promise<number> {
  return new Promise((resolve, reject) => {
    try {
      sftp.read(handle, buffer, offset, length, position, (err, bytesRead) =>
        err ? reject(err) : resolve(bytesRead),
      );
    } catch (error) {
      reject(error);
    }
  });
}

function sftpWrite(
  sftp: PipelinedSftp,
  handle: Buffer,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      sftp.write(handle, buffer, offset, length, position, (err) =>
        err ? reject(err) : resolve(),
      );
    } catch (error) {
      reject(error);
    }
  });
}

async function sftpCloseQuiet(sftp: PipelinedSftp, handle: Buffer): Promise<void> {
  await new Promise<void>((resolve) => {
    try {
      sftp.close(handle, () => resolve());
    } catch {
      resolve();
    }
  });
}

/**
 * Download `remotePath` (whose size is `options.total`) into the local part
 * file `localPartPath` with `TRANSFER_WINDOW` reads in flight. The caller
 * owns renaming/removing the part file.
 */
export async function pipelinedDownload(
  sftp: PipelinedSftp,
  remotePath: string,
  localPartPath: string,
  options: PipelinedTransferOptions,
): Promise<void> {
  const { total, isCancelled, onProgress } = options;
  const remote = await sftpOpen(sftp, remotePath, "r");
  let local;
  try {
    local = await openLocalFile(localPartPath, "w");
  } catch (error) {
    await sftpCloseQuiet(sftp, remote);
    throw error;
  }
  try {
    await runChunkWindow(total, isCancelled, async (index) => {
      const start = index * TRANSFER_CHUNK_BYTES;
      const length = Math.min(TRANSFER_CHUNK_BYTES, total - start);
      const buffer = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        if (isCancelled()) throw cancelledError();
        const bytesRead = await sftpRead(
          sftp,
          remote,
          buffer,
          filled,
          length - filled,
          start + filled,
        );
        if (bytesRead === 0) {
          throw new MeridianError(
            "INTERNAL",
            `Remote file ended unexpectedly at byte ${start + filled} of ${total}`,
          );
        }
        filled += bytesRead;
        onProgress(bytesRead);
      }
      let written = 0;
      while (written < length) {
        const { bytesWritten } = await local.write(
          buffer,
          written,
          length - written,
          start + written,
        );
        if (bytesWritten === 0) {
          throw new MeridianError("INTERNAL", "Local write made no progress");
        }
        written += bytesWritten;
      }
    });
  } finally {
    await local.close().catch(() => undefined);
    await sftpCloseQuiet(sftp, remote);
  }
}

/**
 * Upload the local file at `localPath` (size `options.total`) to the remote
 * part path `remotePartPath` with `TRANSFER_WINDOW` writes in flight. The
 * caller owns renaming/removing the part file.
 */
export async function pipelinedUpload(
  sftp: PipelinedSftp,
  localPath: string,
  remotePartPath: string,
  options: PipelinedTransferOptions,
): Promise<void> {
  const { total, isCancelled, onProgress } = options;
  const local = await openLocalFile(localPath, "r");
  let remote: Buffer;
  try {
    remote = await sftpOpen(sftp, remotePartPath, "w");
  } catch (error) {
    await local.close().catch(() => undefined);
    throw error;
  }
  try {
    await runChunkWindow(total, isCancelled, async (index) => {
      const start = index * TRANSFER_CHUNK_BYTES;
      const length = Math.min(TRANSFER_CHUNK_BYTES, total - start);
      const buffer = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        if (isCancelled()) throw cancelledError();
        const { bytesRead } = await local.read(
          buffer,
          filled,
          length - filled,
          start + filled,
        );
        if (bytesRead === 0) {
          throw new MeridianError(
            "INTERNAL",
            `Local file ended unexpectedly at byte ${start + filled} of ${total}`,
          );
        }
        filled += bytesRead;
      }
      if (isCancelled()) throw cancelledError();
      await sftpWrite(sftp, remote, buffer, 0, length, start);
      onProgress(length);
    });
  } finally {
    await local.close().catch(() => undefined);
    await sftpCloseQuiet(sftp, remote);
  }
}

export interface PipelinedCopyOptions extends PipelinedTransferOptions {
  /** Formatted as `on source <server name>: <path>` (never ids). */
  sourceLabel: string;
  /** Formatted as `on destination <server name>: <path>` (never ids). */
  destinationLabel: string;
}

function withSideLabel(error: unknown, label: string): MeridianError {
  const n = normalizeSftpError(error);
  return new MeridianError(n.code, `${n.message} ${label}`);
}

/** Stream source->destination SFTP with bounded memory (32KB chunks, windowed). */
export async function pipelinedCopy(
  source: PipelinedSftp,
  sourcePath: string,
  destination: PipelinedSftp,
  destinationPartPath: string,
  options: PipelinedCopyOptions,
): Promise<void> {
  const { total, isCancelled, onProgress } = options;
  let srcHandle: Buffer;
  try {
    srcHandle = await sftpOpen(source, sourcePath, "r");
  } catch (error) {
    throw withSideLabel(error, options.sourceLabel);
  }
  let dstHandle: Buffer;
  try {
    dstHandle = await sftpOpen(destination, destinationPartPath, "w");
  } catch (error) {
    await sftpCloseQuiet(source, srcHandle);
    throw withSideLabel(error, options.destinationLabel);
  }
  try {
    await runChunkWindow(total, isCancelled, async (index) => {
      const start = index * TRANSFER_CHUNK_BYTES;
      const length = Math.min(TRANSFER_CHUNK_BYTES, total - start);
      const buffer = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        if (isCancelled()) throw cancelledError();
        let bytesRead: number;
        try {
          bytesRead = await sftpRead(
            source,
            srcHandle,
            buffer,
            filled,
            length - filled,
            start + filled,
          );
        } catch (error) {
          throw withSideLabel(error, options.sourceLabel);
        }
        if (bytesRead === 0) {
          throw new MeridianError(
            "INTERNAL",
            `Remote file ended unexpectedly at byte ${start + filled} of ${total} ${options.sourceLabel}`,
          );
        }
        filled += bytesRead;
      }
      if (isCancelled()) throw cancelledError();
      try {
        await sftpWrite(destination, dstHandle, buffer, 0, length, start);
      } catch (error) {
        throw withSideLabel(error, options.destinationLabel);
      }
      onProgress(length);
    });
  } finally {
    await sftpCloseQuiet(source, srcHandle);
    await sftpCloseQuiet(destination, dstHandle);
  }
}

/** Encode editor content, enforcing the text editor's size limit. */
function textBuffer(content: string): Buffer {
  if (typeof content !== "string") {
    throw new MeridianError("VALIDATION", "Content must be a string");
  }
  const buffer = Buffer.from(content, "utf8");
  if (buffer.length > MAX_TEXT_FILE_BYTES) {
    throw new MeridianError(
      "QUOTA",
      `Content exceeds the ${MAX_TEXT_FILE_BYTES} byte limit for the text editor`,
    );
  }
  return buffer;
}

/** CONFLICT unless the file still has the modification time it was read with. */
function assertUnmodified(existing: Stats | null, expectedModifiedAt: string): void {
  const expectedMs = Date.parse(expectedModifiedAt);
  if (Number.isNaN(expectedMs)) {
    throw new MeridianError(
      "VALIDATION",
      "expectedModifiedAt is not a valid timestamp",
    );
  }
  // SFTP stores mtime at second granularity.
  if (!existing || Math.floor(expectedMs / 1000) !== Math.floor(existing.mtime)) {
    throw new MeridianError("CONFLICT", "File has been modified since it was read");
  }
}

/* -------------------------------------------------------------------------- */
/* SFTP (T5a) — SftpService                                                    */
/* -------------------------------------------------------------------------- */

export type SftpEventEmitter = (event: MeridianEvent) => void;

export interface SftpServiceDeps {
  store: JsonStore<PersistedState>;
  secrets?: SecretStore;
  connectionManager?: ConnectionManager;
  logger: SshLogger;
  emit: SftpEventEmitter;
  /** Asks for the sudo password; without it only passwordless sudo works. */
  authPromptBroker?: AuthPromptBroker;
}

interface ChannelEntry {
  serverId: string;
  sftp: SFTPWrapper | null;
  connection: { status: string } | null;
  lease: ConnectionLease | null;
  opening: Promise<SFTPWrapper> | null;
  idleTimer: NodeJS.Timeout | null;
  refHeld: boolean;
}

interface TransferRecord {
  snapshot: TransferSnapshot;
  localPath: string;
  remoteDir?: string;
  cancelled: boolean;
  lastProgressEmit: number;
  promise: Promise<void> | null;
  /* Copy (T10c) */
  copySourcePath?: string;
  copySourceServerId?: string;
  copyDestServerId?: string;
  copyDestDir?: string;
  copyOverwrite?: boolean;
}

export class SftpService {
  readonly store: JsonStore<PersistedState>;
  readonly logger: SshLogger;
  readonly emit: SftpEventEmitter;
  readonly connectionManager: ConnectionManager;

  private readonly authPromptBroker: AuthPromptBroker | null;
  private readonly channels = new Map<string, ChannelEntry>();
  private readonly transferMap = new Map<string, TransferRecord>();
  private readonly queue: string[] = [];
  private runningCount = 0;
  private closed = false;

  constructor(deps: SftpServiceDeps) {
    this.store = deps.store;
    this.logger = deps.logger;
    this.emit = deps.emit;
    this.authPromptBroker = deps.authPromptBroker ?? null;
    if (deps.connectionManager) {
      this.connectionManager = deps.connectionManager;
    } else if (deps.secrets) {
      this.connectionManager = new ConnectionManager({
        store: deps.store,
        secrets: deps.secrets,
        logger: deps.logger,
      });
    } else {
      throw new MeridianError(
        "VALIDATION",
        "SftpService requires a connectionManager (or secrets to build one)",
      );
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Channel management                                                      */
  /* ---------------------------------------------------------------------- */

  private assertOpen(): void {
    if (this.closed) throw new MeridianError("CANCELLED", "SFTP service is closed");
  }

  private async getSftp(serverId: string): Promise<SFTPWrapper> {
    this.assertOpen();
    let entry = this.channels.get(serverId);
    if (entry?.sftp && entry.connection?.status !== "closed") {
      this.touch(serverId);
      return entry.sftp;
    }
    if (entry?.sftp) {
      // Connection died under the channel: drop and reopen below.
      this.dropChannel(entry, false);
      entry = undefined;
    }
    if (!entry) {
      entry = {
        serverId,
        sftp: null,
        connection: null,
        lease: null,
        opening: null,
        idleTimer: null,
        refHeld: false,
      };
      this.channels.set(serverId, entry);
    }
    if (!entry.opening) {
      const current = entry;
      current.opening = (async (): Promise<SFTPWrapper> => {
        // Pool placement + channel-open retry live in the manager; the
        // lease names the exact connection holding this SFTP channel.
        const opened = await this.connectionManager.openSftp(serverId, {
          interactive: true,
        });
        current.connection = opened.lease.connection;
        current.lease = opened.lease;
        current.refHeld = true;
        if (this.closed) {
          throw new MeridianError("CANCELLED", "SFTP service is closed");
        }
        const sftp = opened.sftp;
        current.sftp = sftp;
        const onGone = (): void => {
          if (this.channels.get(serverId) === current) {
            this.dropChannel(current, false);
          }
        };
        sftp.on("close", onGone);
        sftp.on("error", onGone);
        return sftp;
      })();
    }
    const opening = entry.opening;
    if (!opening) {
      throw new MeridianError("NETWORK", "Failed to open SFTP channel");
    }
    try {
      const sftp = await opening;
      this.touch(serverId);
      return sftp;
    } catch (error) {
      if (entry && this.channels.get(serverId) === entry && !entry.sftp) {
        this.dropChannel(entry, false);
      }
      if (this.closed && error instanceof MeridianError) throw error;
      throw error instanceof MeridianError
        ? error
        : normalizeSftpError(error, `opening SFTP channel for ${serverId}`);
    } finally {
      if (entry.opening === opening) entry.opening = null;
    }
  }

  private touch(serverId: string): void {
    const entry = this.channels.get(serverId);
    if (!entry?.sftp) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (this.closed) return;
      if (this.hasActiveTransfer(serverId)) {
        this.touch(serverId);
        return;
      }
      if (this.channels.get(serverId) === entry) {
        this.dropChannel(entry, true);
      }
    }, SFTP_CHANNEL_IDLE_MS);
    entry.idleTimer.unref?.();
  }

  private hasActiveTransfer(serverId: string): boolean {
    for (const rec of this.transferMap.values()) {
      if (
        (rec.snapshot.serverId === serverId ||
          rec.copyDestServerId === serverId ||
          rec.snapshot.destinationServerId === serverId) &&
        (rec.snapshot.state === "queued" || rec.snapshot.state === "running")
      ) {
        return true;
      }
    }
    return false;
  }

  /** Drop a channel entry: clear timer, optionally end SFTP, release ref once. */
  private dropChannel(entry: ChannelEntry, endSftp: boolean): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (this.channels.get(entry.serverId) === entry) {
      this.channels.delete(entry.serverId);
    }
    const sftp = entry.sftp;
    entry.sftp = null;
    entry.connection = null;
    if (entry.lease) {
      const lease = entry.lease;
      entry.lease = null;
      entry.refHeld = false;
      lease.release();
    }
    if (endSftp && sftp) {
      try {
        sftp.end();
      } catch {
        // best effort
      }
    }
  }

  /** Close all cached channels (service remains usable). Used after pooled
   *  connections are closed wholesale (backup import). */
  async closeAllChannels(): Promise<void> {
    const entries = [...this.channels.values()];
    this.channels.clear();
    for (const entry of entries) {
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      const sftp = entry.sftp;
      entry.sftp = null;
      entry.connection = null;
      if (entry.lease) {
        const lease = entry.lease;
        entry.lease = null;
        entry.refHeld = false;
        lease.release();
      }
      if (sftp) {
        try {
          sftp.end();
        } catch {
          // best effort
        }
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Callback helpers                                                        */
  /* ---------------------------------------------------------------------- */

  private readdirEntries(
    sftp: SFTPWrapper,
    path: string,
  ): Promise<{ filename: string; attrs: Stats }[]> {
    return new Promise((resolve, reject) => {
      sftp.readdir(path, (err, list) => {
        if (err) reject(normalizeSftpError(err, path));
        else resolve(list.map((f) => ({ filename: f.filename, attrs: f.attrs })));
      });
    });
  }

  private lstat(sftp: SFTPWrapper, path: string): Promise<Stats> {
    return new Promise((resolve, reject) => {
      sftp.lstat(path, (err, stats) =>
        err ? reject(normalizeSftpError(err, path)) : resolve(stats),
      );
    });
  }

  private statFollow(sftp: SFTPWrapper, path: string): Promise<Stats> {
    return new Promise((resolve, reject) => {
      sftp.stat(path, (err, stats) =>
        err ? reject(normalizeSftpError(err, path)) : resolve(stats),
      );
    });
  }

  private tryLstat(sftp: SFTPWrapper, path: string): Promise<Stats | null> {
    return this.lstat(sftp, path).catch((error: unknown) => {
      if (error instanceof MeridianError && error.code === "SFTP_NOT_FOUND") {
        return null;
      }
      throw error;
    });
  }

  private readlink(sftp: SFTPWrapper, path: string): Promise<string> {
    return new Promise((resolve, reject) => {
      sftp.readlink(path, (err, target) =>
        err ? reject(normalizeSftpError(err, path)) : resolve(target),
      );
    });
  }

  private realpath(sftp: SFTPWrapper, path: string): Promise<string> {
    return new Promise((resolve, reject) => {
      try {
        sftp.realpath(path, (err, abs) =>
          err ? reject(normalizeSftpError(err, path)) : resolve(abs),
        );
      } catch (error) {
        reject(normalizeSftpError(error, path));
      }
    });
  }

  /** Raw POSIX rename (`posix-rename@openssh.com`); rejects with the raw error. */
  private extRename(sftp: SFTPWrapper, src: string, dst: string): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        sftp.ext_openssh_rename(src, dst, (err) => (err ? reject(err) : resolve()));
      } catch (error) {
        reject(error);
      }
    });
  }

  private plainRename(sftp: SFTPWrapper, src: string, dst: string): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        sftp.rename(src, dst, (err) => (err ? reject(err) : resolve()));
      } catch (error) {
        reject(error);
      }
    });
  }

  private isUnsupportedRenameError(error: unknown): boolean {
    if (error instanceof MeridianError && error.code === "UNSUPPORTED") return true;
    const shape =
      typeof error === "object" && error !== null ? (error as ErrorShape) : null;
    if (shape?.code === 8) return true;
    return /does not support|not supported|unsupported/i.test(errorMessage(error));
  }

  /**
   * Rename `src` over `dst`, replacing it. Tries the OpenSSH POSIX rename
   * first; on servers without it, falls back to plain rename, and if that
   * still cannot replace, unlinks the destination and retries once.
   */
  private async renameReplace(
    sftp: SFTPWrapper,
    src: string,
    dst: string,
  ): Promise<void> {
    try {
      await this.extRename(sftp, src, dst);
      return;
    } catch {
      // Fall through to legacy rename attempts.
    }
    try {
      await this.plainRename(sftp, src, dst);
      return;
    } catch {
      // Destination may exist on a server whose rename cannot replace it.
    }
    try {
      await this.voidOp((cb) => sftp.unlink(dst, cb), dst);
    } catch {
      // Destination may not exist; the retry below surfaces the real error.
    }
    try {
      await this.plainRename(sftp, src, dst);
    } catch (error) {
      throw normalizeSftpError(error, dst);
    }
  }

  private voidOp(
    operate: (cb: (err?: Error | null) => void) => void,
    context: string,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        operate((err) => (err ? reject(normalizeSftpError(err, context)) : resolve()));
      } catch (error) {
        reject(normalizeSftpError(error, context));
      }
    });
  }

  /**
   * Type of the path a symlink points at (by following the link), or
   * undefined for broken/unresolvable links. Never throws: a bad link must
   * not fail the listing/stat it appears in.
   */
  private async linkTargetType(
    sftp: SFTPWrapper,
    path: string,
  ): Promise<SftpEntryType | undefined> {
    try {
      const targetStats = await this.statFollow(sftp, path);
      return entryType(targetStats) === "symlink" ? undefined : entryType(targetStats);
    } catch {
      return undefined;
    }
  }

  private async entryFor(sftp: SFTPWrapper, path: string): Promise<SftpEntry> {
    const stats = await this.lstat(sftp, path);
    if (stats.isSymbolicLink()) {
      let linkTarget: string | undefined;
      try {
        linkTarget = await this.readlink(sftp, path);
      } catch {
        // Broken/unreadable link: still report the symlink entry.
      }
      const targetType = await this.linkTargetType(sftp, path);
      return statsToEntry(path, stats, {
        ...(linkTarget !== undefined ? { linkTarget } : {}),
        ...(targetType !== undefined ? { linkTargetType: targetType } : {}),
      });
    }
    return statsToEntry(path, stats);
  }

  /* ---------------------------------------------------------------------- */
  /* Remote operations                                                       */
  /* ---------------------------------------------------------------------- */

  async home(serverId: string): Promise<string> {
    const sftp = await this.getSftp(serverId);
    try {
      const resolved = await new Promise<string>((resolve, reject) => {
        sftp.realpath(".", (err, abs) =>
          err ? reject(normalizeSftpError(err, "home")) : resolve(abs),
        );
      });
      return validateRemotePath(resolved);
    } finally {
      this.touch(serverId);
    }
  }

  async list(serverId: string, path: string): Promise<SftpListing> {
    const dir = validateRemotePath(path);
    const sftp = await this.getSftp(serverId);
    try {
      const raw = await this.readdirEntries(sftp, dir);
      const entries = await Promise.all(
        raw
          .filter((e) => e.filename !== "." && e.filename !== ".." && e.filename !== "")
          .map(async (e): Promise<SftpEntry> => {
            const childPath = posix.join(dir, e.filename);
            const type = entryType(e.attrs);
            if (type === "symlink") {
              let linkTarget: string | undefined;
              try {
                linkTarget = await this.readlink(sftp, childPath);
              } catch {
                // best effort
              }
              const targetType = await this.linkTargetType(sftp, childPath);
              return statsToEntry(childPath, e.attrs, {
                ...(linkTarget !== undefined ? { linkTarget } : {}),
                ...(targetType !== undefined ? { linkTargetType: targetType } : {}),
              });
            }
            return statsToEntry(childPath, e.attrs);
          }),
      );
      return { path: dir, entries: sortSftpEntries(entries) };
    } finally {
      this.touch(serverId);
    }
  }

  async stat(serverId: string, path: string): Promise<SftpEntry> {
    const target = validateRemotePath(path);
    const sftp = await this.getSftp(serverId);
    try {
      return await this.entryFor(sftp, target);
    } finally {
      this.touch(serverId);
    }
  }

  async mkdir(serverId: string, path: string): Promise<void> {
    const target = validateRemotePath(path);
    const sftp = await this.getSftp(serverId);
    try {
      // Deterministic CONFLICT (some servers report a bare FAILURE here).
      if (await this.tryLstat(sftp, target)) {
        throw new MeridianError("CONFLICT", `Already exists: ${target}`);
      }
      await this.voidOp((cb) => sftp.mkdir(target, cb), target);
    } finally {
      this.touch(serverId);
    }
  }

  async rename(serverId: string, from: string, to: string): Promise<void> {
    const src = validateRemotePath(from);
    const dst = validateRemotePath(to);
    const sftp = await this.getSftp(serverId);
    try {
      // Surface a missing source as SFTP_NOT_FOUND, and never overwrite:
      // plain SFTP rename reports a bare FAILURE when the destination exists.
      await this.lstat(sftp, src);
      if (await this.tryLstat(sftp, dst)) {
        throw new MeridianError("CONFLICT", `Destination already exists: ${dst}`);
      }
      try {
        await this.plainRename(sftp, src, dst);
      } catch (error) {
        // Race: destination appeared between the check and the rename.
        if (await this.tryLstat(sftp, dst).catch(() => null)) {
          throw new MeridianError("CONFLICT", `Destination already exists: ${dst}`);
        }
        throw normalizeSftpError(error, src);
      }
    } finally {
      this.touch(serverId);
    }
  }

  async remove(serverId: string, path: string, recursive = false): Promise<void> {
    const target = validateRemotePath(path);
    if (target === "/") {
      throw new MeridianError("VALIDATION", "Refusing to remove '/'");
    }
    const sftp = await this.getSftp(serverId);
    try {
      if (recursive) {
        await this.removeRecursive(sftp, target);
        return;
      }
      const stats = await this.lstat(sftp, target);
      if (stats.isDirectory()) {
        // Explicit emptiness check: servers report a bare FAILURE otherwise.
        const children = await this.readdirEntries(sftp, target);
        const hasEntries = children.some(
          (c) => c.filename !== "." && c.filename !== ".." && c.filename !== "",
        );
        if (hasEntries) {
          throw new MeridianError("CONFLICT", `Directory is not empty: ${target}`);
        }
        await this.voidOp((cb) => sftp.rmdir(target, cb), target);
      } else {
        await this.voidOp((cb) => sftp.unlink(target, cb), target);
      }
    } finally {
      this.touch(serverId);
    }
  }

  /** Recursive delete using lstat only — symlinks are unlinked, never followed. */
  private async removeRecursive(sftp: SFTPWrapper, path: string): Promise<void> {
    const stats = await this.lstat(sftp, path);
    if (!stats.isDirectory()) {
      // Files, symlinks (incl. links to directories) and specials: unlink.
      await this.voidOp((cb) => sftp.unlink(path, cb), path);
      return;
    }
    const children = await this.readdirEntries(sftp, path);
    for (const child of children) {
      if (child.filename === "." || child.filename === ".." || child.filename === "") {
        continue;
      }
      await this.removeRecursive(sftp, posix.join(path, child.filename));
    }
    await this.voidOp((cb) => sftp.rmdir(path, cb), path);
  }

  async chmod(serverId: string, path: string, mode: number): Promise<void> {
    const target = validateRemotePath(path);
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
      throw new MeridianError(
        "VALIDATION",
        "Mode must be an integer between 0 and 0o7777",
      );
    }
    const sftp = await this.getSftp(serverId);
    try {
      await this.voidOp((cb) => sftp.chmod(target, mode, cb), target);
    } finally {
      this.touch(serverId);
    }
  }

  async readText(serverId: string, path: string): Promise<SftpTextFile> {
    const target = validateRemotePath(path);
    const sftp = await this.getSftp(serverId);
    try {
      const stats = await this.statFollow(sftp, target);
      if (!stats.isFile()) {
        throw new MeridianError("UNSUPPORTED", `Not a regular file: ${target}`);
      }
      if (stats.size > MAX_TEXT_FILE_BYTES) {
        throw new MeridianError(
          "QUOTA",
          `File exceeds the ${MAX_TEXT_FILE_BYTES} byte limit for the text editor`,
        );
      }
      const buffer = await new Promise<Buffer>((resolve, reject) => {
        sftp.readFile(target, (err, data) =>
          err ? reject(normalizeSftpError(err, target)) : resolve(data),
        );
      });
      if (buffer.length > MAX_TEXT_FILE_BYTES) {
        throw new MeridianError(
          "QUOTA",
          `File exceeds the ${MAX_TEXT_FILE_BYTES} byte limit for the text editor`,
        );
      }
      if (isBinaryContent(buffer)) {
        throw new MeridianError(
          "UNSUPPORTED",
          "File appears to be binary and cannot be opened as text",
        );
      }
      return {
        path: target,
        content: buffer.toString("utf8"),
        size: buffer.length,
        modifiedAt: new Date(stats.mtime * 1000).toISOString(),
      };
    } finally {
      this.touch(serverId);
    }
  }

  async writeText(
    serverId: string,
    path: string,
    content: string,
    options: { expectedModifiedAt?: string; create?: boolean } = {},
  ): Promise<SftpEntry> {
    const target = validateRemotePath(path);
    const buffer = textBuffer(content);
    const sftp = await this.getSftp(serverId);
    try {
      // Resolve symlinks up front: saving writes to the resolved target so
      // the link stays a link (and its target's mode/ownership are preserved).
      const linkStats = await this.tryLstat(sftp, target);
      let effectiveTarget = target;
      let existing: Stats | null = linkStats;
      let forceInPlace = false;
      if (linkStats?.isSymbolicLink()) {
        try {
          effectiveTarget = validateRemotePath(await this.realpath(sftp, target));
          existing = await this.tryLstat(sftp, effectiveTarget);
        } catch {
          // Unresolvable link: write in place (the server follows the link).
          forceInPlace = true;
          existing = linkStats;
        }
      }

      if (options.create === true && (linkStats || existing)) {
        throw new MeridianError("CONFLICT", `File already exists: ${target}`);
      }
      if (options.expectedModifiedAt !== undefined) {
        assertUnmodified(existing, options.expectedModifiedAt);
      }
      const preserveMode =
        existing && !existing.isSymbolicLink() ? existing.mode & 0o7777 : undefined;
      const mode = preserveMode ?? 0o644;

      const writeInPlace = async (): Promise<void> => {
        await new Promise<void>((resolve, reject) => {
          sftp.writeFile(effectiveTarget, buffer, { mode }, (err) =>
            err ? reject(normalizeSftpError(err, effectiveTarget)) : resolve(),
          );
        });
        if (preserveMode !== undefined) {
          try {
            await this.voidOp(
              (cb) => sftp.chmod(effectiveTarget, preserveMode, cb),
              effectiveTarget,
            );
          } catch (error) {
            // A user who may write the file but does not own it is refused
            // here, after the content was already saved.
            if (normalizeSftpError(error).code !== "PERMISSION_DENIED") throw error;
          }
        }
      };

      // Preferred path: write a temp file in the same directory and rename
      // it over the target with the OpenSSH POSIX rename (plain SFTP rename
      // refuses to replace). Fall back to writing in place only when the
      // temp file cannot be created, its ownership would change, or the
      // server lacks posix-rename. The temp is removed on every path.
      let savedAtomically = false;
      if (!forceInPlace) {
        const dir = posix.dirname(effectiveTarget);
        const tempPath = posix.join(dir, `.meridian-tmp-${randomUUID()}`);
        let tempWritten = false;
        try {
          try {
            await new Promise<void>((resolve, reject) => {
              sftp.writeFile(tempPath, buffer, { mode }, (err) =>
                err ? reject(err) : resolve(),
              );
            });
            tempWritten = true;
          } catch {
            // Temp cannot be created here (e.g. directory not writable):
            // fall back to writing in place below.
            tempWritten = false;
          }
          if (tempWritten) {
            await this.voidOp((cb) => sftp.chmod(tempPath, mode, cb), tempPath);
            const ownershipMatches =
              !existing || existing.isSymbolicLink()
                ? true
                : await this.lstat(sftp, tempPath).then(
                    (tempStats) =>
                      tempStats.uid === existing.uid && tempStats.gid === existing.gid,
                    () => false,
                  );
            if (ownershipMatches) {
              try {
                await this.extRename(sftp, tempPath, effectiveTarget);
                tempWritten = false;
                savedAtomically = true;
              } catch (error) {
                if (!this.isUnsupportedRenameError(error)) {
                  throw normalizeSftpError(error, effectiveTarget);
                }
                // Server lacks posix-rename: fall back to in-place write.
              }
            }
            // Ownership would change: fall back to in-place write.
          }
        } finally {
          if (tempWritten) {
            try {
              await this.voidOp((cb) => sftp.unlink(tempPath, cb), tempPath);
            } catch {
              // best effort cleanup
            }
          }
        }
      }
      if (!savedAtomically) {
        await writeInPlace();
      }
      return await this.entryFor(sftp, effectiveTarget);
    } finally {
      this.touch(serverId);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Save as root                                                            */
  /* ---------------------------------------------------------------------- */

  /**
   * Replace an existing text file through sudo, keeping its owner and mode:
   * the content is staged in the login user's home and copied over the file.
   * Nothing is created, and the file is left alone when in doubt.
   */
  async writeTextSudo(
    serverId: string,
    path: string,
    content: string,
    options: { expectedModifiedAt?: string } = {},
  ): Promise<SftpEntry> {
    const target = validateRemotePath(path);
    const buffer = textBuffer(content);
    assertSudoPath(path);
    const sftp = await this.getSftp(serverId);
    try {
      const linkStats = await this.lstat(sftp, target);
      let resolved = target;
      if (linkStats.isSymbolicLink()) {
        resolved = validateRemotePath(await this.realpath(sftp, target));
        assertSudoPath(resolved);
      }
      const stats = await this.lstat(sftp, resolved);
      if (!stats.isFile()) {
        throw new MeridianError("UNSUPPORTED", `Not a regular file: ${resolved}`);
      }
      // Only existing text files that the login user can read.
      await this.readText(serverId, resolved);

      const baseline =
        options.expectedModifiedAt ?? new Date(stats.mtime * 1000).toISOString();
      // Looked up each time: the channel may be closed while a prompt is open.
      const assertStillCurrent = async (): Promise<void> => {
        const now = await this.tryLstat(await this.getSftp(serverId), resolved);
        assertUnmodified(now, baseline);
        if (!now?.isFile()) {
          throw new MeridianError("CONFLICT", `No longer a regular file: ${resolved}`);
        }
      };
      await assertStillCurrent();

      const home = await this.home(serverId);
      const tempPath = posix.join(home, `.meridian-tmp-${randomUUID()}`);
      assertSudoPath(tempPath);
      try {
        await this.stageFile(serverId, tempPath, buffer);
        await assertStillCurrent();
        let outcome = await this.runSudo(serverId, "passwordless", tempPath, resolved);
        if (outcome.kind === "password-required") {
          const password = await this.askSudoPassword(serverId, resolved);
          await assertStillCurrent();
          outcome = await this.runSudo(
            serverId,
            "password",
            tempPath,
            resolved,
            password,
          );
        }
        if (outcome.kind !== "saved") {
          throw outcome.kind === "failed"
            ? outcome.error
            : new MeridianError("AUTH_FAILED", `sudo asked again: ${resolved}`);
        }
      } finally {
        await this.removeStaged(serverId, tempPath);
      }
      return await this.entryFor(await this.getSftp(serverId), resolved);
    } finally {
      this.touch(serverId);
    }
  }

  private async stageFile(
    serverId: string,
    tempPath: string,
    buffer: Buffer,
  ): Promise<void> {
    const sftp = await this.getSftp(serverId);
    try {
      await this.voidOp(
        (cb) => sftp.writeFile(tempPath, buffer, { mode: 0o600, flag: "wx" }, cb),
        tempPath,
      );
    } catch (error) {
      const cause = normalizeSftpError(error);
      throw new MeridianError(
        cause.code,
        `Could not stage a temporary copy; file not changed: ${cause.message}`,
      );
    }
  }

  private async askSudoPassword(serverId: string, path: string): Promise<string> {
    const server = this.store.data.servers.find((s) => s.id === serverId);
    if (!this.authPromptBroker || !server) {
      throw new MeridianError(
        "UNSUPPORTED",
        `sudo needs a password, which cannot be asked for; file not changed: ${path}`,
      );
    }
    let answers: string[] = [];
    try {
      answers = await this.authPromptBroker.ask({
        serverId,
        serverName: server.name,
        username: server.username,
        host: server.host,
        instructions: `Saving ${path} as root.`,
        prompts: [{ text: `sudo password for ${server.username}`, echo: false }],
        interactive: true,
      });
    } catch {
      // Cancelled, timed out or locked: reported below.
    }
    const password = answers[0];
    if (password === undefined) {
      throw new MeridianError(
        "CANCELLED",
        `No password was entered; file not changed: ${path}`,
      );
    }
    if (["\0", "\r", "\n"].some((c) => password.includes(c))) {
      throw new MeridianError(
        "VALIDATION",
        `The password contains a line break or NUL; file not changed: ${path}`,
      );
    }
    return password;
  }

  /** One sudo attempt. The password goes to stdin, once, and nowhere else. */
  private async runSudo(
    serverId: string,
    attempt: SudoAttempt,
    tempPath: string,
    target: string,
    password?: string,
  ): Promise<SudoOutcome> {
    const handle: ExecStreamHandle = await this.connectionManager.execStream(
      serverId,
      buildSudoCommand(attempt, tempPath, target),
      { interactive: true },
    );
    if (password !== undefined && (!handle.write || !handle.end)) {
      handle.stop();
      throw new MeridianError(
        "UNSUPPORTED",
        `The password cannot be sent on this connection; file not changed: ${target}`,
      );
    }
    const result = await new Promise<SudoRunResult>((resolve) => {
      let stderr = Buffer.alloc(0);
      let settled = false;
      const finish = (code: number | null, timedOut = false): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, stderr: stderr.toString("utf8"), timedOut });
      };
      const timer = setTimeout(
        () => {
          finish(null, true);
          handle.stop();
        },
        password === undefined ? SUDO_TIMEOUT_MS : SUDO_PASSWORD_TIMEOUT_MS,
      );
      handle.onData((chunk, stream) => {
        if (stream !== "stderr") return;
        stderr = Buffer.concat([stderr, chunk]).subarray(-SUDO_STDERR_BYTES);
      });
      handle.onClose((info) => finish(info.code));
      try {
        if (password !== undefined) handle.write?.(`${password}\n`);
        handle.end?.();
      } catch {
        finish(null);
        handle.stop();
      }
    });
    return classifySudoResult(result, attempt, { temp: tempPath, target }, password);
  }

  /** Remove a staged copy. Never throws, so it cannot hide the real error. */
  private async removeStaged(serverId: string, tempPath: string): Promise<void> {
    const unlink = (sftp: SFTPWrapper): Promise<void> =>
      this.voidOp((cb) => sftp.unlink(tempPath, cb), tempPath);
    const gone = (error: unknown): boolean =>
      error instanceof MeridianError && error.code === "SFTP_NOT_FOUND";
    try {
      await unlink(await this.getSftp(serverId));
      return;
    } catch (error) {
      if (gone(error)) return;
    }
    try {
      // A channel of its own: the cached one may also be carrying transfers.
      const { sftp, lease } = await this.connectionManager.openSftp(serverId, {
        interactive: true,
      });
      try {
        await unlink(sftp);
      } finally {
        sftp.end();
        lease.release();
      }
    } catch (error) {
      if (gone(error)) return;
      this.logger.warn(
        `Could not remove a temporary copy on server ${serverId}: ${tempPath}`,
      );
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Files extras (T10c): preview / bookmarks / recents                      */
  /* ---------------------------------------------------------------------- */

  private async readRange(
    sftp: SFTPWrapper,
    path: string,
    offset: number,
    length: number,
  ): Promise<Buffer> {
    const pipe = asPipelinedSftp(sftp);
    const handle = await sftpOpen(pipe, path, "r").catch((e: unknown) => {
      throw normalizeSftpError(e, path);
    });
    try {
      const out = Buffer.alloc(length);
      let filled = 0;
      while (filled < length) {
        const n = await sftpRead(
          pipe,
          handle,
          out,
          filled,
          length - filled,
          offset + filled,
        ).catch((e: unknown) => {
          throw normalizeSftpError(e, path);
        });
        if (n === 0) break;
        filled += n;
      }
      return out.subarray(0, filled);
    } finally {
      await sftpCloseQuiet(pipe, handle);
    }
  }

  async readPreview(
    serverId: string,
    path: string,
    options: { offset?: number; tail?: boolean } = {},
  ): Promise<SftpPreviewResult> {
    const target = validateRemotePath(path);
    const sftp = await this.getSftp(serverId);
    try {
      const stats = await this.statFollow(sftp, target);
      const entry = await this.entryFor(sftp, target);
      if (!stats.isFile()) {
        return { kind: "metadata", path: target, entry, reason: "Not a regular file" };
      }
      const total = stats.size;
      // Tail mode for text/logs.
      if (options.tail) {
        let start = Math.max(0, total - PREVIEW_TEXT_CHUNK_BYTES);
        let buf = await this.readRange(sftp, target, start, total - start);
        if (isBinaryContent(buf))
          return {
            kind: "metadata",
            path: target,
            entry,
            reason: "File appears to be binary",
          };
        // Drop the partial first line unless the view starts at byte 0.
        if (start > 0) {
          const nl = buf.indexOf(0x0a);
          if (nl >= 0) {
            buf = buf.subarray(nl + 1);
            start += nl + 1;
          } else {
            buf = Buffer.alloc(0);
            start = total;
          }
        }
        const decoded = decodeUtf8Chunk(buf);
        return {
          kind: "text",
          path: target,
          content: decoded.text,
          offset: start,
          totalSize: total,
          hasMore: false,
          isTail: true,
          consumedBytes: decoded.consumed,
        };
      }
      const offset = options.offset ?? 0;
      if (offset > 0) {
        const len = Math.min(PREVIEW_TEXT_CHUNK_BYTES, Math.max(0, total - offset));
        const buf =
          len > 0 ? await this.readRange(sftp, target, offset, len) : Buffer.alloc(0);
        if (isBinaryContent(buf))
          return {
            kind: "metadata",
            path: target,
            entry,
            reason: "File appears to be binary",
          };
        const decoded = decodeUtf8Chunk(buf);
        return {
          kind: "text",
          path: target,
          content: decoded.text,
          offset,
          totalSize: total,
          hasMore: offset + decoded.consumed < total,
          consumedBytes: decoded.consumed,
        };
      }
      if (total <= MAX_PREVIEW_IMAGE_BYTES) {
        const buf =
          total > 0 ? await this.readRange(sftp, target, 0, total) : Buffer.alloc(0);
        const mime = sniffImageMime(buf);
        if (mime)
          return {
            kind: "image",
            path: target,
            data: new Uint8Array(buf),
            mimeType: mime,
            totalSize: total,
          };
        if (isBinaryContent(buf))
          return {
            kind: "metadata",
            path: target,
            entry,
            reason: "File appears to be binary",
          };
        const slice = buf.subarray(0, PREVIEW_TEXT_CHUNK_BYTES);
        const decoded = decodeUtf8Chunk(Buffer.from(slice));
        return {
          kind: "text",
          path: target,
          content: decoded.text,
          offset: 0,
          totalSize: total,
          hasMore: decoded.consumed < buf.length,
          consumedBytes: decoded.consumed,
        };
      }
      // >8MB: sniff header only.
      const head = await this.readRange(sftp, target, 0, Math.min(total, 8192));
      const mime = sniffImageMime(head);
      if (mime)
        return {
          kind: "metadata",
          path: target,
          entry,
          reason: `Image is larger than ${MAX_PREVIEW_IMAGE_BYTES} bytes and cannot be previewed`,
        };
      if (isBinaryContent(head))
        return {
          kind: "metadata",
          path: target,
          entry,
          reason: "File appears to be binary",
        };
      const buf = await this.readRange(
        sftp,
        target,
        0,
        Math.min(PREVIEW_TEXT_CHUNK_BYTES, total),
      );
      const decodedBig = decodeUtf8Chunk(buf);
      return {
        kind: "text",
        path: target,
        content: decodedBig.text,
        offset: 0,
        totalSize: total,
        hasMore: total > decodedBig.consumed,
        consumedBytes: decodedBig.consumed,
      };
    } finally {
      this.touch(serverId);
    }
  }

  private assertServerExists(serverId: string): void {
    if (!this.store.data.servers.some((s) => s.id === serverId)) {
      throw new MeridianError("NOT_FOUND", `Server '${serverId}' was not found`);
    }
  }

  listBookmarks(serverId: string): SftpBookmark[] {
    this.assertServerExists(serverId);
    return bookmarksForServer(this.store.data.sftpBookmarks, serverId);
  }

  saveBookmark(input: {
    serverId: string;
    path: string;
    name?: string;
    kind?: "folder" | "file";
    id?: string;
  }): SftpBookmark {
    this.assertServerExists(input.serverId);
    const path = validateRemotePath(input.path);
    const name = (input.name?.trim() || posix.basename(path) || "/").slice(0, 120);
    const existing = (this.store.data.sftpBookmarks ?? []).find(
      (x) =>
        x.serverId === input.serverId &&
        (input.id ? x.id === input.id : x.path === path),
    );
    const bookmark: SftpBookmark = {
      id: existing?.id ?? input.id ?? randomUUID(),
      serverId: input.serverId,
      path,
      name,
      kind: input.kind ?? existing?.kind ?? "folder",
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    // For rename-by-id, path may stay same; upsertBookmark handles dedup.
    let next: SftpBookmark[];
    try {
      next = upsertBookmark(this.store.data.sftpBookmarks ?? [], bookmark);
    } catch (e) {
      throw e instanceof MeridianError
        ? e
        : new MeridianError("QUOTA", "Bookmark limit reached");
    }
    this.store.update((d) => {
      d.sftpBookmarks = next;
    });
    this.store.flush();
    return bookmark;
  }

  removeBookmark(serverId: string, id: string): void {
    this.assertServerExists(serverId);
    this.store.update((d) => {
      d.sftpBookmarks = removeBookmarkById(d.sftpBookmarks ?? [], serverId, id);
    });
    this.store.flush();
  }

  listRecent(serverId: string): SftpRecentEntry[] {
    this.assertServerExists(serverId);
    return recentsForServer(this.store.data.sftpRecents, serverId);
  }

  recordRecent(input: {
    serverId: string;
    path: string;
    kind: "folder" | "file";
  }): void {
    this.assertServerExists(input.serverId);
    const path = validateRemotePath(input.path);
    const entry: SftpRecentEntry = {
      serverId: input.serverId,
      path,
      kind: input.kind,
      openedAt: new Date().toISOString(),
    };
    this.store.update((d) => {
      d.sftpRecents = upsertRecent(d.sftpRecents ?? [], entry);
    });
    this.store.flush();
  }

  clearRecent(serverId: string): void {
    this.assertServerExists(serverId);
    this.store.update((d) => {
      d.sftpRecents = (d.sftpRecents ?? []).filter((x) => x.serverId !== serverId);
    });
    this.store.flush();
  }

  enqueueCopy(input: {
    sourceServerId: string;
    sourcePath: string;
    destinationServerId: string;
    destinationDir: string;
    overwrite?: boolean;
  }): TransferSnapshot {
    this.assertOpen();
    const sourcePath = validateRemotePath(input.sourcePath);
    const destDir = validateRemotePath(input.destinationDir);
    if (!input.sourceServerId || !input.destinationServerId)
      throw new MeridianError(
        "VALIDATION",
        "Source and destination servers are required",
      );
    const name = posix.basename(sourcePath);
    if (name === "/" || name === "." || name === "..")
      throw new MeridianError("VALIDATION", "Cannot copy the root folder");
    const rec: TransferRecord = {
      snapshot: {
        id: randomUUID(),
        serverId: input.sourceServerId,
        direction: "copy",
        remotePath: sourcePath,
        localName: name,
        bytesTotal: 0,
        bytesDone: 0,
        state: "queued",
        sourceServerId: input.sourceServerId,
        destinationServerId: input.destinationServerId,
        destinationPath: posix.join(destDir, name),
      },
      localPath: "",
      remoteDir: destDir,
      cancelled: false,
      lastProgressEmit: 0,
      promise: null,
      copySourcePath: sourcePath,
      copySourceServerId: input.sourceServerId,
      copyDestServerId: input.destinationServerId,
      copyDestDir: destDir,
      copyOverwrite: input.overwrite ?? false,
    };
    this.transferMap.set(rec.snapshot.id, rec);
    this.queue.push(rec.snapshot.id);
    this.emitTransfer(rec);
    const queued = { ...rec.snapshot };
    this.pump();
    return queued;
  }

  /* ---------------------------------------------------------------------- */
  /* Transfers                                                               */
  /* ---------------------------------------------------------------------- */

  enqueueUpload(
    serverId: string,
    localPath: string,
    remoteDir: string,
  ): TransferSnapshot {
    this.assertOpen();
    const dir = validateRemotePath(remoteDir);
    if (typeof localPath !== "string" || localPath.length === 0) {
      throw new MeridianError("VALIDATION", "Local path must not be empty");
    }
    const localName = basename(localPath);
    const rec: TransferRecord = {
      snapshot: {
        id: randomUUID(),
        serverId,
        direction: "upload",
        remotePath: posix.join(dir, localName),
        localName,
        bytesTotal: 0,
        bytesDone: 0,
        state: "queued",
      },
      localPath,
      remoteDir: dir,
      cancelled: false,
      lastProgressEmit: 0,
      promise: null,
    };
    this.transferMap.set(rec.snapshot.id, rec);
    this.queue.push(rec.snapshot.id);
    this.emitTransfer(rec);
    const queued = { ...rec.snapshot };
    this.pump();
    return queued;
  }

  /**
   * Queue uploads for drag-and-dropped local paths (T5c). Only existing
   * regular files are enqueued (in input order); directories, other types
   * and unreadable paths come back as `skipped`. An existing remote file
   * with the same name is replaced by the transfer (part file + rename),
   * exactly like the picker upload — the renderer confirms first.
   */
  async enqueueUploadPaths(
    serverId: string,
    remoteDir: string,
    paths: readonly string[],
  ): Promise<SftpUploadPathsResult> {
    this.assertOpen();
    validateRemotePath(remoteDir);
    const { accepted, skipped } = await classifyLocalUploadPaths(paths);
    const transfers = accepted.map((localPath) =>
      this.enqueueUpload(serverId, localPath, remoteDir),
    );
    return { transfers, skipped };
  }

  enqueueDownload(
    serverId: string,
    remotePath: string,
    localPath: string,
  ): TransferSnapshot {
    this.assertOpen();
    const remote = validateRemotePath(remotePath);
    if (typeof localPath !== "string" || localPath.length === 0) {
      throw new MeridianError("VALIDATION", "Local path must not be empty");
    }
    const rec: TransferRecord = {
      snapshot: {
        id: randomUUID(),
        serverId,
        direction: "download",
        remotePath: remote,
        localName: basename(localPath),
        bytesTotal: 0,
        bytesDone: 0,
        state: "queued",
      },
      localPath,
      cancelled: false,
      lastProgressEmit: 0,
      promise: null,
    };
    this.transferMap.set(rec.snapshot.id, rec);
    this.queue.push(rec.snapshot.id);
    this.emitTransfer(rec);
    const queued = { ...rec.snapshot };
    this.pump();
    return queued;
  }

  transfers(): TransferSnapshot[] {
    return [...this.transferMap.values()].map((r) => ({ ...r.snapshot }));
  }

  cancelTransfer(id: string): void {
    const rec = this.transferMap.get(id);
    if (!rec) {
      throw new MeridianError("NOT_FOUND", `Transfer '${id}' was not found`);
    }
    if (
      rec.snapshot.state === "done" ||
      rec.snapshot.state === "error" ||
      rec.snapshot.state === "cancelled"
    ) {
      return;
    }
    rec.cancelled = true;
    if (rec.snapshot.state === "queued") {
      const idx = this.queue.indexOf(id);
      if (idx >= 0) this.queue.splice(idx, 1);
      rec.snapshot.state = "cancelled";
      rec.snapshot.finishedAt = new Date().toISOString();
      this.emitTransfer(rec);
      this.trimFinished();
      return;
    }
    // Running: the transfer engine polls `cancelled` before issuing new
    // requests and finalises as cancelled once the current window drains.
    // (No-op here beyond the flag set above.)
  }

  clearFinishedTransfers(): void {
    for (const [id, rec] of this.transferMap) {
      const s = rec.snapshot.state;
      if (s === "done" || s === "error" || s === "cancelled") {
        this.transferMap.delete(id);
      }
    }
  }

  private emitTransfer(rec: TransferRecord): void {
    try {
      this.emit({ type: "sftp:transfer", transfer: { ...rec.snapshot } });
    } catch {
      // A broken listener must not break transfers.
    }
  }

  private emitProgress(rec: TransferRecord): void {
    const now = Date.now();
    if (now - rec.lastProgressEmit < PROGRESS_EMIT_INTERVAL_MS) return;
    rec.lastProgressEmit = now;
    this.emitTransfer(rec);
  }

  private trimFinished(): void {
    const finished = [...this.transferMap.values()].filter((r) => {
      const s = r.snapshot.state;
      return s === "done" || s === "error" || s === "cancelled";
    });
    const excess = finished.length - MAX_FINISHED_TRANSFERS;
    if (excess > 0) {
      for (const rec of finished.slice(0, excess)) {
        this.transferMap.delete(rec.snapshot.id);
      }
    }
  }

  private pump(): void {
    if (this.closed) return;
    while (this.runningCount < TRANSFER_CONCURRENCY && this.queue.length > 0) {
      const id = this.queue.shift()!;
      const rec = this.transferMap.get(id);
      if (!rec) continue;
      if (rec.snapshot.state !== "queued") continue;
      this.runningCount += 1;
      rec.promise = this.runTransfer(rec).finally(() => {
        this.runningCount -= 1;
        this.pump();
      });
      // runTransfer handles its own errors; still guard the stored promise.
      rec.promise.catch(() => undefined);
    }
  }

  private normalizeTransferError(error: unknown, rec: TransferRecord): MeridianError {
    if (error instanceof MeridianError) return error;
    const shape =
      typeof error === "object" && error !== null ? (error as ErrorShape) : null;
    const code = typeof shape?.code === "string" ? shape.code : "";
    if (code === "ENOENT" || code === "ENOTDIR") {
      return new MeridianError(
        "NOT_FOUND",
        rec.snapshot.direction === "upload"
          ? `Local file not found: ${rec.localPath}`
          : `No such file or directory (${rec.snapshot.remotePath})`,
      );
    }
    if (code === "EACCES" || code === "EPERM") {
      return new MeridianError(
        "PERMISSION_DENIED",
        `Permission denied (${rec.snapshot.remotePath})`,
      );
    }
    if (code === "EISDIR") {
      return new MeridianError(
        "VALIDATION",
        `Path is a directory (${rec.snapshot.remotePath})`,
      );
    }
    return normalizeSftpError(error, rec.snapshot.remotePath);
  }

  private throwIfCancelled(rec: TransferRecord): void {
    if (rec.cancelled) {
      throw new MeridianError("CANCELLED", "Transfer cancelled");
    }
  }

  private async runTransfer(rec: TransferRecord): Promise<void> {
    const snap = rec.snapshot;
    snap.state = "running";
    snap.startedAt = new Date().toISOString();
    rec.lastProgressEmit = 0;
    this.emitTransfer(rec);
    // Part files: transfers land in a temp name and are renamed into place
    // only on success, so a cancelled/failed transfer can never clobber the
    // file already at the destination.
    let partRemote: string | undefined;
    let partLocal: string | undefined;
    let sftpRef: SFTPWrapper | null = null;
    let destSftpRef: SFTPWrapper | null = null;
    const discardParts = async (): Promise<void> => {
      if (partLocal !== undefined) {
        await rm(partLocal, { force: true }).catch(() => undefined);
      }
      const remotePart = partRemote;
      const sftp = destSftpRef ?? sftpRef;
      if (remotePart !== undefined && sftp) {
        try {
          await this.voidOp((cb) => sftp.unlink(remotePart, cb), remotePart);
        } catch {
          // best effort
        }
      }
    };
    try {
      const sftp = await this.getSftp(snap.serverId);
      sftpRef = sftp;
      this.throwIfCancelled(rec);
      const engineOptions: PipelinedTransferOptions = {
        total: 0,
        isCancelled: () => rec.cancelled,
        onProgress: (bytesDelta) => {
          snap.bytesDone += bytesDelta;
          this.emitProgress(rec);
        },
      };

      if (snap.direction === "copy") {
        const sourceServerId = rec.copySourceServerId ?? snap.serverId;
        const destServerId = rec.copyDestServerId ?? snap.serverId;
        const sourcePath = rec.copySourcePath ?? snap.remotePath;
        const destDir = rec.copyDestDir ?? "/";
        const destSftp =
          destServerId === sourceServerId
            ? sftp
            : await this.getSftp(destServerId).catch((e: unknown) => {
                const name =
                  this.store.data.servers.find((s) => s.id === destServerId)?.name ??
                  "unknown server";
                throw sideErrorMessage(e, "destination", name, destDir);
              });
        destSftpRef = destSftp;
        this.throwIfCancelled(rec);
        const serverNameOf = (id: string): string =>
          this.store.data.servers.find((s) => s.id === id)?.name ?? "unknown server";
        const sourceName = serverNameOf(sourceServerId);
        const destName = serverNameOf(destServerId);
        const finalDest = posix.join(destDir, snap.localName);
        const sourceLabel = `on source ${sourceName}: ${sourcePath}`;
        const destLabel = `on destination ${destName}: ${finalDest}`;
        let sourceStats;
        try {
          sourceStats = await this.statFollow(sftp, sourcePath);
        } catch (e) {
          throw sideErrorMessage(e, "source", sourceName, sourcePath);
        }
        if (!sourceStats.isFile()) {
          throw new MeridianError(
            "UNSUPPORTED",
            `Not a regular file on source ${sourceName}: ${sourcePath} (folders cannot be copied)`,
          );
        }
        snap.destinationPath = finalDest;
        snap.destinationServerId = destServerId;
        snap.sourceServerId = sourceServerId;
        if (!rec.copyOverwrite) {
          const existingDest = await this.tryLstat(destSftp, finalDest).catch(
            (e: unknown) => {
              throw sideErrorMessage(e, "destination", destName, finalDest);
            },
          );
          if (existingDest)
            throw new MeridianError(
              "CONFLICT",
              `Destination already exists on destination ${destName}: ${finalDest}`,
            );
        }
        snap.bytesTotal = sourceStats.size;
        partRemote = posix.join(destDir, `.${snap.localName}.meridian-part-${snap.id}`);
        engineOptions.total = sourceStats.size;
        await pipelinedCopy(
          asPipelinedSftp(sftp),
          sourcePath,
          asPipelinedSftp(destSftp),
          partRemote,
          {
            ...engineOptions,
            sourceLabel,
            destinationLabel: destLabel,
          },
        );
        this.throwIfCancelled(rec);
        // Preserve mode best-effort.
        try {
          await this.voidOp(
            (cb) => destSftp.chmod(partRemote!, sourceStats.mode & 0o7777, cb),
            destLabel,
          );
        } catch {
          /* best effort */
        }
        try {
          await this.renameReplace(destSftp, partRemote, finalDest);
        } catch (e) {
          throw sideErrorMessage(e, "destination", destName, finalDest);
        }
        partRemote = undefined;
      } else if (snap.direction === "upload") {
        const localStats = await stat(rec.localPath).catch((error: unknown) => {
          throw this.normalizeTransferError(error, rec);
        });
        if (!localStats.isFile()) {
          throw new MeridianError(
            "VALIDATION",
            `Local path is not a regular file: ${rec.localPath}`,
          );
        }
        this.throwIfCancelled(rec);
        const finalRemote = posix.join(rec.remoteDir ?? "/", snap.localName);
        snap.remotePath = finalRemote;
        snap.bytesTotal = localStats.size;
        partRemote = posix.join(
          rec.remoteDir ?? "/",
          `.${snap.localName}.meridian-part-${snap.id}`,
        );
        engineOptions.total = localStats.size;
        await pipelinedUpload(
          asPipelinedSftp(sftp),
          rec.localPath,
          partRemote,
          engineOptions,
        );
        this.throwIfCancelled(rec);
        await this.renameReplace(sftp, partRemote, finalRemote);
        partRemote = undefined;
      } else {
        const remoteStats = await this.statFollow(sftp, snap.remotePath);
        if (!remoteStats.isFile()) {
          throw new MeridianError(
            "UNSUPPORTED",
            `Not a regular file: ${snap.remotePath}`,
          );
        }
        this.throwIfCancelled(rec);
        snap.bytesTotal = remoteStats.size;
        partLocal = `${rec.localPath}.meridian-part-${snap.id}`;
        engineOptions.total = remoteStats.size;
        await pipelinedDownload(
          asPipelinedSftp(sftp),
          snap.remotePath,
          partLocal,
          engineOptions,
        );
        this.throwIfCancelled(rec);
        await renameLocalFile(partLocal, rec.localPath);
        partLocal = undefined;
      }

      this.throwIfCancelled(rec);
      snap.bytesDone = snap.bytesTotal;
      snap.state = "done";
      snap.finishedAt = new Date().toISOString();
      this.emitTransfer(rec);
    } catch (error) {
      await discardParts();
      const isCancel =
        rec.cancelled || (error instanceof MeridianError && error.code === "CANCELLED");
      if (isCancel) {
        snap.state = "cancelled";
        snap.finishedAt = new Date().toISOString();
        this.emitTransfer(rec);
      } else {
        const normalized = this.normalizeTransferError(error, rec);
        snap.state = "error";
        snap.error = { code: normalized.code, message: normalized.message };
        snap.finishedAt = new Date().toISOString();
        this.emitTransfer(rec);
        this.logger.error("SFTP transfer failed", {
          id: snap.id,
          serverId: snap.serverId,
          direction: snap.direction,
          remotePath: snap.remotePath,
          code: normalized.code,
          message: normalized.message,
        });
      }
    } finally {
      this.trimFinished();
      this.touch(snap.serverId);
      if (rec.copyDestServerId && rec.copyDestServerId !== snap.serverId)
        this.touch(rec.copyDestServerId);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Shutdown                                                                */
  /* ---------------------------------------------------------------------- */

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    // Queued transfers become cancelled immediately.
    for (const id of [...this.queue]) {
      const rec = this.transferMap.get(id);
      if (!rec) continue;
      rec.cancelled = true;
      rec.snapshot.state = "cancelled";
      rec.snapshot.finishedAt = new Date().toISOString();
      this.emitTransfer(rec);
    }
    this.queue.length = 0;

    // Running transfers: set the cancel flag (the engine stops issuing new
    // requests and drains its current window), then wait for them to settle.
    const running: Promise<void>[] = [];
    for (const rec of this.transferMap.values()) {
      if (rec.snapshot.state === "running") {
        rec.cancelled = true;
        if (rec.promise) running.push(rec.promise);
      }
    }
    if (running.length > 0) {
      await Promise.allSettled(running);
    }

    await this.closeAllChannels();
    this.trimFinished();
  }
}
