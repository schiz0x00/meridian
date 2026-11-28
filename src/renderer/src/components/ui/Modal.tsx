import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn";
import { useFocusTrap, useRestoreFocus } from "../../lib/hooks";
import { IconButton } from "./IconButton";

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  /** px width; default 480 */
  width?: number;
  children: ReactNode;
  /** footer actions */
  footer?: ReactNode;
  /** aria label when no visible title */
  ariaLabel?: string;
  className?: string;
  /** hide the close button */
  hideClose?: boolean;
}

export function Modal({
  open,
  onClose,
  title,
  width = 480,
  children,
  footer,
  ariaLabel,
  className,
  hideClose,
}: ModalProps) {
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
    <div className="modal-root" role="presentation">
      <div
        className="modal__backdrop"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) onClose();
        }}
      />
      <div
        ref={dialogRef}
        className={cn("modal", className)}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === "string" ? title : ariaLabel}
        style={{ width, maxWidth: "calc(100vw - 32px)" }}
        tabIndex={-1}
      >
        {(title || !hideClose) && (
          <div className="modal__header">
            <h2 className="modal__title">{title}</h2>
            {!hideClose && (
              <IconButton
                label="Close"
                tooltip="Close"
                icon={<X size={16} />}
                onClick={onClose}
              />
            )}
          </div>
        )}
        <div className="modal__body">{children}</div>
        {footer && <div className="modal__footer">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}
