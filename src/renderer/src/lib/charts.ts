/* Pure, testable SVG chart geometry helpers. No chart library. */

/** A finite number or 0. Guards against NaN/Infinity leaking into SVG. */
export function safeNumber(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

/** Clamp to [min, max]. */
export function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** Clamp to [0, 1]. */
export function clamp01(value: number): number {
  return clamp(safeNumber(value), 0, 1);
}

export interface LinearScale {
  (value: number): number;
  domain: [number, number];
  range: [number, number];
}

/** Build a linear scale. Degenerate domains map to the range start. */
export function scaleLinear(
  domain: [number, number],
  range: [number, number],
): LinearScale {
  const [d0, d1] = domain;
  const [r0, r1] = range;
  const span = d1 - d0;
  const scale = ((value: number): number => {
    const v = safeNumber(value);
    if (span === 0) return r0;
    return r0 + ((v - d0) / span) * (r1 - r0);
  }) as LinearScale;
  scale.domain = domain;
  scale.range = range;
  return scale;
}

/** Round a max up to a "nice" value (1/2/5 * 10^n). */
export function niceMax(value: number): number {
  const v = safeNumber(value);
  if (v <= 0) return 1;
  const exponent = Math.floor(Math.log10(v));
  const base = Math.pow(10, exponent);
  const fraction = v / base;
  let nice: number;
  if (fraction <= 1) nice = 1;
  else if (fraction <= 2) nice = 2;
  else if (fraction <= 5) nice = 5;
  else nice = 10;
  return nice * base;
}

/** Compute [min, max] domain for a series set, padded; always finite. */
export function extent(values: readonly number[]): [number, number] {
  let min = Infinity;
  let max = -Infinity;
  for (const raw of values) {
    if (!Number.isFinite(raw)) continue;
    if (raw < min) min = raw;
    if (raw > max) max = raw;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1];
  if (min === max) return [min, max + (max === 0 ? 1 : Math.abs(max) * 0.1 || 1)];
  return [min, max];
}

export interface Point {
  x: number;
  y: number;
}

/** Build a polyline `d` string from points. Empty -> "". */
export function linePath(points: readonly Point[]): string {
  if (points.length === 0) return "";
  const first = points[0];
  if (!first) return "";
  let d = `M${round(first.x)},${round(first.y)}`;
  for (let i = 1; i < points.length; i++) {
    const p = points[i];
    if (!p) continue;
    d += `L${round(p.x)},${round(p.y)}`;
  }
  return d;
}

/** Build a closed area path from points down to a baseline. */
export function areaPath(points: readonly Point[], baseline: number): string {
  if (points.length === 0) return "";
  const line = linePath(points);
  const first = points[0];
  const last = points[points.length - 1];
  if (!first || !last) return "";
  return `${line}L${round(last.x)},${round(baseline)}L${round(first.x)},${round(baseline)}Z`;
}

function round(n: number): number {
  return Math.round(safeNumber(n) * 1000) / 1000;
}

/** Map a numeric series to points across [0, width] x [height, 0]. */
export function seriesToPoints(
  values: readonly number[],
  width: number,
  height: number,
  domain?: [number, number],
): Point[] {
  const clean = values.map((v) => safeNumber(v));
  if (clean.length === 0) return [];
  const [dMin, dMax] = domain ?? extent(clean);
  const span = dMax - dMin || 1;
  const n = clean.length;
  const xStep = n > 1 ? width / (n - 1) : 0;
  return clean.map((v, i) => ({
    x: n > 1 ? i * xStep : width / 2,
    y: height - clamp01((v - dMin) / span) * height,
  }));
}

/** Compact sparkline path string for a series. */
export function sparklinePath(
  values: readonly number[],
  width: number,
  height: number,
): string {
  return linePath(seriesToPoints(values, width, height));
}

/* -------------------------------------------------------------------------- */
/* Rings                                                                       */
/* -------------------------------------------------------------------------- */

export interface RingGeometry {
  /** radius of the value arc */
  radius: number;
  /** circumference */
  circumference: number;
  /** dash offset for the value fraction */
  dashOffset: number;
  /** arc length used (sweep fraction * circumference) */
  arcLength: number;
  /** total sweep in degrees */
  sweepDegrees: number;
}

/**
 * Compute ring geometry for a 270° sweep with a gap at the bottom (or full
 * 360°). `fraction` in [0,1]. NaN-safe.
 */
export function ringGeometry(
  fraction: number,
  radius: number,
  sweepDegrees = 270,
): RingGeometry {
  const r = safeNumber(radius, 1);
  const circumference = 2 * Math.PI * r;
  const f = clamp01(fraction);
  const sweep = clamp(safeNumber(sweepDegrees, 270), 0, 360);
  const sweepFraction = sweep / 360;
  const arcTotal = circumference * sweepFraction;
  const arcLength = arcTotal * f;
  return {
    radius: r,
    circumference,
    arcLength,
    dashOffset: arcTotal - arcLength,
    sweepDegrees: sweep,
  };
}

/* -------------------------------------------------------------------------- */
/* Donut                                                                       */
/* -------------------------------------------------------------------------- */

export interface DonutSlice {
  /** path `d` */
  d: string;
  /** start angle degrees */
  startAngle: number;
  /** end angle degrees */
  endAngle: number;
  /** fraction of total */
  fraction: number;
  /** original value */
  value: number;
}

/** Build donut slice paths. Empty/zero totals -> []. */
export function donutArcs(
  values: readonly number[],
  outerRadius: number,
  innerRadius: number,
): DonutSlice[] {
  const clean = values.map((v) => Math.max(0, safeNumber(v)));
  const total = clean.reduce((a, b) => a + b, 0);
  if (total <= 0 || clean.length === 0) return [];
  const R = safeNumber(outerRadius, 1);
  const r = clamp(safeNumber(innerRadius, 0), 0, R - 0.01);
  const cx = R;
  const cy = R;
  let angle = -90; // start at top
  const slices: DonutSlice[] = [];
  for (const value of clean) {
    const fraction = value / total;
    const sweep = fraction * 360;
    const startAngle = angle;
    const endAngle = angle + sweep;
    slices.push({
      d: annulusSector(cx, cy, R, r, startAngle, endAngle),
      startAngle,
      endAngle,
      fraction,
      value,
    });
    angle = endAngle;
  }
  return slices;
}

function polar(cx: number, cy: number, r: number, deg: number): Point {
  const rad = ((deg - 90) * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

function annulusSector(
  cx: number,
  cy: number,
  R: number,
  r: number,
  startAngle: number,
  endAngle: number,
): string {
  // Avoid a full 360° arc collapsing.
  const sweep = Math.min(359.999, Math.abs(endAngle - startAngle));
  const a0 = startAngle;
  const a1 = startAngle + sweep;
  const largeArc = sweep > 180 ? 1 : 0;
  const p0 = polar(cx, cy, R, a0);
  const p1 = polar(cx, cy, R, a1);
  const q0 = polar(cx, cy, r, a1);
  const q1 = polar(cx, cy, r, a0);
  return [
    `M${round(p0.x)},${round(p0.y)}`,
    `A${R},${R} 0 ${largeArc} 1 ${round(p1.x)},${round(p1.y)}`,
    `L${round(q0.x)},${round(q0.y)}`,
    `A${r},${r} 0 ${largeArc} 0 ${round(q1.x)},${round(q1.y)}`,
    "Z",
  ].join("");
}

/* -------------------------------------------------------------------------- */
/* Bars                                                                        */
/* -------------------------------------------------------------------------- */

export interface BarLayout {
  x: number;
  y: number;
  width: number;
  height: number;
  value: number;
}

/** Layout vertical bars for a series across a width/height. NaN-safe. */
export function barLayout(
  values: readonly number[],
  width: number,
  height: number,
  gap = 2,
): BarLayout[] {
  const clean = values.map((v) => Math.max(0, safeNumber(v)));
  if (clean.length === 0) return [];
  const max = niceMax(extent(clean)[1]);
  const n = clean.length;
  const slot = width / n;
  const barW = Math.max(1, slot - gap);
  return clean.map((value, i) => {
    const h = max <= 0 ? 0 : clamp01(value / max) * height;
    return {
      x: i * slot + gap / 2,
      y: height - h,
      width: barW,
      height: h,
      value,
    };
  });
}

/* -------------------------------------------------------------------------- */
/* Segmented bar                                                               */
/* -------------------------------------------------------------------------- */

/** Number of filled blocks (0..blocks) for a fraction. */
export function segmentedFilled(fraction: number, blocks: number): number {
  const b = Math.max(1, Math.floor(safeNumber(blocks, 1)));
  return Math.round(clamp01(fraction) * b);
}

/** Grid lines for a chart at 25/50/75% (+baseline). */
export function gridLines(height: number): number[] {
  const h = safeNumber(height, 0);
  return [0.25, 0.5, 0.75].map((f) => round(h * f));
}

/** Format a tick value compactly. */
export function formatTick(value: number): string {
  const v = safeNumber(value);
  const abs = Math.abs(v);
  if (abs >= 1_000_000) return `${round(v / 1_000_000)}M`;
  if (abs >= 1_000) return `${round(v / 1_000)}k`;
  if (Number.isInteger(v)) return String(v);
  return round(v).toString();
}
