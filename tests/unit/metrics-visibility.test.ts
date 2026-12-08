import { describe, expect, it } from "vitest";
import {
  VisibilityPauseTracker,
  computeEffectivelyPaused,
} from "../../src/main/metrics/visibility";
import type { VisibilityPauseState } from "../../src/main/metrics/visibility";

describe("computeEffectivelyPaused", () => {
  it("neither reason -> running", () => {
    expect(computeEffectivelyPaused({ userPaused: false, hiddenPaused: false })).toBe(
      false,
    );
  });
  it("either reason -> paused", () => {
    expect(computeEffectivelyPaused({ userPaused: true, hiddenPaused: false })).toBe(
      true,
    );
    expect(computeEffectivelyPaused({ userPaused: false, hiddenPaused: true })).toBe(
      true,
    );
    expect(computeEffectivelyPaused({ userPaused: true, hiddenPaused: true })).toBe(
      true,
    );
  });
});

describe("VisibilityPauseTracker", () => {
  it("hide/show with setting on pauses and resumes", () => {
    const changes: VisibilityPauseState[] = [];
    const t = new VisibilityPauseTracker(true, (s) => changes.push(s));
    expect(t.effectivelyPaused).toBe(false);

    t.handleWindowEvent("hide");
    expect(t.isWindowHidden).toBe(true);
    expect(t.hiddenPaused).toBe(true);
    expect(t.effectivelyPaused).toBe(true);

    t.handleWindowEvent("show");
    expect(t.effectivelyPaused).toBe(false);
    expect(changes.map((c) => c.effectivelyPaused)).toEqual([true, false]);
  });

  it("minimize/restore with setting on pauses and resumes", () => {
    const t = new VisibilityPauseTracker(true);
    t.handleWindowEvent("minimize");
    expect(t.effectivelyPaused).toBe(true);
    t.handleWindowEvent("restore");
    expect(t.effectivelyPaused).toBe(false);
  });

  it("hide/show without the setting never pauses", () => {
    const changes: VisibilityPauseState[] = [];
    const t = new VisibilityPauseTracker(false, (s) => changes.push(s));
    t.handleWindowEvent("hide");
    expect(t.isWindowHidden).toBe(true);
    expect(t.hiddenPaused).toBe(false);
    expect(t.effectivelyPaused).toBe(false);
    t.handleWindowEvent("minimize");
    t.handleWindowEvent("restore");
    t.handleWindowEvent("show");
    expect(t.effectivelyPaused).toBe(false);
    expect(changes).toHaveLength(0);
  });

  it("user pause survives hide/show", () => {
    const changes: boolean[] = [];
    const t = new VisibilityPauseTracker(true, (s) =>
      changes.push(s.effectivelyPaused),
    );
    t.setUserPaused(true);
    expect(t.effectivelyPaused).toBe(true);
    t.handleWindowEvent("hide");
    t.handleWindowEvent("show");
    expect(t.effectivelyPaused).toBe(true); // user pause preserved
    t.handleWindowEvent("minimize");
    t.handleWindowEvent("restore");
    expect(t.effectivelyPaused).toBe(true);
    t.setUserPaused(false);
    expect(t.effectivelyPaused).toBe(false);
    expect(changes).toEqual([true, false]);
  });

  it("user pause while hidden keeps collection paused after show until unpaused", () => {
    const t = new VisibilityPauseTracker(true);
    t.handleWindowEvent("hide");
    expect(t.effectivelyPaused).toBe(true);
    t.setUserPaused(true);
    t.handleWindowEvent("show");
    expect(t.hiddenPaused).toBe(false);
    expect(t.effectivelyPaused).toBe(true); // still user-paused
    t.setUserPaused(false);
    expect(t.effectivelyPaused).toBe(false);
  });

  it("setting toggled at runtime takes effect immediately", () => {
    const t = new VisibilityPauseTracker(false);
    t.handleWindowEvent("hide");
    expect(t.effectivelyPaused).toBe(false);

    // Enable while hidden: pauses now.
    t.setPauseWhenHidden(true);
    expect(t.effectivelyPaused).toBe(true);

    // Disable while hidden: resumes now.
    t.setPauseWhenHidden(false);
    expect(t.effectivelyPaused).toBe(false);

    // Re-enable, then show: resumes.
    t.setPauseWhenHidden(true);
    expect(t.effectivelyPaused).toBe(true);
    t.handleWindowEvent("show");
    expect(t.effectivelyPaused).toBe(false);
  });

  it("setting toggled while visible does not pause until hidden", () => {
    const t = new VisibilityPauseTracker(false);
    t.setPauseWhenHidden(true);
    expect(t.effectivelyPaused).toBe(false);
    t.setWindowHidden(true);
    expect(t.effectivelyPaused).toBe(true);
    t.setWindowHidden(false);
    expect(t.effectivelyPaused).toBe(false);
  });

  it("redundant events do not re-fire the change callback", () => {
    const changes: boolean[] = [];
    const t = new VisibilityPauseTracker(true, (s) =>
      changes.push(s.effectivelyPaused),
    );
    t.handleWindowEvent("hide");
    t.handleWindowEvent("hide");
    t.handleWindowEvent("minimize");
    t.setUserPaused(false); // no change in user state
    expect(changes).toEqual([true]);
    t.handleWindowEvent("show");
    t.handleWindowEvent("restore");
    expect(changes).toEqual([true, false]);
  });

  it("state snapshot exposes all reasons", () => {
    const t = new VisibilityPauseTracker(true);
    t.setUserPaused(true);
    t.handleWindowEvent("minimize");
    expect(t.state).toEqual({
      userPaused: true,
      hiddenPaused: true,
      windowHidden: true,
      pauseWhenHidden: true,
      effectivelyPaused: true,
    });
    expect(t.userPause).toBe(true);
    expect(t.pauseWhenHidden).toBe(true);
  });
});
