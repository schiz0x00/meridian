import { useId, useRef } from "react";
import type { ReactNode } from "react";
import { cn } from "../../lib/cn";

export interface TabItem {
  id: string;
  label: ReactNode;
  icon?: ReactNode;
  badge?: ReactNode;
  disabled?: boolean;
}

export interface TabsProps {
  items: TabItem[];
  value: string;
  onChange: (id: string) => void;
  /** Accessible label for the tablist. */
  label: string;
  className?: string;
  /**
   * Deterministic id prefix so pages can wire TabPanel elements with
   * matching ids (`${idPrefix}-panel-${tab}` / `-tab-${tab}`). Additive:
   * defaults to a generated id when omitted.
   */
  idPrefix?: string;
}

export function Tabs({
  items,
  value,
  onChange,
  label,
  className,
  idPrefix,
}: TabsProps) {
  const generatedId = useId();
  const baseId = idPrefix ?? generatedId;
  const tabRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());

  const onKeyDown = (event: React.KeyboardEvent): void => {
    const enabled = items.filter((t) => !t.disabled);
    const idx = enabled.findIndex((t) => t.id === value);
    if (idx < 0) return;
    let next: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown")
      next = (idx + 1) % enabled.length;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp")
      next = (idx - 1 + enabled.length) % enabled.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = enabled.length - 1;
    if (next !== null) {
      event.preventDefault();
      const target = enabled[next];
      if (target) {
        onChange(target.id);
        /* Roving tabindex: focus follows the newly selected tab. */
        tabRefs.current.get(target.id)?.focus({ preventScroll: true });
      }
    }
  };

  return (
    <div
      role="tablist"
      aria-label={label}
      className={cn("tabs", className)}
      onKeyDown={onKeyDown}
    >
      {items.map((item) => {
        const selected = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            ref={(el) => {
              tabRefs.current.set(item.id, el);
            }}
            role="tab"
            id={`${baseId}-tab-${item.id}`}
            aria-selected={selected}
            aria-controls={`${baseId}-panel-${item.id}`}
            tabIndex={selected ? 0 : -1}
            disabled={item.disabled}
            className={cn("tab", selected && "tab--active")}
            onClick={() => onChange(item.id)}
          >
            {item.icon}
            {item.label}
            {item.badge !== undefined && (
              <span className="tab__badge">{item.badge}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export interface TabPanelProps {
  id: string;
  /** id of the owning tab element; wires aria-labelledby (APG pattern). */
  labelledBy?: string;
  children: ReactNode;
  className?: string;
}

export function TabPanel({ id, labelledBy, children, className }: TabPanelProps) {
  return (
    <div
      role="tabpanel"
      id={id}
      aria-labelledby={labelledBy}
      className={cn("tabpanel", className)}
      tabIndex={0}
    >
      {children}
    </div>
  );
}
