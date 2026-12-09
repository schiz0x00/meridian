import { describe, expect, it } from "vitest";
import {
  compositeOver,
  contrastRatio,
  hasNoFocusIndicator,
  parseColor,
  parseDurationMs,
  relativeLuminance,
  requiredContrast,
} from "../e2e/helpers/audit";

describe("a11y audit contrast maths", () => {
  it("parses rgb/rgba/hex colours", () => {
    expect(parseColor("rgb(255, 107, 61)")).toEqual({ r: 255, g: 107, b: 61, a: 1 });
    expect(parseColor("rgba(255, 107, 61, 0.5)")).toEqual({
      r: 255,
      g: 107,
      b: 61,
      a: 0.5,
    });
    expect(parseColor("#ff6b3d")).toEqual({ r: 255, g: 107, b: 61, a: 1 });
    expect(parseColor("#fff")).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseColor("transparent")).toEqual({ r: 0, g: 0, b: 0, a: 0 });
    expect(parseColor("not-a-colour")).toBeNull();
  });

  it("luminance: black is 0, white is 1", () => {
    expect(relativeLuminance({ r: 0, g: 0, b: 0 })).toBeCloseTo(0, 5);
    expect(relativeLuminance({ r: 255, g: 255, b: 255 })).toBeCloseTo(1, 5);
  });

  it("contrast: black on white is 21, identical colours are 1", () => {
    const black = { r: 0, g: 0, b: 0 };
    const white = { r: 255, g: 255, b: 255 };
    expect(contrastRatio(black, white)).toBeCloseTo(21, 1);
    expect(contrastRatio(white, black)).toBeCloseTo(21, 1);
    expect(contrastRatio(white, white)).toBeCloseTo(1, 5);
  });

  it("contrast: mid grey on white sits between 3 and 4.5 thresholds", () => {
    // #777777 on white is a well-known ~4.48:1 boundary case.
    const grey = parseColor("#777777")!;
    const ratio = contrastRatio(grey, { r: 255, g: 255, b: 255 });
    expect(ratio).toBeGreaterThan(4.4);
    expect(ratio).toBeLessThan(4.6);
  });

  it("composites alpha over an opaque background", () => {
    expect(
      compositeOver({ r: 255, g: 0, b: 0, a: 0.5 }, { r: 0, g: 0, b: 255 }),
    ).toEqual({
      r: 128,
      g: 0,
      b: 128,
    });
    expect(compositeOver({ r: 255, g: 0, b: 0, a: 1 }, { r: 0, g: 0, b: 255 })).toEqual(
      {
        r: 255,
        g: 0,
        b: 0,
      },
    );
  });

  it("required contrast: 4.5 small, 3 large or bold >=14px", () => {
    expect(requiredContrast(12, 400)).toBe(4.5);
    expect(requiredContrast(17.9, 400)).toBe(4.5);
    expect(requiredContrast(18, 400)).toBe(3);
    expect(requiredContrast(24, 400)).toBe(3);
    expect(requiredContrast(14, 700)).toBe(3);
    expect(requiredContrast(14, 600)).toBe(4.5);
    expect(requiredContrast(13.9, 700)).toBe(4.5);
  });

  it("parses CSS durations", () => {
    expect(parseDurationMs("140ms")).toBe(140);
    expect(parseDurationMs("0.14s")).toBeCloseTo(140, 5);
    expect(parseDurationMs("0.001ms")).toBeCloseTo(0.001, 5);
    expect(parseDurationMs("0s")).toBe(0);
  });

  it("focus indicator predicate", () => {
    expect(hasNoFocusIndicator(0, "none", "none", "none")).toBe(true);
    expect(hasNoFocusIndicator(2, "solid", "none", "none")).toBe(false);
    expect(hasNoFocusIndicator(0, "none", "0 0 0 2px red", "none")).toBe(false);
    // unchanged box-shadow is not a focus indicator
    expect(hasNoFocusIndicator(0, "none", "0 1px 2px black", "0 1px 2px black")).toBe(
      true,
    );
  });
});
