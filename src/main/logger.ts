import {
  appendFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { LOG_ROTATE_BYTES, MAX_LOG_ENTRIES } from "../shared/constants";
import type { LogEntry, LogLevel } from "../shared/types";

const REDACT_KEY_PATTERN =
  /pass(word)?|secret|token|api.?key|private|passphrase/i;
const REDACTED = "[REDACTED]";
const MAX_CONTEXT_DEPTH = 6;

export interface LoggerOptions {
  filePath: string;
  maxBytes?: number;
  ringSize?: number;
  console?: boolean;
  maxContextDepth?: number;
}

function redactValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (depth > MAX_CONTEXT_DEPTH) return "[TRUNCATED]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    if (value.includes("PRIVATE KEY-----")) return REDACTED;
    return value;
  }
  if (typeof value !== "object") return value;
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, depth + 1, seen));
  }

  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    result[key] = REDACT_KEY_PATTERN.test(key)
      ? REDACTED
      : redactValue(entry, depth + 1, seen);
  }
  return result;
}

/** Recursively redact values whose keys look like credentials. */
export function redact(value: unknown): unknown {
  return redactValue(value, 0, new WeakSet<object>());
}

/** Rotating, redacting file logger with a bounded in-memory ring for the UI. */
export class Logger {
  private readonly filePath: string;
  private readonly maxBytes: number;
  private readonly ringSize: number;
  private readonly consoleEnabled: boolean;
  private readonly ring: LogEntry[] = [];
  private sequence = 0;

  constructor(options: LoggerOptions) {
    this.filePath = options.filePath;
    this.maxBytes = options.maxBytes ?? LOG_ROTATE_BYTES;
    this.ringSize = options.ringSize ?? MAX_LOG_ENTRIES;
    this.consoleEnabled = options.console ?? false;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    } catch {
      // The app can still run with an in-memory logger.
    }
  }

  debug(message: string, context?: Record<string, unknown>): void {
    this.write("debug", message, context);
  }

  info(message: string, context?: Record<string, unknown>): void {
    this.write("info", message, context);
  }

  warn(message: string, context?: Record<string, unknown>): void {
    this.write("warn", message, context);
  }

  error(message: string, context?: Record<string, unknown>): void {
    this.write("error", message, context);
  }

  /** Newest first, capped at the ring size. */
  entries(limit = MAX_LOG_ENTRIES): LogEntry[] {
    const capped = Math.max(1, Math.min(limit, this.ringSize));
    return this.ring.slice(-capped).reverse();
  }

  /** Remove both the on-disk log and the in-memory ring. */
  clear(): void {
    this.ring.length = 0;
    try {
      writeFileSync(this.filePath, "", { mode: 0o600 });
      rmSync(`${this.filePath}.1`, { force: true });
    } catch {
      // Best effort.
    }
  }

  flush(): void {
    // Writes are synchronous; retained for lifecycle symmetry.
  }

  private rotateIfNeeded(incomingBytes: number): void {
    try {
      if (!existsSync(this.filePath)) return;
      const size = statSync(this.filePath).size;
      if (size + incomingBytes <= this.maxBytes) return;
      const previous = `${this.filePath}.1`;
      rmSync(previous, { force: true });
      renameSync(this.filePath, previous);
    } catch {
      // If rotation fails, keep appending rather than losing the entry.
    }
  }

  private write(
    level: LogLevel,
    message: string,
    context?: Record<string, unknown>,
  ): void {
    const timestamp = new Date().toISOString();
    this.sequence += 1;
    const safeContext =
      context === undefined
        ? undefined
        : (redact(context) as Record<string, unknown>);

    const entry: LogEntry = {
      id: `log_${this.sequence}`,
      timestamp,
      level,
      message,
      ...(safeContext === undefined ? {} : { context: safeContext }),
    };

    this.ring.push(entry);
    if (this.ring.length > this.ringSize) {
      this.ring.splice(0, this.ring.length - this.ringSize);
    }

    const suffix =
      safeContext === undefined ? "" : ` ${JSON.stringify(safeContext)}`;
    const line = `${timestamp} ${level.toUpperCase().padEnd(5)} ${message}${suffix}\n`;

    try {
      this.rotateIfNeeded(Buffer.byteLength(line, "utf8"));
      appendFileSync(this.filePath, line, { mode: 0o600 });
    } catch {
      // Never let logging take the app down.
    }

    if (this.consoleEnabled) {
      const sink =
        level === "error"
          ? console.error
          : level === "warn"
            ? console.warn
            : console.log;
      sink(line.trimEnd());
    }
  }
}
