/**
 * Pure coalescing buffer for terminal output bytes.
 *
 * SSH channel chunks arrive in bursts; forwarding each chunk as its own IPC
 * message floods the renderer. This buffer accumulates chunks per session
 * (stdout and stderr feed the same buffer, preserving arrival order) and
 * flushes at most once per `flushIntervalMs`, or immediately once
 * `maxBytes` is buffered. Timer functions are injected so the coalescing
 * behaviour is unit-testable without real timers.
 */

export interface OutputBufferTimers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface TerminalOutputBufferOptions {
  /** Time-based flush interval. Default 8 ms. */
  flushIntervalMs?: number;
  /** Size-based flush threshold. Default 64 KiB. */
  maxBytes?: number;
  timers?: OutputBufferTimers;
}

export const DEFAULT_FLUSH_INTERVAL_MS = 8;
export const DEFAULT_MAX_FLUSH_BYTES = 64 * 1024;

const defaultTimers: OutputBufferTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

function unrefTimer(handle: unknown): void {
  if (typeof handle === "object" && handle !== null) {
    const maybe = handle as { unref?: unknown };
    if (typeof maybe.unref === "function") {
      (maybe.unref as () => void).call(handle);
    }
  }
}

export class TerminalOutputBuffer {
  private readonly onFlush: (bytes: Uint8Array) => void;
  private readonly flushIntervalMs: number;
  private readonly maxBytes: number;
  private readonly timers: OutputBufferTimers;
  private chunks: Uint8Array[] = [];
  private bufferedBytes = 0;
  private timer: unknown = null;
  private timerPending = false;
  private disposed = false;

  constructor(
    onFlush: (bytes: Uint8Array) => void,
    options: TerminalOutputBufferOptions = {},
  ) {
    this.onFlush = onFlush;
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_FLUSH_BYTES;
    this.timers = options.timers ?? defaultTimers;
  }

  get bufferedByteCount(): number {
    return this.bufferedBytes;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  push(chunk: Uint8Array): void {
    if (this.disposed) return;
    if (chunk.length === 0) return;
    // Copy: ssh2 may reuse/mutate its internal buffers after emitting.
    this.chunks.push(Uint8Array.from(chunk));
    this.bufferedBytes += chunk.length;
    if (this.bufferedBytes >= this.maxBytes) {
      this.flushInternal();
      return;
    }
    if (!this.timerPending) {
      this.timerPending = true;
      this.timer = this.timers.setTimeout(() => {
        this.timerPending = false;
        this.timer = null;
        this.flushInternal();
      }, this.flushIntervalMs);
      unrefTimer(this.timer);
    }
  }

  /** Flush any buffered bytes now. No-op when empty or disposed. */
  flush(): void {
    if (this.disposed) return;
    this.flushInternal();
  }

  /**
   * Flush remaining bytes once, cancel any pending timer, and ignore all
   * later pushes/flushes. Idempotent.
   */
  dispose(): void {
    if (this.disposed) return;
    // Flush first so trailing output (e.g. emitted just before a shell
    // exit) is delivered, then mark disposed so nothing can follow.
    this.flushInternal();
    this.disposed = true;
    this.cancelTimer();
    this.chunks = [];
    this.bufferedBytes = 0;
  }

  private cancelTimer(): void {
    if (this.timerPending) {
      this.timers.clearTimeout(this.timer);
      this.timerPending = false;
      this.timer = null;
    }
  }

  private flushInternal(): void {
    this.cancelTimer();
    if (this.bufferedBytes === 0 || this.chunks.length === 0) {
      this.chunks = [];
      this.bufferedBytes = 0;
      return;
    }
    const out = new Uint8Array(this.bufferedBytes);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    this.chunks = [];
    this.bufferedBytes = 0;
    this.onFlush(out);
  }
}
