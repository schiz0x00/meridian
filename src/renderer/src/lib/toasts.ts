import type { Toast } from "../state/ui";

/**
 * Toast stack maths (T11b R1), pure and unit-testable.
 *
 * Visible slots prioritise errors: the most recent errors always show;
 * remaining slots fill with the most recent non-error toasts. An error
 * is therefore never among the collapsed hidden ones unless more
 * errors exist than slots (degenerate flood).
 */
export function selectVisibleToastIds(
  toasts: Toast[],
  maxVisible: number,
): Set<string> {
  const ids = new Set<string>();
  if (toasts.length <= maxVisible) {
    for (const t of toasts) ids.add(t.id);
    return ids;
  }
  const errors = toasts.filter((t) => t.kind === "error");
  for (const t of errors.slice(-maxVisible)) ids.add(t.id);
  const remaining = maxVisible - Math.min(errors.length, maxVisible);
  if (remaining > 0) {
    for (const t of toasts.filter((t) => t.kind !== "error").slice(-remaining)) {
      ids.add(t.id);
    }
  }
  return ids;
}

export interface ToastLiftInput {
  innerWidth: number;
  innerHeight: number;
  /** measured stack width; falls back to 360 when unmeasured */
  stackWidth: number;
  primaryTop: number;
  primaryLeft: number;
  primaryRight: number;
  primaryWidth: number;
}

/**
 * Extra `bottom` offset (px) so the bottom-right toast stack never
 * intersects a primary-action element. The base CSS bottom is
 * statusbar(26) + 16 = 42px; lifting by this amount puts the stack's
 * bottom edge 12px above the primary action's top. Returns 0 when the
 * primary action does not horizontally intersect the stack's column.
 */
export function computeToastLiftPx(input: ToastLiftInput): number {
  const stackW = input.stackWidth > 0 ? input.stackWidth : 360;
  const overlapsX =
    input.primaryWidth > 0 &&
    input.primaryRight > input.innerWidth - stackW - 16 &&
    input.primaryLeft < input.innerWidth - 8;
  if (!overlapsX) return 0;
  const needed = input.innerHeight - input.primaryTop + 12 - 42;
  return Math.max(0, Math.round(needed));
}
