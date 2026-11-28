import { useMemo } from "react";
import { cn } from "../../lib/cn";
import { barLayout, formatTick, niceMax, extent } from "../../lib/charts";

export interface BarChartProps {
  values: number[];
  labels?: string[];
  height?: number;
  width?: number;
  className?: string;
  color?: string;
  formatValue?: (v: number) => string;
  summary?: string;
  emptyLabel?: string;
}

export function BarChart({
  values,
  labels,
  height = 160,
  width = 400,
  className,
  color = "var(--accent)",
  formatValue = (v) => formatTick(v),
  summary,
  emptyLabel = "No data",
}: BarChartProps) {
  const padBottom = 18;
  const innerH = Math.max(1, height - padBottom);
  const hasData = values.length > 0;

  const bars = useMemo(
    () => barLayout(values, width, innerH, 3),
    [values, width, innerH],
  );
  const max = useMemo(
    () => niceMax(extent(values.map((v) => Math.max(0, v)))[1] || 1),
    [values],
  );

  const autoSummary = (): string => {
    if (!hasData) return emptyLabel;
    return `Bar chart, ${values.length} bars, max ${formatValue(max)}.`;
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

  return (
    <svg
      className={cn("chart__svg", className)}
      viewBox={`0 0 ${width} ${height}`}
      width="100%"
      height={height}
      preserveAspectRatio="none"
      role="img"
      aria-label={summary ?? autoSummary()}
    >
      <line x1={0} y1={innerH} x2={width} y2={innerH} className="chart__axis" />
      {bars.map((b, i) => (
        <g key={i}>
          <rect
            x={b.x}
            y={b.y}
            width={b.width}
            height={Math.max(0, b.height)}
            rx={1}
            fill={color}
            opacity={0.85}
          />
          {labels?.[i] && (
            <text
              x={b.x + b.width / 2}
              y={height - 4}
              textAnchor="middle"
              className="chart__tick"
            >
              {labels[i]}
            </text>
          )}
        </g>
      ))}
    </svg>
  );
}
