/**
 * Held terminal-data gate (T8c).
 *
 * While the app is locked the dedicated terminal data channel sends
 * nothing. Sessions keep running in the main process; their output is held
 * here (in arrival order, per session) and released on unlock. Nothing is
 * lost or duplicated: every chunk is delivered exactly once, either
 * immediately (unlocked) or on {@link HeldTerminalDataGate.flush}.
 *
 * Memory stays bounded by the existing flow control: the terminal service
 * records held bytes as "sent" for its 2 MB ack window, so once the window
 * fills the SSH channel is paused and no further output accumulates until
 * the renderer acks after unlock.
 */
export interface HeldTerminalChunk {
  sessionId: string;
  bytes: Uint8Array;
}

export class HeldTerminalDataGate {
  private readonly isLocked: () => boolean;
  private readonly send: (sessionId: string, bytes: Uint8Array) => void;
  private held: HeldTerminalChunk[] = [];
  private heldBytes = 0;

  constructor(deps: {
    isLocked: () => boolean;
    send: (sessionId: string, bytes: Uint8Array) => void;
  }) {
    this.isLocked = deps.isLocked;
    this.send = deps.send;
  }

  get heldChunkCount(): number {
    return this.held.length;
  }

  get heldByteCount(): number {
    return this.heldBytes;
  }

  /** Route one coalesced chunk: held while locked, delivered otherwise. */
  push(sessionId: string, bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    if (this.isLocked()) {
      // Copy: the caller may reuse/mutate its buffer afterwards.
      this.held.push({ sessionId, bytes: Uint8Array.from(bytes) });
      this.heldBytes += bytes.byteLength;
      return;
    }
    // Unlocked but earlier chunks are still held (e.g. flush raced a new
    // chunk): deliver held output first to preserve order.
    if (this.held.length > 0) this.flush();
    this.send(sessionId, bytes);
  }

  /** Deliver every held chunk in order. Call on unlock. Idempotent. */
  flush(): void {
    if (this.held.length === 0) return;
    const pending = this.held;
    this.held = [];
    this.heldBytes = 0;
    for (const chunk of pending) {
      try {
        this.send(chunk.sessionId, chunk.bytes);
      } catch {
        // A dead window must not abort the release of later chunks.
      }
    }
  }

  /** Forget everything held (session/window teardown). */
  clear(): void {
    this.held = [];
    this.heldBytes = 0;
  }
}
