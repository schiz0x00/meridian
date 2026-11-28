import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn";
import { useFocusTrap, useRestoreFocus } from "../../lib/hooks";
import { IconButton } from "./IconButton";

export interface DrawerProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  /** px width; default 420 */
  width?: number;
  children: ReactNode;
  footer?: ReactNode;
  ariaLabel?: string;
  className?: string;
  /** slide from right (default) or left */
  side?: "right" | "left";
}

export function Drawer({
  open,
  onClose,
  title,
  width = 420,
  children,
  footer,
  ariaLabel,
  className,
  side = "right",
}: DrawerProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useFocusTrap(dialogRef, open);
  useRestoreFocus(open);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div className="drawer-root" role="presentation">
      <div
        className="drawer__backdrop"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      />
      <aside
        ref={dialogRef}
        className={cn("drawer", `drawer--${side}`, className)}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === "string" ? title : ariaLabel}
        style={{ width, maxWidth: "100vw" }}
        tabIndex={-1}
      >
        <div className="drawer__header">
          <h2 className="drawer__title">{title}</h2>
          <IconButton
            label="Close"
            tooltip="Close"
            icon={<X size={16} />}
            onClick={onClose}
          />
        </div>
        <div className="drawer__body">{children}</div>
        {footer && <div className="drawer__footer">{footer}</div>}
      </aside>
    </div>,
    document.body,
  );
}
