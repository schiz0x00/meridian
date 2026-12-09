import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Search } from "lucide-react";
import { cn } from "../../lib/cn";
import { useFocusTrap } from "../../lib/hooks";

export interface SelectOption {
  value: string;
  label: string;
  /** secondary text */
  description?: string;
  disabled?: boolean;
}

export interface SelectProps {
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
  /** Accessible label. */
  label: string;
  placeholder?: string;
  disabled?: boolean;
  /** Show a search box when options exceed this count. Default 8. */
  searchThreshold?: number;
  className?: string;
  id?: string;
  /** hide label visually */
  hideLabel?: boolean;
  /** stable test hook on the root element */
  testId?: string;
}

export function Select({
  value,
  onChange,
  options,
  label,
  placeholder = "Select…",
  disabled,
  searchThreshold = 8,
  className,
  id,
  hideLabel,
  testId,
}: SelectProps) {
  const autoId = useId();
  const triggerId = id ?? autoId;
  const listId = `${triggerId}-listbox`;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const selected = options.find((o) => o.value === value);
  const showSearch = options.length > searchThreshold;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (o) =>
        o.label.toLowerCase().includes(q) ||
        (o.description ?? "").toLowerCase().includes(q) ||
        o.value.toLowerCase().includes(q),
    );
  }, [options, query]);

  useFocusTrap(popoverRef, open);

  // Close on outside click.
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // Focus search when opening.
  useEffect(() => {
    if (open && showSearch) searchRef.current?.focus();
  }, [open, showSearch]);

  const closeListbox = (restoreFocus: boolean): void => {
    setOpen(false);
    setQuery("");
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  };

  const commit = (opt: SelectOption): void => {
    if (opt.disabled) return;
    onChange(opt.value);
    closeListbox(true);
  };

  const onKeyDown = (event: React.KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeListbox(true);
      return;
    }
    if (!open) {
      if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown") {
        event.preventDefault();
        setOpen(true);
      }
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((i) => Math.min(i + 1, filtered.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((i) => Math.max(i - 1, 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const opt = filtered[activeIndex];
      if (opt) commit(opt);
    } else if (event.key === "Tab") {
      setOpen(false);
    }
  };

  return (
    <div
      className={cn("select", open && "select--open", className)}
      ref={rootRef}
      data-testid={testId}
    >
      <label
        className={cn("select__label", hideLabel && "sr-only")}
        htmlFor={triggerId}
      >
        {label}
      </label>
      <button
        type="button"
        ref={triggerRef}
        id={triggerId}
        className="select__trigger"
        disabled={disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => {
          setOpen((o) => !o);
          setActiveIndex(0);
        }}
        onKeyDown={onKeyDown}
      >
        <span
          className={cn("select__value", !selected && "select__value--placeholder")}
        >
          {selected?.label ?? placeholder}
        </span>
        <ChevronDown size={14} className="select__chevron" aria-hidden="true" />
      </button>

      {open && (
        <div
          ref={popoverRef}
          className="select__popover"
          role="dialog"
          aria-label={label}
          onKeyDown={onKeyDown}
        >
          {showSearch && (
            <div className="select__search">
              <Search size={13} aria-hidden="true" />
              <input
                ref={searchRef}
                type="text"
                className="select__search-input"
                placeholder="Search…"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActiveIndex(0);
                }}
                aria-label="Search options"
              />
            </div>
          )}
          <ul className="select__list" role="listbox" id={listId} aria-label={label}>
            {filtered.length === 0 && (
              <li className="select__empty" role="presentation">
                No matches
              </li>
            )}
            {filtered.map((opt, i) => (
              <li key={opt.value} role="presentation">
                <button
                  type="button"
                  role="option"
                  aria-selected={opt.value === value}
                  aria-disabled={opt.disabled || undefined}
                  className={cn(
                    "select__option",
                    i === activeIndex && "select__option--active",
                    opt.value === value && "select__option--selected",
                    opt.disabled && "select__option--disabled",
                  )}
                  onMouseEnter={() => setActiveIndex(i)}
                  onClick={() => commit(opt)}
                >
                  <span className="select__option-label">{opt.label}</span>
                  {opt.description && (
                    <span className="select__option-desc">{opt.description}</span>
                  )}
                  {opt.value === value && <Check size={13} aria-hidden="true" />}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
