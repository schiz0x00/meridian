import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { AUDIT_KEEP_FILES, AUDIT_MAX_BYTES } from "../../shared/constants";
import type { AuditEntry, AuditOutcome } from "../../shared/types";

/**
 * Append-only audit log (T8c): JSON lines in `audit.log` in the user-data
 * directory, each `{ t, action, target?, outcome, detail? }`.
 *
 * - Writes are serialised (synchronous append + fsync per entry) and survive
 *   a crash mid-write: a truncated final line is skipped on read.
 * - Rotation at 2 MB keeps 3 files total (`audit.log`, `audit.log.1`,
 *   `audit.log.2`); file mode 0600.
 * - `clear()` truncates everything and records itself as the first entry of
 *   the new log.
 *
 * Secret hygiene is the descriptor table's job (see descriptors.ts); as a
 * backstop, target/detail are truncated and control characters stripped.
 */
export interface AuditListOptions {
  limit?: number;
  /** ISO timestamp or epoch ms; entries at or after it are excluded. */
  before?: string | number;
  action?: string;
  outcome?: AuditOutcome;
}

export interface AuditAppendInput {
  action: string;
  target?: string;
  outcome: AuditOutcome;
  detail?: string;
}

const MAX_TARGET_CHARS = 256;
const MAX_DETAIL_CHARS = 512;

function sanitize(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined;
  let cleaned = "";
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    cleaned += code < 0x20 || code === 0x7f ? " " : ch;
  }
  cleaned = cleaned.trim().slice(0, max);
  return cleaned.length > 0 ? cleaned : undefined;
}

function parseLine(line: string): AuditEntry | null {
  try {
    const parsed = JSON.parse(line) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const c = parsed as Record<string, unknown>;
    if (typeof c.t !== "string" || typeof c.action !== "string") return null;
    if (c.outcome !== "ok" && c.outcome !== "error") return null;
    const entry: AuditEntry = { t: c.t, action: c.action, outcome: c.outcome };
    if (typeof c.target === "string") entry.target = c.target;
    if (typeof c.detail === "string") entry.detail = c.detail;
    return entry;
  } catch {
    return null; // truncated/corrupt line (crash mid-write): skip.
  }
}

export class AuditLog {
  private readonly filePath: string;
  private readonly maxBytes: number;
  private readonly keepFiles: number;
  private readonly nowFn: () => number;
  private readonly onAppend?: (entry: AuditEntry) => void;

  constructor(deps: {
    filePath: string;
    maxBytes?: number;
    keepFiles?: number;
    now?: () => number;
    onAppend?: (entry: AuditEntry) => void;
  }) {
    this.filePath = deps.filePath;
    this.maxBytes = deps.maxBytes ?? AUDIT_MAX_BYTES;
    this.keepFiles = Math.max(1, deps.keepFiles ?? AUDIT_KEEP_FILES);
    this.nowFn = deps.now ?? Date.now;
    this.onAppend = deps.onAppend;
  }

  get path(): string {
    return this.filePath;
  }

  append(input: AuditAppendInput): AuditEntry {
    const entry: AuditEntry = {
      t: new Date(this.nowFn()).toISOString(),
      action: input.action,
      outcome: input.outcome,
    };
    const target = sanitize(input.target, MAX_TARGET_CHARS);
    if (target !== undefined) entry.target = target;
    const detail = sanitize(input.detail, MAX_DETAIL_CHARS);
    if (detail !== undefined) entry.detail = detail;

    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    this.rotateIfNeeded(Buffer.byteLength(`${JSON.stringify(entry)}\n`, "utf8"));
    const line = `${JSON.stringify(entry)}\n`;
    const fd = openSync(this.filePath, "a", 0o600);
    try {
      appendFileSync(fd, line, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      this.onAppend?.(entry);
    } catch {
      // A broken UI listener must not break auditing.
    }
    return entry;
  }

  /** Newest first; `limit` is clamped to 1..500. */
  list(options: AuditListOptions = {}): AuditEntry[] {
    const limit = Math.min(500, Math.max(1, Math.floor(options.limit ?? 100)));
    const beforeMs = parseBefore(options.before);
    const entries = this.readAll();
    const filtered = entries.filter((entry) => {
      if (options.action !== undefined && entry.action !== options.action) return false;
      if (options.outcome !== undefined && entry.outcome !== options.outcome)
        return false;
      if (beforeMs !== undefined) {
        const t = Date.parse(entry.t);
        if (Number.isFinite(t) && t >= beforeMs) return false;
      }
      return true;
    });
    filtered.reverse();
    return filtered.slice(0, limit);
  }

  /** Truncate the log (all rotated files too) and record the clear itself. */
  clear(): AuditEntry {
    for (let i = this.keepFiles - 1; i >= 1; i -= 1) {
      try {
        rmSync(`${this.filePath}.${i}`, { force: true });
      } catch {
        // best effort
      }
    }
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const fd = openSync(this.filePath, "w", 0o600);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return this.append({ action: "audit.clear", outcome: "ok" });
  }

  /* ---------------------------------------------------------------------- */

  private rotatedPath(index: number): string {
    return `${this.filePath}.${index}`;
  }

  private rotateIfNeeded(incomingBytes: number): void {
    let size = 0;
    try {
      size = existsSync(this.filePath) ? statSync(this.filePath).size : 0;
    } catch {
      size = 0;
    }
    if (size === 0 || size + incomingBytes <= this.maxBytes) return;
    // audit.log.2 <- audit.log.1 <- audit.log (oldest dropped).
    for (let i = this.keepFiles - 1; i >= 1; i -= 1) {
      const source = i === 1 ? this.filePath : this.rotatedPath(i - 1);
      const dest = this.rotatedPath(i);
      try {
        rmSync(dest, { force: true });
        if (existsSync(source)) renameSync(source, dest);
      } catch {
        // Best effort; a failed rotation must not lose the new entry.
      }
    }
  }

  private readAll(): AuditEntry[] {
    // Oldest file first so the merged list is chronological.
    const files: string[] = [];
    for (let i = this.keepFiles - 1; i >= 1; i -= 1) {
      files.push(this.rotatedPath(i));
    }
    files.push(this.filePath);
    const out: AuditEntry[] = [];
    for (const file of files) {
      if (!existsSync(file)) continue;
      let content: string;
      try {
        content = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      for (const line of content.split("\n")) {
        if (line.trim().length === 0) continue;
        const entry = parseLine(line);
        if (entry) out.push(entry);
      }
    }
    return out;
  }
}

function parseBefore(before: string | number | undefined): number | undefined {
  if (before === undefined) return undefined;
  if (typeof before === "number") return Number.isFinite(before) ? before : undefined;
  const parsed = Date.parse(before);
  return Number.isFinite(parsed) ? parsed : undefined;
}
