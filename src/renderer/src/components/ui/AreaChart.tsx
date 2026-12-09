import { useId, useMemo, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import {
  areaPath,
  extent,
  formatTick,
  gridLines,
  linePath,
  niceMax,
  safeNumber,
  scaleLinear,
  seriesToPoints,
  type Point,
} from "../../lib/charts";

export interface AreaSeries {
  id: string;
  label: string;
  values: number[];
  color: string;
}

export interface AreaChartProps {
  series: AreaSeries[];
  /** shared x labels (e.g. timestamps); length should match values */
  xLabels?: string[];
  height?: number;
  /** pixel width; responsive via viewBox. default 600 */
  width?: number;
  className?: string;
  /** accessible summary; auto-generated if omitted */
  summary?: string;
  /** value formatter for tooltip + axis */
  formatValue?: (v: number) => string;
  /** y-axis domain; default [0, niceMax] */
  domain?: [number, number];
  /** title for empty state */
  emptyLabel?: string;
  reduceMotion?: boolean;
}

interface TooltipState {
  index: number;
  x: number;
  y: number;
}

export function AreaChart({
  series,
  xLabels,
  height = 200,
  width = 600,
  className,
  summary,
  formatValue = (v) => formatTick(v),
  domain,
  emptyLabel = "No data",
  reduceMotion = false,
}: AreaChartProps) {
  const uid = useId();
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [tip, setTip] = useState<TooltipState | null>(null);

  const padRight = 8;
  const padTop = 8;
  const padBottom = 18;

  const hasData = series.some((s) => s.values.length > 0);

  const computedDomain = useMemo<[number, number]>(() => {
    if (domain) return domain;
    const all = series.flatMap((s) => s.values.map(safeNumber));
    if (all.length === 0) return [0, 1];
    const [, max] = extent(all);
    return [0, niceMax(Math.max(1, max))];
  }, [series, domain]);

  // Reserve enough left padding for the longest y tick label (9px mono is
  // ~5.4px per char; allow 6.5px + gap so labels never spill past the card).
  const tickLabels = [
    formatValue(computedDomain[1]),
    formatValue(computedDomain[1] / 2),
    formatValue(computedDomain[0]),
  ];
  const padLeft = Math.max(
    44,
    Math.ceil(Math.max(...tickLabels.map((l) => l.length)) * 6.5 + 14),
  );
  const innerW = Math.max(1, width - padLeft - padRight);
  const innerH = Math.max(1, height - padTop - padBottom);

  const xScale = scaleLinear(
    [0, Math.max(1, (series[0]?.values.length ?? 1) - 1)],
    [0, innerW],
  );
  const yScale = scaleLinear(computedDomain, [innerH, 0]);

  const maxLen = series.reduce((m, s) => Math.max(m, s.values.length), 0);

  const onMove = (event: React.MouseEvent<SVGSVGElement>): void => {
    if (!hasData || maxLen === 0) return;
    const svg = svgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const relX = ((event.clientX - rect.left) / rect.width) * width - padLeft;
    const frac = innerW > 0 ? relX / innerW : 0;
    const index = Math.round(frac * (maxLen - 1));
    const clamped = Math.max(0, Math.min(maxLen - 1, index));
    setTip({ index: clamped, x: event.clientX, y: event.clientY });
  };

  const autoSummary = (): string => {
    if (!hasData) return emptyLabel;
    const parts = series.map((s) => {
      const vals = s.values.map(safeNumber);
      const last = vals[vals.length - 1] ?? 0;
      const min = Math.min(...vals);
      const max = Math.max(...vals);
      return `${s.label}: last ${formatValue(last)}, min ${formatValue(min)}, max ${formatValue(max)}`;
    });
    return `Line chart. ${parts.join("; ")}.`;
  };

  if (!hasData) {
    return (
      <div
        className={cn("chart chart--empty", className)}
        style={{ height }}
        role="img"
        aria-label={summary ?? emptyLabel}
      >
        <span className="chart__empty">{emptyLabel}</span>
      </div>
    );
  }

  const gridYs = gridLines(innerH);
  const tipIndex = tip?.index ?? null;

  return (
    <div className={cn("chart", reduceMotion && "chart--no-motion", className)}>
      <svg
        ref={svgRef}
        className="chart__svg"
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        height={height}
        preserveAspectRatio="none"
        role="img"
        aria-label={summary ?? autoSummary()}
        onMouseMove={onMove}
        onMouseLeave={() => setTip(null)}
      >
        <defs>
          {series.map((s) => (
            <linearGradient
              key={s.id}
              id={`area-${uid}-${s.id}`}
              x1="0"
              y1="0"
              x2="0"
              y2="1"
            >
              <stop offset="0%" stopColor={s.color} stopOpacity="0.22" />
              <stop offset="100%" stopColor={s.color} stopOpacity="0" />
            </linearGradient>
          ))}
        </defs>

        <g transform={`translate(${padLeft},${padTop})`}>
          {/* grid */}
          {gridYs.map((gy, i) => (
            <line key={i} x1={0} y1={gy} x2={innerW} y2={gy} className="chart__grid" />
          ))}
          <line x1={0} y1={innerH} x2={innerW} y2={innerH} className="chart__axis" />

          {/* y labels */}
          {[computedDomain[1], computedDomain[1] / 2, computedDomain[0]].map((v, i) => (
            <text
              key={i}
              x={-6}
              y={i === 0 ? 4 : i === 1 ? innerH / 2 + 3 : innerH + 3}
              textAnchor="end"
              className="chart__tick"
            >
              {formatValue(v)}
            </text>
          ))}

          {/* series */}
          {series.map((s) => {
            const pts: Point[] = seriesToPoints(
              s.values,
              innerW,
              innerH,
              computedDomain,
            );
            return (
              <g key={s.id}>
                <path
                  d={areaPath(pts, innerH)}
                  fill={`url(#area-${uid}-${s.id})`}
                  stroke="none"
                />
                <path
                  d={linePath(pts)}
                  fill="none"
                  stroke={s.color}
                  strokeWidth={1.5}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              </g>
            );
          })}

          {/* a single-point series has no line to stroke: draw a dot */}
          {maxLen === 1 &&
            series.map((s) => {
              const pts = seriesToPoints(s.values, innerW, innerH, computedDomain);
              const pt = pts[0];
              return pt ? (
                <circle key={s.id} cx={pt.x} cy={pt.y} r={3.5} fill={s.color} />
              ) : null;
            })}

          {/* crosshair */}
          {tipIndex !== null && maxLen > 1 && (
            <line
              x1={xScale(tipIndex)}
              y1={0}
              x2={xScale(tipIndex)}
              y2={innerH}
              className="chart__crosshair"
            />
          )}
          {tipIndex !== null &&
            series.map((s) => {
              const v = s.values[tipIndex];
              if (v === undefined) return null;
              const y = yScale(safeNumber(v));
              return (
                <circle key={s.id} cx={xScale(tipIndex)} cy={y} r={3} fill={s.color} />
              );
            })}
        </g>
      </svg>

      {/* legend */}
      {series.length > 1 && (
        <div className="chart__legend">
          {series.map((s) => (
            <span key={s.id} className="chart__legend-item">
              <span className="chart__legend-swatch" style={{ background: s.color }} />
              {s.label}
            </span>
          ))}
        </div>
      )}

      {/* tooltip */}
      {tipIndex !== null && (
        <div className="chart__tooltip" role="status">
          {xLabels?.[tipIndex] && (
            <div className="chart__tooltip-title">{xLabels[tipIndex]}</div>
          )}
          {series.map((s) => {
            const v = s.values[tipIndex];
            if (v === undefined) return null;
            return (
              <div key={s.id} className="chart__tooltip-row">
                <span
                  className="chart__legend-swatch"
                  style={{ background: s.color }}
                />
                <span>{s.label}</span>
                <span className="mono">{formatValue(safeNumber(v))}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
