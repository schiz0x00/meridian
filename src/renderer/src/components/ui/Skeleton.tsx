import { cn } from "../../lib/cn";

export interface SkeletonProps {
  width?: number | string;
  height?: number | string;
  className?: string;
  /** rounded variant */
  rounded?: boolean;
  /** render N rows */
  lines?: number;
}

export function Skeleton({ width, height, className, rounded, lines }: SkeletonProps) {
  if (lines && lines > 1) {
    return (
      <div className={cn("skeleton-group", className)} aria-hidden="true">
        {Array.from({ length: lines }).map((_, i) => (
          <span
            key={i}
            className="skeleton skeleton--line"
            style={{ width: i === lines - 1 ? "70%" : "100%" }}
          />
        ))}
      </div>
    );
  }
  return (
    <span
      className={cn("skeleton", rounded && "skeleton--rounded", className)}
      style={{ width, height }}
      aria-hidden="true"
    />
  );
}
