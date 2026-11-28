import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

export interface StatTileProps {
  label: string;
  /** Display value; use "—" when unknown. */
  value: ReactNode;
  /** small caption under value */
  caption?: ReactNode;
  icon?: ReactNode;
  tone?: "default" | "mint" | "amber" | "red" | "blue";
  className?: string;
  /** mono value */
  mono?: boolean;
}

export function StatTile({
  label,
  value,
  caption,
  icon,
  tone = "default",
  className,
  mono = true,
}: StatTileProps) {
  return (
    <div className={cn("stat-tile", `stat-tile--${tone}`, className)}>
      <div className="stat-tile__head">
        <span className="micro-label">{label}</span>
        {icon && (
          <span className="stat-tile__icon" aria-hidden="true">
            {icon}
          </span>
        )}
      </div>
      <div className={cn("stat-tile__value", mono && "mono")}>{value}</div>
      {caption && <div className="stat-tile__caption">{caption}</div>}
    </div>
  );
}
