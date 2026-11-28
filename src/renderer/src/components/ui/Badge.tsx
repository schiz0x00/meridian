import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

export type BadgeTone =
  "neutral" | "mint" | "amber" | "red" | "blue" | "violet" | "accent";

export interface BadgeProps {
  children: ReactNode;
  tone?: BadgeTone;
  className?: string;
  /** small dot indicator */
  dot?: boolean;
}

export function Badge({ children, tone = "neutral", className, dot }: BadgeProps) {
  return (
    <span className={cn("badge", `badge--${tone}`, className)}>
      {dot && <span className="badge__dot" aria-hidden="true" />}
      {children}
    </span>
  );
}
