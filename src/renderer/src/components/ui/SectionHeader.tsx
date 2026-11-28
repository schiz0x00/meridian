import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

export interface SectionHeaderProps {
  title: ReactNode;
  /** micro-label */
  eyebrow?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

export function SectionHeader({
  title,
  eyebrow,
  subtitle,
  actions,
  className,
}: SectionHeaderProps) {
  return (
    <div className={cn("section-header", className)}>
      <div className="section-header__text">
        {eyebrow && <span className="micro-label">{eyebrow}</span>}
        <h2 className="section-header__title">{title}</h2>
        {subtitle && <p className="section-header__subtitle">{subtitle}</p>}
      </div>
      {actions && <div className="section-header__actions">{actions}</div>}
    </div>
  );
}
