import { cn } from "../../lib/cn";
import { segmentedFilled } from "../../lib/charts";

export interface SegmentedBarProps {
  /** fraction 0..1; null = empty */
  value: number | null;
  /** number of blocks; default 28 */
  blocks?: number;
  className?: string;
  /** tone color var */
  color?: string;
  label?: string;
}

export function SegmentedBar({
  value,
  blocks = 28,
  className,
  color = "var(--accent)",
  label,
}: SegmentedBarProps) {
  const filled = value === null ? 0 : segmentedFilled(value, blocks);
  return (
    <div
      className={cn("segmented-bar", className)}
      role="img"
      aria-label={
        label ?? (value === null ? "No data" : `${Math.round(value * 100)} percent`)
      }
    >
      {Array.from({ length: blocks }).map((_, i) => (
        <span
          key={i}
          className={cn(
            "segmented-bar__block",
            i < filled && "segmented-bar__block--filled",
          )}
          style={i < filled ? { background: color } : undefined}
        />
      ))}
    </div>
  );
}
