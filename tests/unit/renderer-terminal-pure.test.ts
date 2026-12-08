import { describe, expect, it, vi } from "vitest";
import {
  AckBatcher,
  adjustedFontSize,
  buildSequenceWithSticky,
  clampFontSize,
  collectPaneIds,
  controlCodeForChar,
  createLeaf,
  dedupeTitle,
  firstPaneId,
  focusAfterRemoval,
  hasPane,
  isMultilineText,
  neighborPaneId,
  removePaneFromLayout,
  setSplitRatio,
  splitLayoutPane,
  type LayoutNode,
} from "../../src/renderer/src/lib/terminal-pure";

function fakeScheduler() {
  const timers = new Map<number, () => void>();
  let seq = 0;
  return {
    setTimeoutFn: (fn: () => void) => {
      seq += 1;
      timers.set(seq, fn);
      return seq;
    },
    clearTimeoutFn: (handle: unknown) => {
      timers.delete(handle as number);
    },
    fireAll: () => {
      const fns = [...timers.values()];
      timers.clear();
      for (const fn of fns) fn();
    },
    pendingCount: () => timers.size,
  };
}

describe("AckBatcher", () => {
  it("flushes on the interval timer", () => {
    const sched = fakeScheduler();
    const flushed: number[] = [];
    const batcher = new AckBatcher((b) => flushed.push(b), {
      maxBytes: 1000,
      intervalMs: 50,
      setTimeoutFn: sched.setTimeoutFn,
      clearTimeoutFn: sched.clearTimeoutFn,
    });
    batcher.add(100);
    batcher.add(50);
    expect(flushed).toEqual([]);
    expect(batcher.pending).toBe(150);
    sched.fireAll();
    expect(flushed).toEqual([150]);
    expect(batcher.pending).toBe(0);
  });

  it("flushes immediately at the byte threshold and cancels the timer", () => {
    const sched = fakeScheduler();
    const flushed: number[] = [];
    const batcher = new AckBatcher((b) => flushed.push(b), {
      maxBytes: 256,
      intervalMs: 50,
      setTimeoutFn: sched.setTimeoutFn,
      clearTimeoutFn: sched.clearTimeoutFn,
    });
    batcher.add(100);
    batcher.add(200);
    expect(flushed).toEqual([300]);
    expect(sched.pendingCount()).toBe(0);
  });

  it("flush() is a no-op when empty and ignores non-positive adds", () => {
    const sched = fakeScheduler();
    const flushed: number[] = [];
    const batcher = new AckBatcher((b) => flushed.push(b), {
      setTimeoutFn: sched.setTimeoutFn,
      clearTimeoutFn: sched.clearTimeoutFn,
    });
    batcher.flush();
    batcher.add(0);
    batcher.add(-5);
    batcher.add(Number.NaN);
    expect(flushed).toEqual([]);
    expect(sched.pendingCount()).toBe(0);
  });

  it("dispose cancels the timer and drops pending bytes", () => {
    const sched = fakeScheduler();
    const flushed = vi.fn();
    const batcher = new AckBatcher(flushed, {
      setTimeoutFn: sched.setTimeoutFn,
      clearTimeoutFn: sched.clearTimeoutFn,
    });
    batcher.add(10);
    batcher.dispose();
    sched.fireAll();
    expect(flushed).not.toHaveBeenCalled();
    expect(batcher.pending).toBe(0);
    batcher.add(10);
    expect(sched.pendingCount()).toBe(0);
  });
});

