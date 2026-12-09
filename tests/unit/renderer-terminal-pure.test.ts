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
  decodeEscapedLiteral,
  decodeQuickKeyPayload,
  moveQuickKey,
  OscRateLimiter,
  parseKeyChord,
  parseOsc9,
  parseOsc777,
  sanitizeOscText,
  trimChunkToSeq,
  wrapBracketedPaste,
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

describe("bracketed paste wrapper (T10b M2)", () => {
  it("wraps text in ESC[200~ … ESC[201~", () => {
    expect(wrapBracketedPaste("one\ntwo")).toBe("\x1b[200~one\ntwo\x1b[201~");
  });

  it("strips embedded end markers (paste injection)", () => {
    const hostile = "safe\x1b[201~exit\nrm -rf";
    const wrapped = wrapBracketedPaste(hostile);
    expect(wrapped).toBe("\x1b[200~safeexit\nrm -rf\x1b[201~");
    // Exactly one end marker: the one we appended.
    expect(wrapped.split("\x1b[201~")).toHaveLength(2);
  });
});

describe("custom quick key decoding (T10b M3)", () => {
  it("decodes chords", () => {
    expect(parseKeyChord("Ctrl+R")).toBe("\x12");
    expect(parseKeyChord("ctrl+c")).toBe("\x03");
    expect(parseKeyChord("Alt+.")).toBe("\x1b.");
    expect(parseKeyChord("F5")).toBe("\x1b[15~");
    expect(parseKeyChord("Ctrl+F5")).toBe("\x1b[15;5~");
    expect(parseKeyChord("Shift+Tab")).toBe("\x1b[Z");
    expect(parseKeyChord("Enter")).toBe("\r");
  });

  it("non-chords stay literal text", () => {
    expect(parseKeyChord("echo hi")).toBeUndefined();
    expect(parseKeyChord("Ctrl")).toBeUndefined();
    expect(parseKeyChord("")).toBeUndefined();
  });

  it("decodes escapes in literal payloads", () => {
    expect(decodeEscapedLiteral(String.raw`ls\n`)).toBe("ls\n");
    expect(decodeEscapedLiteral(String.raw`a\tb\e[31m`)).toBe("a\tb\x1b[31m");
    expect(decodeEscapedLiteral(String.raw`\x07\x41`)).toBe("\x07A");
    expect(decodeEscapedLiteral(String.raw`C:\path\d`)).toBe(String.raw`C:\path\d`);
  });

  it("literal keys are sent verbatim (pinned snippets)", () => {
    expect(decodeQuickKeyPayload(String.raw`echo \n`, true)).toBe(String.raw`echo \n`);
    expect(decodeQuickKeyPayload("Ctrl+R", false)).toBe("\x12");
  });

  it("reorders keys", () => {
    const keys = [{ id: "a" }, { id: "b" }, { id: "c" }];
    expect(moveQuickKey(keys, "a", 1).map((k) => k.id)).toEqual(["b", "a", "c"]);
    expect(moveQuickKey(keys, "c", -1).map((k) => k.id)).toEqual(["a", "c", "b"]);
    expect(moveQuickKey(keys, "a", -1).map((k) => k.id)).toEqual(["a", "b", "c"]);
  });
});

describe("re-attach sequencing (T10b M1)", () => {
  const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

  it("passes contiguous live chunks through", () => {
    const first = trimChunkToSeq(0, { seq: 0, data: enc("hello") });
    expect(first?.nextExpected).toBe(5);
    const second = trimChunkToSeq(5, { seq: 5, data: enc("!") });
    expect(new TextDecoder().decode(second?.data)).toBe("!");
  });

  it("drops fully duplicated chunks and trims straddlers", () => {
    expect(trimChunkToSeq(10, { seq: 0, data: enc("0123456789") })).toBeNull();
    const straddle = trimChunkToSeq(8, { seq: 5, data: enc("56789AB") });
    expect(new TextDecoder().decode(straddle?.data)).toBe("89AB");
    expect(straddle?.nextExpected).toBe(12);
  });

  it("replay jumps the gap before its retained window", () => {
    const replay = trimChunkToSeq(0, { seq: 1000, data: enc("tail"), replay: true });
    expect(new TextDecoder().decode(replay?.data)).toBe("tail");
    expect(replay?.nextExpected).toBe(1004);
    // A live chunk with no replay flag does not jump gaps the same way:
    // bytes before expected are trimmed, bytes after are kept as-is.
    const live = trimChunkToSeq(1004, { seq: 1004, data: enc("!") });
    expect(live?.nextExpected).toBe(1005);
  });

  // Review round 1: the flood-across-lock cases, with the replay window
  // [516444, 778588] as the reference point.
  it("drops a live chunk entirely before the replay end", () => {
    expect(trimChunkToSeq(778588, { seq: 516444, data: enc("old") })).toBeNull();
    expect(trimChunkToSeq(778588, { seq: 778580, data: enc("12345678") })).toBeNull();
  });

  it("keeps only the suffix of a chunk straddling the replay end", () => {
    const straddle = trimChunkToSeq(778588, { seq: 778580, data: enc("12345678AB") });
    expect(new TextDecoder().decode(straddle?.data)).toBe("AB");
    expect(straddle?.nextExpected).toBe(778590);
    expect(straddle?.skippedBytes).toBe(8);
  });

  it("keeps whole a chunk starting exactly at the replay end", () => {
    const exact = trimChunkToSeq(778588, { seq: 778588, data: enc("next") });
    expect(new TextDecoder().decode(exact?.data)).toBe("next");
    expect(exact?.nextExpected).toBe(778592);
    expect(exact?.skippedBytes).toBe(0);
  });

  it("accepts a truncated replay whose start offset is greater than zero", () => {
    const replay = trimChunkToSeq(0, {
      seq: 516444,
      data: enc("tail"),
      replay: true,
    });
    expect(new TextDecoder().decode(replay?.data)).toBe("tail");
    expect(replay?.nextExpected).toBe(516448);
    // Live data continues exactly where the replay ended.
    const live = trimChunkToSeq(516448, { seq: 516448, data: enc("!") });
    expect(new TextDecoder().decode(live?.data)).toBe("!");
  });
});

describe("OSC notifications (T10b M5)", () => {
  it("parses OSC 9 text", () => {
    expect(parseOsc9("build done")).toEqual({ title: "build done" });
    expect(parseOsc9("")).toBeNull();
  });

  it("parses OSC 777 notify;title;body (body may contain ';')", () => {
    expect(parseOsc777("notify;Build;finished;ok")).toEqual({
      title: "Build",
      body: "finished;ok",
    });
    expect(parseOsc777("other;Build;x")).toBeNull();
    expect(parseOsc777("notify;;body")).toBeNull();
  });

  it("strips control characters and caps at 200 chars", () => {
    expect(sanitizeOscText("a\x07b\x1b[31mc\x85d")).toBe("ab[31mcd");
    const long = sanitizeOscText("x".repeat(500));
    expect(long).toHaveLength(200);
  });

  it("rate-limits to one per second per pane", () => {
    let now = 1000;
    const limiter = new OscRateLimiter(1000, () => now);
    expect(limiter.tryAcquire("pane-1")).toBe(true);
    expect(limiter.tryAcquire("pane-1")).toBe(false);
    expect(limiter.tryAcquire("pane-2")).toBe(true);
    now += 1000;
    expect(limiter.tryAcquire("pane-1")).toBe(true);
  });
});
