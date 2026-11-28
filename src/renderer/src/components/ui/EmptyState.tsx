import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

export interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  body?: ReactNode;
  /** primary action node */
  action?: ReactNode;
  /** secondary action node */
  secondaryAction?: ReactNode;
  className?: string;
  /** compact inline variant */
  compact?: boolean;
}

export function EmptyState({
  icon,
  title,
  body,
  action,
  secondaryAction,
  className,
  compact,
}: EmptyStateProps) {
  return (
    <div className={cn("empty-state", compact && "empty-state--compact", className)}>
      {icon && (
        <div className="empty-state__icon" aria-hidden="true">
          {icon}
        </div>
      )}
      <h3 className="empty-state__title">{title}</h3>
      {body && <p className="empty-state__body">{body}</p>}
      {(action || secondaryAction) && (
        <div className="empty-state__actions">
          {action}
          {secondaryAction}
        </div>
      )}
    </div>
  );
}
