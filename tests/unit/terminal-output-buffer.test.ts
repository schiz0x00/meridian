import { describe, expect, it } from "vitest";
import {
  TerminalOutputBuffer,
  type OutputBufferTimers,
} from "../../src/main/terminal/output-buffer";

/** Deterministic fake timers: scheduled callbacks only run when told to. */
class FakeTimers implements OutputBufferTimers {
  private nextId = 1;
  private readonly pending = new Map<number, { fn: () => void; ms: number }>();
  readonly delays: number[] = [];

  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.pending.set(id, { fn, ms });
    this.delays.push(ms);
    return id;
  };

  clearTimeout = (handle: unknown): void => {
    if (typeof handle === "number") this.pending.delete(handle);
  };

  get pendingCount(): number {
    return this.pending.size;
  }

  /** Run all currently pending timers (snapshot; new ones stay pending). */
  runAll(): void {
    const due = [...this.pending.values()];
    this.pending.clear();
    for (const { fn } of due) fn();
  }
}

function collector() {
  const flushes: Uint8Array[] = [];
  const onFlush = (bytes: Uint8Array): void => {
    flushes.push(Uint8Array.from(bytes));
  };
  const text = (): string =>
    flushes.map((f) => Buffer.from(f).toString("utf8")).join("");
  return { flushes, onFlush, text };
}

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

describe("TerminalOutputBuffer coalescing", () => {
  it("coalesces chunks pushed within the interval into one flush", () => {
    const timers = new FakeTimers();
    const { flushes, onFlush, text } = collector();
    const buffer = new TerminalOutputBuffer(onFlush, { timers });

    buffer.push(enc("ab"));
    buffer.push(enc("cd"));
    buffer.push(enc("ef"));

    expect(flushes).toHaveLength(0);
    expect(timers.pendingCount).toBe(1);
    expect(timers.delays).toEqual([8]);

    timers.runAll();
    expect(flushes).toHaveLength(1);
    expect(text()).toBe("abcdef");
    expect(timers.pendingCount).toBe(0);
  });

  it("flushes on the time-based timer using the configured interval", () => {
    const timers = new FakeTimers();
    const { flushes, onFlush, text } = collector();
    const buffer = new TerminalOutputBuffer(onFlush, {
      timers,
      flushIntervalMs: 25,
    });

    buffer.push(enc("hello"));
    expect(timers.delays).toEqual([25]);
    expect(flushes).toHaveLength(0);

    timers.runAll();
    expect(text()).toBe("hello");
  });

  it("schedules only one timer for many pushes before a flush", () => {
    const timers = new FakeTimers();
    const { onFlush } = collector();
    const buffer = new TerminalOutputBuffer(onFlush, { timers });

    for (let i = 0; i < 10; i++) buffer.push(enc("x"));
    expect(timers.pendingCount).toBe(1);
    expect(timers.delays).toHaveLength(1);
  });

  it("flushes immediately at the size threshold and cancels the timer", () => {
    const timers = new FakeTimers();
    const { flushes, onFlush, text } = collector();
    const buffer = new TerminalOutputBuffer(onFlush, {
      timers,
      maxBytes: 4,
    });

    buffer.push(enc("ab"));
    expect(flushes).toHaveLength(0);
    buffer.push(enc("cd")); // reaches 4 bytes -> immediate flush
    expect(flushes).toHaveLength(1);
    expect(text()).toBe("abcd");
    expect(timers.pendingCount).toBe(0);

    // A single oversized chunk also flushes immediately, whole.
    buffer.push(enc("12345"));
    expect(flushes).toHaveLength(2);
    expect(text()).toBe("abcd12345");
  });

  it("preserves order across multiple flushes", () => {
    const timers = new FakeTimers();
    const { flushes, onFlush, text } = collector();
    const buffer = new TerminalOutputBuffer(onFlush, { timers, maxBytes: 3 });

    buffer.push(enc("1"));
    buffer.push(enc("2"));
    buffer.flush();
    buffer.push(enc("3"));
    timers.runAll();
    buffer.push(enc("45"));
    buffer.push(enc("6")); // size flush: "456" (3 bytes buffered -> flush)
    buffer.push(enc("7"));
    buffer.dispose();

    expect(text()).toBe("1234567");
    expect(flushes.map((f) => Buffer.from(f).toString("utf8"))).toEqual([
      "12",
      "3",
      "456",
      "7",
    ]);
  });

  it("preserves raw binary bytes exactly", () => {
    const timers = new FakeTimers();
    const { flushes, onFlush } = collector();
    const buffer = new TerminalOutputBuffer(onFlush, { timers });

    buffer.push(new Uint8Array([0x00, 0xff, 0x1b, 0x5b]));
    buffer.push(new Uint8Array([0x41, 0x00]));
    buffer.flush();

    expect(flushes).toHaveLength(1);
    expect([...flushes[0]!]).toEqual([0x00, 0xff, 0x1b, 0x5b, 0x41, 0x00]);
  });

  it("manual flush cancels the pending timer and emits nothing when empty", () => {
    const timers = new FakeTimers();
    const { flushes, onFlush } = collector();
    const buffer = new TerminalOutputBuffer(onFlush, { timers });

    buffer.flush();
    expect(flushes).toHaveLength(0);

    buffer.push(enc("data"));
    buffer.flush();
    expect(flushes).toHaveLength(1);
    expect(timers.pendingCount).toBe(0);

    // The cancelled timer must not produce a second (empty) flush.
    timers.runAll();
    expect(flushes).toHaveLength(1);
    buffer.flush();
    expect(flushes).toHaveLength(1);
  });
});

describe("TerminalOutputBuffer dispose", () => {
  it("flushes buffered bytes on dispose and cancels the timer", () => {
    const timers = new FakeTimers();
    const { flushes, onFlush, text } = collector();
    const buffer = new TerminalOutputBuffer(onFlush, { timers });

    buffer.push(enc("tail"));
    expect(flushes).toHaveLength(0);
    buffer.dispose();

    expect(text()).toBe("tail");
    expect(timers.pendingCount).toBe(0);
    expect(buffer.isDisposed).toBe(true);
  });

  it("never flushes after dispose: pushes and timers are ignored", () => {
    const timers = new FakeTimers();
    const { flushes, onFlush, text } = collector();
    const buffer = new TerminalOutputBuffer(onFlush, { timers });

    buffer.push(enc("before"));
    buffer.dispose();
    expect(text()).toBe("before");

    buffer.push(enc("after"));
    buffer.flush();
    timers.runAll();
    buffer.dispose(); // idempotent

    expect(flushes).toHaveLength(1);
    expect(text()).toBe("before");
    expect(timers.pendingCount).toBe(0);
    expect(buffer.bufferedByteCount).toBe(0);
  });

  it("dispose with nothing buffered emits nothing", () => {
    const timers = new FakeTimers();
    const { flushes, onFlush } = collector();
    const buffer = new TerminalOutputBuffer(onFlush, { timers });

    buffer.dispose();
    expect(flushes).toHaveLength(0);
  });
});
