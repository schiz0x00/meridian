/**
 * Pure ack-based flow-control accounting for one terminal session.
 *
 * The service counts bytes handed to the renderer (`recordSent`) minus
 * bytes the renderer has acknowledged after processing them (`ack`). When
 * the unacknowledged total crosses the high-water mark the caller pauses
 * the SSH channel (invoking `onPause`); when acks bring it back below the
 * low-water mark the caller resumes it (invoking `onResume`). The gap
 * between the marks is hysteresis: a producer hovering at the threshold
 * must not flap pause/resume on every chunk.
 *
 * `end()` is terminal: afterwards accounting is frozen and neither
 * callback fires again, so a dying session can never be resumed.
 */

export const TERMINAL_FLOW_HIGH_WATER_BYTES = 2 * 1024 * 1024;
export const TERMINAL_FLOW_LOW_WATER_BYTES = 512 * 1024;

export interface TerminalFlowControlOptions {
  /** Pause when unacked bytes exceed this. Default 2 MiB. */
  highWaterBytes?: number;
  /** Resume when unacked bytes fall below this. Default 512 KiB. */
  lowWaterBytes?: number;
  /** Called once when the high-water mark is crossed. */
  onPause?: () => void;
  /** Called once when acks bring the total below the low-water mark. */
  onResume?: () => void;
}

export class TerminalFlowController {
  private readonly highWaterBytes: number;
  private readonly lowWaterBytes: number;
  private readonly onPause: (() => void) | undefined;
  private readonly onResume: (() => void) | undefined;
  private unacked = 0;
  private paused = false;
  private ended = false;

  constructor(options: TerminalFlowControlOptions = {}) {
    this.highWaterBytes = options.highWaterBytes ?? TERMINAL_FLOW_HIGH_WATER_BYTES;
    this.lowWaterBytes = options.lowWaterBytes ?? TERMINAL_FLOW_LOW_WATER_BYTES;
    this.onPause = options.onPause;
    this.onResume = options.onResume;
  }

  /** Bytes handed to (but not yet processed by) the renderer. */
  get unackedBytes(): number {
    return this.unacked;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  get isEnded(): boolean {
    return this.ended;
  }

  /** Record bytes just delivered via sendData; pause past the high-water mark. */
  recordSent(bytes: number): void {
    if (this.ended) return;
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    this.unacked += bytes;
    if (!this.paused && this.unacked > this.highWaterBytes) {
      this.paused = true;
      this.onPause?.();
    }
  }

  /**
   * Record bytes the renderer has processed. Oversized acks clamp to zero;
   * dropping below the low-water mark resumes a paused controller.
   */
  ack(bytes: number): void {
    if (this.ended) return;
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    this.unacked = Math.max(0, this.unacked - bytes);
    if (this.paused && this.unacked < this.lowWaterBytes) {
      this.paused = false;
      this.onResume?.();
    }
  }

  /** Freeze accounting forever. Never fires onResume/onPause. Idempotent. */
  end(): void {
    this.ended = true;
    this.paused = false;
  }
}
