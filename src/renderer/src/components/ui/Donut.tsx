import { cn } from "../../lib/cn";
import { donutArcs } from "../../lib/charts";

export interface DonutSegment {
  value: number;
  color: string;
  label?: string;
}

export interface DonutProps {
  segments: DonutSegment[];
  size?: number;
  /** inner radius ratio 0..1 */
  thickness?: number;
  className?: string;
  /** center content */
  children?: React.ReactNode;
  summary?: string;
  emptyLabel?: string;
}

export function Donut({
  segments,
  size = 120,
  thickness = 0.32,
  className,
  children,
  summary,
  emptyLabel = "No data",
}: DonutProps) {
  const R = size / 2;
  const r = R * (1 - thickness);
  const arcs = donutArcs(
    segments.map((s) => s.value),
    R,
    r,
  );
  const total = segments.reduce((a, s) => a + Math.max(0, s.value), 0);
  const hasData = total > 0 && arcs.length > 0;

  const autoSummary = (): string => {
    if (!hasData) return emptyLabel;
    return `Donut chart. ${segments
      .filter((s) => s.value > 0)
      .map((s) => `${s.label ?? "segment"} ${Math.round((s.value / total) * 100)}%`)
      .join(", ")}.`;
  };

  return (
    <div
      className={cn("donut", className)}
      style={{ width: size, height: size }}
      role="img"
      aria-label={summary ?? autoSummary()}
    >
      <svg viewBox={`0 0 ${size} ${size}`} width={size} height={size}>
        <circle
          cx={R}
          cy={R}
          r={(R + r) / 2}
          fill="none"
          stroke="var(--ring-track)"
          strokeWidth={R - r}
        />
        {hasData &&
          arcs.map((arc, i) => (
            <path key={i} d={arc.d} fill={segments[i]?.color ?? "var(--accent)"} />
          ))}
      </svg>
      {children && <div className="donut__center">{children}</div>}
    </div>
  );
}
