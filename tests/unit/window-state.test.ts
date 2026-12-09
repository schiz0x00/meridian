import { describe, expect, it } from "vitest";
import {
  isRectUsable,
  mergeWindowState,
  resolveWindowBounds,
  type Rect,
} from "../../src/main/window-state";
import {
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
} from "../../src/shared/constants";

const primary: Rect = { x: 0, y: 0, width: 1920, height: 1040 };
const secondary: Rect = { x: 1920, y: 0, width: 1280, height: 960 };

describe("mergeWindowState", () => {
  it("falls back to defaults and enforces minimum size", () => {
    const merged = mergeWindowState({ width: 10, height: 10 });
    expect(merged.width).toBe(MIN_WINDOW_WIDTH);
    expect(merged.height).toBe(MIN_WINDOW_HEIGHT);
    expect(merged.maximized).toBe(false);
    const empty = mergeWindowState(undefined);
    expect(empty.width).toBe(DEFAULT_WINDOW_WIDTH);
    expect(empty.height).toBe(DEFAULT_WINDOW_HEIGHT);
  });

  it("drops non-finite positions", () => {
    const merged = mergeWindowState({
      x: Number.NaN,
      y: Infinity,
      width: 1200,
      height: 800,
    });
    expect(merged.x).toBeUndefined();
    expect(merged.y).toBeUndefined();
  });
});

describe("isRectUsable", () => {
  it("accepts a rect fully on the primary display", () => {
    expect(isRectUsable({ x: 100, y: 50, width: 1100, height: 760 }, [primary])).toBe(
      true,
    );
  });

  it("accepts a rect on a second display with >=100x60 title visible", () => {
    expect(
      isRectUsable({ x: 2000, y: 10, width: 1100, height: 760 }, [primary, secondary]),
    ).toBe(true);
    // Only 80px of title width on the secondary display: not usable there.
    expect(
      isRectUsable({ x: 3120, y: 10, width: 1100, height: 760 }, [primary, secondary]),
    ).toBe(false);
  });

  it("rejects an unplugged-monitor position (off all displays)", () => {
    expect(
      isRectUsable({ x: 5000, y: 3000, width: 1100, height: 760 }, [primary]),
    ).toBe(false);
  });

  it("rejects a title strip pushed above the work area", () => {
    expect(isRectUsable({ x: 100, y: -500, width: 1100, height: 760 }, [primary])).toBe(
      false,
    );
  });
});

describe("resolveWindowBounds", () => {
  it("restores saved bounds on the secondary monitor", () => {
    const bounds = resolveWindowBounds(
      { x: 2100, y: 80, width: 1100, height: 760, maximized: false },
      [primary, secondary],
      0,
    );
    expect(bounds).toEqual({ x: 2100, y: 80, width: 1100, height: 760 });
  });

  it("falls back to centred default size when the monitor was unplugged", () => {
    const bounds = resolveWindowBounds(
      { x: 2100, y: 80, width: 1100, height: 760, maximized: false },
      [primary],
      0,
    );
    expect(bounds.width).toBe(DEFAULT_WINDOW_WIDTH);
    expect(bounds.height).toBe(DEFAULT_WINDOW_HEIGHT);
    expect(bounds.x).toBe(Math.round((1920 - DEFAULT_WINDOW_WIDTH) / 2));
    expect(bounds.y).toBe(Math.round((1040 - DEFAULT_WINDOW_HEIGHT) / 2));
  });

  it("centres the saved size when there is no saved position", () => {
    const bounds = resolveWindowBounds({ width: 1100, height: 760 }, [primary], 0);
    expect(bounds).toEqual({ x: 410, y: 140, width: 1100, height: 760 });
  });

  it("shrinks an oversized window to fit its display", () => {
    const bounds = resolveWindowBounds(
      { x: 2000, y: 10, width: 4000, height: 3000 },
      [primary, secondary],
      0,
    );
    expect(bounds.width).toBe(secondary.width);
    expect(bounds.height).toBe(secondary.height);
  });
});
