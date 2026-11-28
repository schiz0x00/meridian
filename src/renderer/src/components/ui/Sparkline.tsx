import { useId } from "react";
import { cn } from "../../lib/cn";
import { sparklinePath } from "../../lib/charts";

export interface SparklineProps {
  values: number[];
  width?: number;
  height?: number;
  className?: string;
  /** stroke color; default accent */
  color?: string;
  /** accessible summary */
  label?: string;
  /** fill area under line */
  filled?: boolean;
}

export function Sparkline({
  values,
  width = 100,
  height = 28,
  className,
  color = "var(--accent)",
  label,
  filled = false,
}: SparklineProps) {
  const d = sparklinePath(values, width, height);
  const uid = useId();
  const gradId = `spark-${uid}`;
  const areaD = filled && d ? `${d}L${width},${height}L0,${height}Z` : "";

  return (
    <svg
      className={cn("sparkline", className)}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={
        label ?? (values.length ? `Sparkline of ${values.length} points` : "No data")
      }
      preserveAspectRatio="none"
    >
      {filled && d && (
        <>
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={color} stopOpacity="0.22" />
              <stop offset="100%" stopColor={color} stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d={areaD} fill={`url(#${gradId})`} stroke="none" />
        </>
      )}
      {d ? (
        <path
          d={d}
          fill="none"
          stroke={color}
          strokeWidth={1.5}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : (
        <line
          x1={0}
          y1={height / 2}
          x2={width}
          y2={height / 2}
          stroke="var(--line)"
          strokeWidth={1}
        />
      )}
    </svg>
  );
}
