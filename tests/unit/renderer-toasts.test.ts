import { describe, expect, it } from "vitest";
import {
  computeToastLiftPx,
  selectVisibleToastIds,
} from "../../src/renderer/src/lib/toasts";
import type { Toast } from "../../src/renderer/src/state/ui";

function toast(id: string, kind: Toast["kind"]): Toast {
  return { id, kind, title: id };
}

const successes = (n: number): Toast[] =>
  Array.from({ length: n }, (_, i) => toast(`ok-${i + 1}`, "success"));

describe("selectVisibleToastIds", () => {
  it("shows the three most recent of five success toasts", () => {
    const ids = selectVisibleToastIds(successes(5), 3);
    expect([...ids].sort()).toEqual(["ok-3", "ok-4", "ok-5"]);
  });

  it("expanding (all toasts) shows everything", () => {
    const all = successes(5);
    expect(selectVisibleToastIds(all, all.length).size).toBe(5);
  });

  it("never hides an error behind the collapse (errors take priority)", () => {
    const toasts = [toast("boom", "error"), ...successes(5)];
    const ids = selectVisibleToastIds(toasts, 3);
    expect(ids.has("boom")).toBe(true);
    expect(ids.size).toBe(3);
    // Remaining slots fill with the most recent successes.
    expect(ids.has("ok-5")).toBe(true);
    expect(ids.has("ok-4")).toBe(true);
  });

  it("keeps multiple errors visible ahead of successes", () => {
    const toasts = [...successes(4), toast("e1", "error"), toast("e2", "error")];
    const ids = selectVisibleToastIds(toasts, 3);
    expect(ids.has("e1")).toBe(true);
    expect(ids.has("e2")).toBe(true);
    expect(ids.size).toBe(3);
  });
});

describe("computeToastLiftPx", () => {
  const base = {
    innerWidth: 1440,
    innerHeight: 900,
    stackWidth: 360,
    primaryTop: 820,
    primaryLeft: 1200,
    primaryRight: 1360,
    primaryWidth: 160,
  };

  it("lifts the stack above a primary action in the bottom-right column", () => {
    // 900 - 820 + 12 - 42 = 50
    expect(computeToastLiftPx(base)).toBe(50);
  });

  it("does not lift when the primary action is horizontally clear", () => {
    expect(computeToastLiftPx({ ...base, primaryLeft: 100, primaryRight: 260 })).toBe(
      0,
    );
  });

  it("does not lift for a zero-size (hidden) primary action", () => {
    expect(computeToastLiftPx({ ...base, primaryWidth: 0 })).toBe(0);
  });

  it("falls back to a 360px stack width when unmeasured", () => {
    expect(computeToastLiftPx({ ...base, stackWidth: 0 })).toBe(50);
  });
});
