import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { ChevronDown, ChevronUp, ChevronsUpDown } from "lucide-react";
import { cn } from "../../lib/cn";
import { Skeleton } from "./Skeleton";

export type SortDirection = "asc" | "desc";

export interface Column<T> {
  /** unique key */
  key: string;
  header: ReactNode;
  /** cell renderer */
  render?: (row: T) => ReactNode;
  /** value accessor for sorting */
  sortValue?: (row: T) => string | number | null | undefined;
  /** enable sorting on this column */
  sortable?: boolean;
  /** right-align numeric + mono */
  numeric?: boolean;
  /** CSS width */
  width?: string;
  /** hide on narrow screens */
  secondary?: boolean;
  className?: string;
}

export interface DataTableProps<T> {
  columns: Column<T>[];
  rows: T[];
  /** stable row id */
  rowKey: (row: T) => string;
  onRowClick?: (row: T) => void;
  /** accessible caption */
  caption?: string;
  /** loading skeleton */
  loading?: boolean;
  /** shown when rows empty */
  empty?: ReactNode;
  /** initial sort */
  initialSort?: { key: string; direction: SortDirection };
  /** selected row key */
  selectedKey?: string | null;
  className?: string;
  /** per-row class */
  rowClassName?: (row: T) => string;
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  onRowClick,
  caption,
  loading,
  empty,
  initialSort,
  selectedKey,
  className,
  rowClassName,
}: DataTableProps<T>) {
  const [sort, setSort] = useState<{ key: string; direction: SortDirection } | null>(
    initialSort ?? null,
  );

  const sortedRows = useMemo(() => {
    if (!sort) return rows;
    const col = columns.find((c) => c.key === sort.key);
    if (!col?.sortValue) return rows;
    const accessor = col.sortValue;
    const dir = sort.direction === "asc" ? 1 : -1;
    return [...rows].sort((a, b) => {
      const av = accessor(a);
      const bv = accessor(b);
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
      return String(av).localeCompare(String(bv)) * dir;
    });
  }, [rows, sort, columns]);

  const toggleSort = (key: string): void => {
    setSort((prev) => {
      if (!prev || prev.key !== key) return { key, direction: "asc" };
      if (prev.direction === "asc") return { key, direction: "desc" };
      return null;
    });
  };

  if (loading) {
    return (
      <div className={cn("data-table-wrap", className)}>
        <table className="data-table">
          <tbody>
            {Array.from({ length: 5 }).map((_, i) => (
              <tr key={i}>
                {columns.map((c) => (
                  <td key={c.key}>
                    <Skeleton width="80%" height={14} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div className={cn("data-table-wrap", className)}>
      <table className="data-table">
        {caption && <caption className="sr-only">{caption}</caption>}
        <thead>
          <tr>
            {columns.map((col) => {
              const active = sort?.key === col.key;
              return (
                <th
                  key={col.key}
                  scope="col"
                  style={col.width ? { width: col.width } : undefined}
                  className={cn(
                    col.numeric && "data-table__num",
                    col.secondary && "data-table__secondary",
                    col.className,
                  )}
                  aria-sort={
                    active
                      ? sort?.direction === "asc"
                        ? "ascending"
                        : "descending"
                      : "none"
                  }
                >
                  {col.sortable ? (
                    <button
                      type="button"
                      className="data-table__sort"
                      onClick={() => toggleSort(col.key)}
                    >
                      {col.header}
                      {active ? (
                        sort?.direction === "asc" ? (
                          <ChevronUp size={12} aria-hidden="true" />
                        ) : (
                          <ChevronDown size={12} aria-hidden="true" />
                        )
                      ) : (
                        <ChevronsUpDown
                          size={12}
                          aria-hidden="true"
                          className="data-table__sort-idle"
                        />
                      )}
                    </button>
                  ) : (
                    col.header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {sortedRows.length === 0 ? (
            <tr className="data-table__empty-row">
              <td colSpan={columns.length}>{empty ?? "No data"}</td>
            </tr>
          ) : (
            sortedRows.map((row) => {
              const key = rowKey(row);
              return (
                <tr
                  key={key}
                  className={cn(
                    onRowClick && "data-table__row--clickable",
                    selectedKey === key && "data-table__row--selected",
                    rowClassName?.(row),
                  )}
                  onClick={
                    onRowClick
                      ? (event) => {
                          // Row-level actions (buttons, links, fields) must not
                          // also trigger the row's primary action.
                          const target = event.target;
                          if (
                            target instanceof Element &&
                            target.closest("button, a, input, select, textarea")
                          ) {
                            return;
                          }
                          onRowClick(row);
                        }
                      : undefined
                  }
                  tabIndex={onRowClick ? 0 : undefined}
                  onKeyDown={
                    onRowClick
                      ? (e) => {
                          const target = e.target;
                          if (
                            target instanceof Element &&
                            target.closest("button, a, input, select, textarea")
                          ) {
                            return;
                          }
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onRowClick(row);
                          }
                        }
                      : undefined
                  }
                >
                  {columns.map((col) => (
                    <td
                      key={col.key}
                      className={cn(
                        col.numeric && "data-table__num",
                        col.secondary && "data-table__secondary",
                        col.className,
                      )}
                    >
                      {col.render ? col.render(row) : null}
                    </td>
                  ))}
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}
