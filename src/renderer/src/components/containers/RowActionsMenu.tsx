import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MoreHorizontal } from "lucide-react";
import type { ContainerAction } from "@shared/types";
import { IconButton } from "../ui/IconButton";
import { actionLabel } from "../../lib/containers";

interface Props {
  containerName: string;
  actions: ContainerAction[];
  disabled?: boolean;
  busyAction?: ContainerAction;
  onAction: (action: ContainerAction) => void;
}

/**
 * "More actions" overflow menu for a container row. Rendered in a portal
 * (fixed position under the trigger) so the table's overflow container
 * cannot clip it. Keyboard: opens with focus on the first item, Arrow keys
 * move, Home/End jump, Enter/Space activate, Escape closes and returns
 * focus to the trigger.
 */
export function RowActionsMenu({
  containerName,
  actions,
  disabled = false,
  busyAction,
  onAction,
}: Props) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const close = (returnFocus: boolean): void => {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus({ preventScroll: true });
  };

  const toggle = (): void => {
    if (open) {
      close(false);
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) {
      const menuHeight = actions.length * 36 + 8;
      const flip = rect.bottom + menuHeight > window.innerHeight - 8;
      setPos({
        top: flip ? rect.top - menuHeight - 4 : rect.bottom + 4,
        left: Math.max(8, Math.min(rect.right - 190, window.innerWidth - 198)),
      });
    }
    setOpen(true);
  };

  /* Focus first item on open; close on outside interaction / Escape. */
  useEffect(() => {
    if (!open) return;
    itemRefs.current[0]?.focus({ preventScroll: true });
    const onDown = (event: MouseEvent): void => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    };
    /* Note: no scroll-close — focusing an item can scroll ancestors, which
       would instantly close a just-opened menu. The fixed position may
       drift from the trigger after a page scroll; outside-click closes. */
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const onMenuKeyDown = (event: React.KeyboardEvent): void => {
    const count = actions.length;
    const current = itemRefs.current.indexOf(
      document.activeElement as HTMLButtonElement,
    );
    if (event.key === "ArrowDown") {
      event.preventDefault();
      itemRefs.current[(current + 1) % count]?.focus({ preventScroll: true });
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      itemRefs.current[(current - 1 + count) % count]?.focus({ preventScroll: true });
    } else if (event.key === "Home") {
      event.preventDefault();
      itemRefs.current[0]?.focus({ preventScroll: true });
    } else if (event.key === "End") {
      event.preventDefault();
      itemRefs.current[count - 1]?.focus({ preventScroll: true });
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  };

  if (actions.length === 0) return null;

  return (
    <>
      <IconButton
        label={`More actions for container ${containerName}`}
        tooltip="More actions"
        size="sm"
        icon={<MoreHorizontal size={16} />}
        disabled={disabled}
        active={open}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid={`container-more-${containerName}`}
        // IconButton has no ref forwarding; capture the node from the event.
        onClick={(event) => {
          triggerRef.current = event.currentTarget;
          toggle();
        }}
      />
      {open &&
        pos &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={`Actions for container ${containerName}`}
            className="row-actions-menu"
            style={{ top: pos.top, left: pos.left }}
            onKeyDown={onMenuKeyDown}
          >
            {actions.map((action, index) => (
              <button
                key={action}
                ref={(el) => {
                  itemRefs.current[index] = el;
                }}
                type="button"
                role="menuitem"
                className="row-actions-menu__item"
                disabled={busyAction !== undefined}
                data-testid={`container-action-${action}-${containerName}`}
                onClick={() => {
                  setOpen(false);
                  onAction(action);
                }}
              >
                {busyAction === action
                  ? `${actionLabel(action)}…`
                  : actionLabel(action)}
              </button>
            ))}
          </div>,
          document.body,
        )}
    </>
  );
}
