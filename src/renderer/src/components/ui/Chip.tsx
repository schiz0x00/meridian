import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

export interface ChipProps {
  children: ReactNode;
  active?: boolean;
  onClick?: () => void;
  onRemove?: () => void;
  removeLabel?: string;
  className?: string;
  disabled?: boolean;
}

export function Chip({
  children,
  active,
  onClick,
  onRemove,
  removeLabel = "Remove",
  className,
  disabled,
}: ChipProps) {
  const interactive = Boolean(onClick);
  const cls = cn(
    "chip",
    active && "chip--active",
    interactive && "chip--interactive",
    className,
  );
  const inner = (
    <>
      {children}
      {onRemove && (
        <button
          type="button"
          className="chip__remove"
          aria-label={removeLabel}
          onClick={(e) => {
            e.stopPropagation();
            onRemove();
          }}
        >
          ×
        </button>
      )}
    </>
  );
  if (interactive) {
    return (
      <button
        type="button"
        className={cls}
        onClick={onClick}
        disabled={disabled}
        aria-pressed={active}
      >
        {inner}
      </button>
    );
  }
  return <span className={cls}>{inner}</span>;
}
