import { describe, expect, it } from "vitest";
import {
  areaPath,
  barLayout,
  clamp01,
  donutArcs,
  extent,
  formatTick,
  gridLines,
  linePath,
  niceMax,
  ringGeometry,
  safeNumber,
  scaleLinear,
  segmentedFilled,
  seriesToPoints,
  sparklinePath,
} from "../../src/renderer/src/lib/charts";

describe("safeNumber / clamp01", () => {
  it("guards NaN/Infinity", () => {
    expect(safeNumber(NaN)).toBe(0);
    expect(safeNumber(Infinity)).toBe(0);
    expect(safeNumber(5)).toBe(5);
    expect(safeNumber(NaN, 9)).toBe(9);
  });
  it("clamp01", () => {
    expect(clamp01(-1)).toBe(0);
    expect(clamp01(2)).toBe(1);
    expect(clamp01(0.3)).toBe(0.3);
    expect(clamp01(NaN)).toBe(0);
  });
});

describe("scaleLinear", () => {
  it("maps domain to range", () => {
    const s = scaleLinear([0, 100], [0, 200]);
    expect(s(50)).toBe(100);
    expect(s(0)).toBe(0);
    expect(s(100)).toBe(200);
  });
  it("degenerate domain maps to range start", () => {
    const s = scaleLinear([5, 5], [0, 100]);
    expect(s(5)).toBe(0);
  });
  it("handles NaN", () => {
    const s = scaleLinear([0, 1], [0, 1]);
    expect(Number.isFinite(s(NaN))).toBe(true);
  });
});

describe("niceMax", () => {
  it("rounds up to 1/2/5 * 10^n", () => {
    expect(niceMax(0.4)).toBe(0.5);
    expect(niceMax(3)).toBe(5);
    expect(niceMax(7)).toBe(10);
    expect(niceMax(13)).toBe(20);
    expect(niceMax(150)).toBe(200);
    expect(niceMax(0)).toBe(1);
    expect(niceMax(-5)).toBe(1);
  });
});

describe("extent", () => {
  it("returns min/max", () => {
    expect(extent([1, 5, 3])).toEqual([1, 5]);
  });
  it("empty -> [0,1]", () => {
    expect(extent([])).toEqual([0, 1]);
  });
  it("flat -> padded", () => {
    const [a, b] = extent([4, 4]);
    expect(b).toBeGreaterThan(a);
  });
  it("ignores NaN", () => {
    expect(extent([1, NaN, 3])).toEqual([1, 3]);
  });
});

describe("linePath / areaPath", () => {
  it("empty -> ''", () => {
    expect(linePath([])).toBe("");
    expect(areaPath([], 100)).toBe("");
  });
  it("single point", () => {
    expect(linePath([{ x: 0, y: 5 }])).toBe("M0,5");
  });
  it("builds polyline", () => {
    expect(
      linePath([
        { x: 0, y: 0 },
        { x: 1, y: 1 },
      ]),
    ).toBe("M0,0L1,1");
  });
  it("area closes to baseline", () => {
    const d = areaPath(
      [
        { x: 0, y: 0 },
        { x: 10, y: 5 },
      ],
      100,
    );
    expect(d.endsWith("L10,100L0,100Z")).toBe(true);
  });
  it("no NaN", () => {
    const d = linePath([
      { x: NaN, y: 0 },
      { x: 1, y: Infinity },
    ]);
    expect(d).not.toContain("NaN");
    expect(d).not.toContain("Infinity");
  });
});

describe("seriesToPoints / sparklinePath", () => {
  it("empty -> []", () => {
    expect(seriesToPoints([], 100, 50)).toEqual([]);
    expect(sparklinePath([], 100, 50)).toBe("");
  });
  it("single value centered", () => {
    const pts = seriesToPoints([5], 100, 50);
    expect(pts.length).toBe(1);
    expect(pts[0]?.x).toBe(50);
  });
  it("no NaN in output", () => {
    const pts = seriesToPoints([1, NaN, 3], 100, 50);
    for (const p of pts) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
    }
  });
});

describe("ringGeometry", () => {
  it("fraction clamped", () => {
    const g = ringGeometry(1.5, 50);
    expect(g.arcLength).toBe(g.circumference * (270 / 360));
  });
  it("NaN -> 0 fill", () => {
    const g = ringGeometry(NaN, 50);
    expect(g.arcLength).toBe(0);
    expect(Number.isFinite(g.dashOffset)).toBe(true);
  });
  it("270 sweep", () => {
    const g = ringGeometry(1, 50, 270);
    expect(g.arcLength).toBeCloseTo(g.circumference * 0.75, 5);
  });
  it("full 360", () => {
    const g = ringGeometry(1, 50, 360);
    expect(g.arcLength).toBeCloseTo(g.circumference, 5);
  });
});

describe("donutArcs", () => {
  it("empty/zero -> []", () => {
    expect(donutArcs([], 50, 30)).toEqual([]);
    expect(donutArcs([0, 0], 50, 30)).toEqual([]);
  });
  it("fractions sum to 1", () => {
    const arcs = donutArcs([1, 1, 2], 50, 30);
    const sum = arcs.reduce((a, b) => a + b.fraction, 0);
    expect(sum).toBeCloseTo(1, 5);
  });
  it("no NaN in paths", () => {
    const arcs = donutArcs([1, 2, 3], 50, 30);
    for (const a of arcs) expect(a.d).not.toContain("NaN");
  });
});

describe("barLayout", () => {
  it("empty -> []", () => expect(barLayout([], 100, 50)).toEqual([]));
  it("no NaN", () => {
    const bars = barLayout([1, NaN, 3], 100, 50);
    for (const b of bars) {
      expect(Number.isFinite(b.height)).toBe(true);
      expect(Number.isFinite(b.x)).toBe(true);
    }
  });
  it("tallest bar ~= height", () => {
    const bars = barLayout([0, 10], 100, 50, 0);
    const tall = bars.find((b) => b.value === 10);
    expect(tall?.height).toBeCloseTo(50, 1);
  });
});

describe("segmentedFilled", () => {
  it("maps fraction to blocks", () => {
    expect(segmentedFilled(0, 28)).toBe(0);
    expect(segmentedFilled(1, 28)).toBe(28);
    expect(segmentedFilled(0.5, 28)).toBe(14);
    expect(segmentedFilled(NaN, 28)).toBe(0);
  });
});

describe("gridLines", () => {
  it("25/50/75%", () => {
    expect(gridLines(100)).toEqual([25, 50, 75]);
  });
});

describe("formatTick", () => {
  it("compact", () => {
    expect(formatTick(1500)).toBe("1.5k");
    expect(formatTick(2_000_000)).toBe("2M");
    expect(formatTick(3)).toBe("3");
    expect(formatTick(NaN)).toBe("0");
  });
});