describe("layout tree operations", () => {
  const single = createLeaf("a");

  it("splitLayoutPane puts the new pane second (right/down)", () => {
    const row = splitLayoutPane(single, "a", "row", "b");
    expect(row.type).toBe("split");
    if (row.type === "split") {
      expect(row.direction).toBe("row");
      expect(row.first).toEqual({ type: "leaf", paneId: "a" });
      expect(row.second).toEqual({ type: "leaf", paneId: "b" });
      expect(row.ratio).toBe(0.5);
    }
    expect(collectPaneIds(row)).toEqual(["a", "b"]);
    expect(firstPaneId(row)).toBe("a");
    expect(hasPane(row, "b")).toBe(true);
    expect(hasPane(row, "nope")).toBe(false);
  });

  it("nested splits collect in reading order", () => {
    const s1 = splitLayoutPane(single, "a", "row", "b");
    const s2 = splitLayoutPane(s1, "b", "col", "c");
    expect(collectPaneIds(s2)).toEqual(["a", "b", "c"]);
  });

  it("removePaneFromLayout collapses the parent split", () => {
    const s1 = splitLayoutPane(single, "a", "row", "b");
    const s2 = splitLayoutPane(s1, "b", "col", "c");
    const withoutB = removePaneFromLayout(s2, "b");
    expect(withoutB).not.toBeNull();
    expect(collectPaneIds(withoutB!)).toEqual(["a", "c"]);
    const withoutA = removePaneFromLayout(s2, "a");
    expect(collectPaneIds(withoutA!)).toEqual(["b", "c"]);
  });

  it("removing the only pane returns null; unknown pane is a no-op shape", () => {
    expect(removePaneFromLayout(single, "a")).toBeNull();
    expect(collectPaneIds(removePaneFromLayout(single, "zzz")!)).toEqual(["a"]);
  });

  it("setSplitRatio clamps and targets only the matching split", () => {
    const s1 = splitLayoutPane(single, "a", "row", "b");
    const s2 = splitLayoutPane(s1, "a", "col", "c");
    if (s2.type !== "split" || s2.first.type !== "split") throw new Error("shape");
    const innerId = s2.first.id;
    const updated = setSplitRatio(s2, innerId, 5);
    if (updated.type !== "split" || updated.first.type !== "split")
      throw new Error("shape");
    expect(updated.first.ratio).toBe(0.85);
    expect(updated.ratio).toBe(0.5);
    const low = setSplitRatio(s2, innerId, -1);
    if (low.type !== "split" || low.first.type !== "split") throw new Error("shape");
    expect(low.first.ratio).toBe(0.15);
  });

  it("neighborPaneId resolves directions by geometry", () => {
    // a | b, with b over c.
    const s1 = splitLayoutPane(single, "a", "row", "b");
    const s2 = splitLayoutPane(s1, "b", "col", "c");
    expect(neighborPaneId(s2, "a", "right")).toBe("b");
    expect(neighborPaneId(s2, "b", "left")).toBe("a");
    expect(neighborPaneId(s2, "b", "down")).toBe("c");
    expect(neighborPaneId(s2, "c", "up")).toBe("b");
    expect(neighborPaneId(s2, "c", "left")).toBe("a");
    expect(neighborPaneId(s2, "a", "left")).toBeNull();
    expect(neighborPaneId(s2, "a", "down")).toBeNull();
    expect(neighborPaneId(s2, "missing", "right")).toBeNull();
  });

  it("focusAfterRemoval picks the next pane, then the previous", () => {
    const s1 = splitLayoutPane(single, "a", "row", "b");
    const s2 = splitLayoutPane(s1, "b", "row", "c");
    expect(focusAfterRemoval(s2, "a")).toBe("b");
    expect(focusAfterRemoval(s2, "b")).toBe("c");
    expect(focusAfterRemoval(s2, "c")).toBe("b");
    expect(focusAfterRemoval(single, "a")).toBeNull();
  });

  it("operations do not mutate the input tree", () => {
    const s1 = splitLayoutPane(single, "a", "row", "b");
    const snapshot: LayoutNode = JSON.parse(JSON.stringify(s1)) as LayoutNode;
    splitLayoutPane(s1, "a", "col", "z");
    removePaneFromLayout(s1, "b");
    expect(s1).toEqual(snapshot);
  });
});

describe("dedupeTitle", () => {
  it("first title is the bare server name, duplicates get counters", () => {
    expect(dedupeTitle("edge-01", [])).toBe("edge-01");
    expect(dedupeTitle("edge-01", ["edge-01"])).toBe("edge-01 (2)");
    expect(dedupeTitle("edge-01", ["edge-01", "edge-01 (2)"])).toBe("edge-01 (3)");
    expect(dedupeTitle("edge-01", ["edge-01 (2)"])).toBe("edge-01");
    expect(dedupeTitle("  ", [])).toBe("Terminal");
  });
});

describe("sticky modifiers", () => {
  it("no modifiers passes data through", () => {
    expect(buildSequenceWithSticky("c", { ctrl: false, alt: false })).toBe("c");
    expect(buildSequenceWithSticky("\x1b[A", { ctrl: false, alt: false })).toBe(
      "\x1b[A",
    );
  });

  it("ctrl maps single characters to control codes", () => {
    expect(buildSequenceWithSticky("c", { ctrl: true, alt: false })).toBe("\x03");
    expect(buildSequenceWithSticky("C", { ctrl: true, alt: false })).toBe("\x03");
    expect(buildSequenceWithSticky("z", { ctrl: true, alt: false })).toBe("\x1a");
    expect(buildSequenceWithSticky("[", { ctrl: true, alt: false })).toBe("\x1b");
    expect(buildSequenceWithSticky("?", { ctrl: true, alt: false })).toBe("\x7f");
    expect(controlCodeForChar("1")).toBeUndefined();
  });

  it("ctrl leaves escape sequences and multi-char input unchanged", () => {
    expect(buildSequenceWithSticky("\x1b[A", { ctrl: true, alt: false })).toBe(
      "\x1b[A",
    );
    expect(buildSequenceWithSticky("hello", { ctrl: true, alt: false })).toBe("hello");
    // Already a control char (e.g. quick-key Ctrl+C sequence).
    expect(buildSequenceWithSticky("\x03", { ctrl: true, alt: false })).toBe("\x03");
  });

  it("alt prefixes ESC to characters and sequences", () => {
    expect(buildSequenceWithSticky("b", { ctrl: false, alt: true })).toBe("\x1bb");
    expect(buildSequenceWithSticky("\x1b[A", { ctrl: false, alt: true })).toBe(
      "\x1b\x1b[A",
    );
  });

  it("ctrl+alt combine: control code with ESC prefix", () => {
    expect(buildSequenceWithSticky("c", { ctrl: true, alt: true })).toBe("\x1b\x03");
  });
});

describe("paste + font helpers", () => {
  it("isMultilineText detects LF and CR", () => {
    expect(isMultilineText("one\ntwo")).toBe(true);
    expect(isMultilineText("one\rtwo")).toBe(true);
    expect(isMultilineText("one line")).toBe(false);
    expect(isMultilineText("trailing\n")).toBe(true);
  });

  it("font size clamps to 6..40", () => {
    expect(clampFontSize(14)).toBe(14);
    expect(clampFontSize(4)).toBe(6);
    expect(clampFontSize(99)).toBe(40);
    expect(adjustedFontSize(40, 1)).toBe(40);
    expect(adjustedFontSize(6, -1)).toBe(6);
    expect(adjustedFontSize(14, 2)).toBe(16);
  });
});
