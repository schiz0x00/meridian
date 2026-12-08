/**
 * Pause-when-hidden state machine for metrics collection.
 *
 * Two independent pause reasons are tracked separately:
 * - a user pause (`metrics.setPaused(true)`), and
 * - a hidden-window pause, active only while the
 *   `settings.monitoring.pauseWhenHidden` setting is enabled *and* the main
 *   window is hidden/minimized.
 *
 * Collection runs only when neither reason applies, so a user pause survives
 * a hide/show cycle (and vice versa).
 */

export type WindowVisibilityEvent = "hide" | "minimize" | "show" | "restore";

export interface VisibilityPauseState {
  userPaused: boolean;
  /** Effective second reason: setting enabled AND window currently hidden. */
  hiddenPaused: boolean;
  windowHidden: boolean;
  pauseWhenHidden: boolean;
  /** Collection should run only when this is false. */
  effectivelyPaused: boolean;
}

export function computeEffectivelyPaused(state: {
  userPaused: boolean;
  hiddenPaused: boolean;
}): boolean {
  return state.userPaused || state.hiddenPaused;
}

export type VisibilityChangeListener = (state: VisibilityPauseState) => void;

/**
 * Small injectable tracker. The `onChange` callback fires only when the
 * *effective* paused state flips, so the metrics service can start/stop
 * scheduling timers exactly once per transition.
 */
export class VisibilityPauseTracker {
  private userPaused = false;
  private pauseWhenHiddenEnabled: boolean;
  private windowHidden = false;
  private readonly onChange?: VisibilityChangeListener;

  constructor(initialPauseWhenHidden: boolean, onChange?: VisibilityChangeListener) {
    this.pauseWhenHiddenEnabled = initialPauseWhenHidden;
    this.onChange = onChange;
  }

  get state(): VisibilityPauseState {
    const hiddenPaused = this.pauseWhenHiddenEnabled && this.windowHidden;
    return {
      userPaused: this.userPaused,
      hiddenPaused,
      windowHidden: this.windowHidden,
      pauseWhenHidden: this.pauseWhenHiddenEnabled,
      effectivelyPaused: computeEffectivelyPaused({
        userPaused: this.userPaused,
        hiddenPaused,
      }),
    };
  }

  get effectivelyPaused(): boolean {
    return this.state.effectivelyPaused;
  }

  get userPause(): boolean {
    return this.userPaused;
  }

  get hiddenPaused(): boolean {
    return this.state.hiddenPaused;
  }

  get pauseWhenHidden(): boolean {
    return this.pauseWhenHiddenEnabled;
  }

  get isWindowHidden(): boolean {
    return this.windowHidden;
  }

  /** User-initiated pause (`metrics.setPaused`). */
  setUserPaused(paused: boolean): void {
    this.mutate(() => {
      this.userPaused = paused;
    });
  }

  /** Direct visibility input from window events. */
  setWindowHidden(hidden: boolean): void {
    this.mutate(() => {
      this.windowHidden = hidden;
    });
  }

  /** Feed an Electron window event name straight in. */
  handleWindowEvent(event: WindowVisibilityEvent): void {
    if (event === "hide" || event === "minimize") {
      this.setWindowHidden(true);
    } else {
      this.setWindowHidden(false);
    }
  }

  /** Runtime toggle of `settings.monitoring.pauseWhenHidden`. */
  setPauseWhenHidden(enabled: boolean): void {
    this.mutate(() => {
      this.pauseWhenHiddenEnabled = enabled;
    });
  }

  private mutate(change: () => void): void {
    const wasEffectivelyPaused = this.effectivelyPaused;
    change();
    const state = this.state;
    if (state.effectivelyPaused !== wasEffectivelyPaused) {
      this.onChange?.(state);
    }
  }
}

/** Alias for {@link VisibilityPauseTracker}. */
export const MetricsVisibilityTracker = VisibilityPauseTracker;
