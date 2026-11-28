import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "../../lib/cn";

export interface CardProps extends HTMLAttributes<HTMLDivElement> {
  children: ReactNode;
  /** Interactive hover lift. */
  interactive?: boolean;
  /** Use sub-panel surface-2. */
  sub?: boolean;
  padded?: boolean;
}

export function Card({
  children,
  interactive,
  sub,
  padded = true,
  className,
  ...rest
}: CardProps) {
  return (
    <div
      className={cn(
        "card",
        interactive && "card--interactive",
        sub && "card--sub",
        padded && "card--padded",
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  );
}

export interface CardHeaderProps {
  title: ReactNode;
  /** micro-label above/below */
  eyebrow?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

export function CardHeader({ title, eyebrow, actions, className }: CardHeaderProps) {
  return (
    <div className={cn("card__header", className)}>
      <div className="card__heading">
        {eyebrow && <span className="micro-label">{eyebrow}</span>}
        <h3 className="card__title">{title}</h3>
      </div>
      {actions && <div className="card__actions">{actions}</div>}
    </div>
  );
}
