import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

export type TooltipSide = "top" | "bottom" | "left" | "right";

export interface TooltipProps {
  content: ReactNode;
  children: ReactNode;
  side?: TooltipSide;
  /** delay in ms before showing */
  delayMs?: number;
  /** Disable rendering. */
  disabled?: boolean;
  className?: string;
}

interface Coords {
  top: number;
  left: number;
}

export function Tooltip({
  content,
  children,
  side = "top",
  delayMs = 350,
  disabled = false,
  className,
}: TooltipProps) {
  const id = useId();
  const triggerRef = useRef<HTMLSpanElement | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const timer = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<Coords>({ top: 0, left: 0 });

  const clearTimer = (): void => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
  };

  const show = (): void => {
    if (disabled) return;
    clearTimer();
    timer.current = window.setTimeout(() => setOpen(true), delayMs);
  };

  const hide = (): void => {
    clearTimer();
    setOpen(false);
  };

  useEffect(() => clearTimer, []);

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const tip = tipRef.current;
    if (!trigger || !tip) return;
    const t = trigger.getBoundingClientRect();
    const m = tip.getBoundingClientRect();
    const pad = 8;
    let top = 0;
    let left = 0;
    switch (side) {
      case "top":
        top = t.top - m.height - pad;
        left = t.left + t.width / 2 - m.width / 2;
        break;
      case "bottom":
        top = t.bottom + pad;
        left = t.left + t.width / 2 - m.width / 2;
        break;
      case "left":
        top = t.top + t.height / 2 - m.height / 2;
        left = t.left - m.width - pad;
        break;
      case "right":
        top = t.top + t.height / 2 - m.height / 2;
        left = t.right + pad;
        break;
    }
    left = Math.max(pad, Math.min(left, window.innerWidth - m.width - pad));
    top = Math.max(pad, Math.min(top, window.innerHeight - m.height - pad));
    setCoords({ top, left });
  }, [open, side, content]);

  return (
    <span
      ref={triggerRef}
      className={cn("tooltip-trigger", className)}
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocus={show}
      onBlur={hide}
      aria-describedby={open ? id : undefined}
    >
      {children}
      {open &&
        createPortal(
          <div
            ref={tipRef}
            id={id}
            role="tooltip"
            className={cn("tooltip", `tooltip--${side}`)}
            style={{ top: coords.top, left: coords.left }}
          >
            {content}
          </div>,
          document.body,
        )}
    </span>
  );
}
