import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

export interface PageProps {
  children: ReactNode;
  className?: string;
  /** key for page transition */
  transitionKey?: string;
}

/** Scrollable page body with responsive gutters + page-enter animation. */
export function Page({ children, className, transitionKey }: PageProps) {
  return (
    <div className={cn("page", className)} key={transitionKey}>
      {children}
    </div>
  );
}
