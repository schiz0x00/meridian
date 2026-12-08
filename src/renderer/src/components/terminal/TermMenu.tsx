import { useEffect, useRef } from "react";
import type { ReactNode } from "react";

export interface TermMenuItem {
  label: ReactNode;
  testId?: string;
  disabled?: boolean;
  onSelect: () => void;
}

export interface TermMenuProps {
  x: number;
  y: number;
  /** accessible label for the menu */
  label: string;
  testId?: string;
  items: TermMenuItem[];
  /** Close without restoring focus (outside click, window blur, Tab). */
  onClose: () => void;
  /** Called after activation / Escape, before/at close, to restore focus. */
  onReturnFocus?: () => void;
}

/**
 * Shared right-click / overflow menu: role=menu/menuitem, Arrow/Home/End
 * navigation, Escape closes and returns focus to the opener, Enter/Space
 * activate the focused item (native button behaviour), outside click and
 * window blur close it.
 */
export function TermMenu({
  x,
  y,
  label,
  testId,
  items,
  onClose,
  onReturnFocus,
}: TermMenuProps) {
  const menuRef = useRef<HTMLDivElement | null>(null);

  const close = (restoreFocus: boolean): void => {
    onClose();
    if (restoreFocus) onReturnFocus?.();
  };

  // Focus the first enabled item on open; close on window blur.
  useEffect(() => {
    const first = menuRef.current?.querySelector<HTMLButtonElement>(
      "button[data-menu-item]:not([disabled])",
    );
    first?.focus();
    const onBlur = (): void => onClose();
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
    // Mount-only: the menu is unmounted on close.
  }, [onClose]);

  const enabledItems = (): HTMLButtonElement[] =>
    Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        "button[data-menu-item]:not([disabled])",
      ) ?? [],
    );

  const onKeyDown = (e: React.KeyboardEvent): void => {
    const list = enabledItems();
    if (list.length === 0) return;
    const active = document.activeElement as HTMLElement | null;
    const index = list.indexOf(active as HTMLButtonElement);
    switch (e.key) {
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        close(true);
        break;
      case "ArrowDown":
        e.preventDefault();
        list[(index + 1) % list.length]?.focus();
        break;
      case "ArrowUp":
        e.preventDefault();
        list[(index - 1 + list.length) % list.length]?.focus();
        break;
      case "Home":
        e.preventDefault();
        list[0]?.focus();
        break;
      case "End":
        e.preventDefault();
        list[list.length - 1]?.focus();
        break;
      case "Tab":
        // Let focus leave naturally; just close the menu.
        onClose();
        break;
      default:
        break;
    }
  };

  return (
    <>
      <div
        className="term-context-backdrop"
        onMouseDown={() => onClose()}
        onContextMenu={(e) => {
          e.preventDefault();
          onClose();
        }}
      />
      <div
        ref={menuRef}
        className="term-context-menu"
        role="menu"
        aria-label={label}
        data-testid={testId}
        style={{ left: x, top: y }}
        onKeyDown={onKeyDown}
      >
        {items.map((item, i) => (
          <button
            key={i}
            type="button"
            role="menuitem"
            data-menu-item=""
            data-testid={item.testId}
            disabled={item.disabled}
            onClick={() => {
              item.onSelect();
              close(true);
            }}
          >
            {item.label}
          </button>
        ))}
      </div>
    </>
  );
}
