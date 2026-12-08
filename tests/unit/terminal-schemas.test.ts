import { describe, expect, it } from "vitest";
import {
  TERMINAL_MAX_WRITE_CHARS,
  terminalAckSchema,
  terminalCloseSchema,
  terminalOpenSchema,
  terminalResizeSchema,
  terminalWriteSchema,
} from "../../src/shared/schemas";

const SESSION = "session-1";
const SERVER = "server-1";

describe("terminalOpenSchema", () => {
  it("accepts in-bounds dimensions including the edges", () => {
    expect(
      terminalOpenSchema.safeParse({ serverId: SERVER, cols: 80, rows: 24 }).success,
    ).toBe(true);
    expect(
      terminalOpenSchema.safeParse({ serverId: SERVER, cols: 1, rows: 1 }).success,
    ).toBe(true);
    expect(
      terminalOpenSchema.safeParse({ serverId: SERVER, cols: 500, rows: 300 }).success,
    ).toBe(true);
  });

  it("rejects out-of-bounds, fractional and missing dimensions", () => {
    for (const bad of [
      { serverId: SERVER, cols: 0, rows: 24 },
      { serverId: SERVER, cols: 501, rows: 24 },
      { serverId: SERVER, cols: 80, rows: 0 },
      { serverId: SERVER, cols: 80, rows: 301 },
      { serverId: SERVER, cols: 80.5, rows: 24 },
      { serverId: SERVER, cols: 80, rows: 24.5 },
      { serverId: SERVER, cols: Number.NaN, rows: 24 },
      { serverId: "", cols: 80, rows: 24 },
      { cols: 80, rows: 24 },
      { serverId: SERVER, rows: 24 },
      { serverId: SERVER, cols: 80 },
      "nope",
      null,
      undefined,
    ]) {
      expect(terminalOpenSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("terminalResizeSchema", () => {
  it("accepts in-bounds resize including the edges", () => {
    expect(
      terminalResizeSchema.safeParse({ sessionId: SESSION, cols: 100, rows: 30 })
        .success,
    ).toBe(true);
    expect(
      terminalResizeSchema.safeParse({ sessionId: SESSION, cols: 1, rows: 1 }).success,
    ).toBe(true);
    expect(
      terminalResizeSchema.safeParse({ sessionId: SESSION, cols: 500, rows: 300 })
        .success,
    ).toBe(true);
  });

  it("rejects out-of-bounds and invalid resize payloads", () => {
    for (const bad of [
      { sessionId: SESSION, cols: 0, rows: 30 },
      { sessionId: SESSION, cols: 501, rows: 30 },
      { sessionId: SESSION, cols: 100, rows: 0 },
      { sessionId: SESSION, cols: 100, rows: 301 },
      { sessionId: SESSION, cols: 100.25, rows: 30 },
      { sessionId: "", cols: 100, rows: 30 },
      { cols: 100, rows: 30 },
    ]) {
      expect(terminalResizeSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("terminalWriteSchema", () => {
  it("accepts ordinary input including empty and control sequences", () => {
    expect(
      terminalWriteSchema.safeParse({ sessionId: SESSION, data: "ls\n" }).success,
    ).toBe(true);
    expect(
      terminalWriteSchema.safeParse({ sessionId: SESSION, data: "" }).success,
    ).toBe(true);
    expect(
      terminalWriteSchema.safeParse({ sessionId: SESSION, data: "\x03\x1b[A" }).success,
    ).toBe(true);
  });

  it("accepts a payload exactly at the 1 MB cap and rejects beyond it", () => {
    const atCap = "x".repeat(TERMINAL_MAX_WRITE_CHARS);
    expect(
      terminalWriteSchema.safeParse({ sessionId: SESSION, data: atCap }).success,
    ).toBe(true);

    const overCap = "x".repeat(TERMINAL_MAX_WRITE_CHARS + 1);
    expect(
      terminalWriteSchema.safeParse({ sessionId: SESSION, data: overCap }).success,
    ).toBe(false);
  });

  it("rejects invalid session ids and non-string data", () => {
    for (const bad of [
      { sessionId: "", data: "x" },
      { data: "x" },
      { sessionId: SESSION },
      { sessionId: SESSION, data: 42 },
      { sessionId: SESSION, data: null },
      { sessionId: SESSION, data: ["x"] },
    ]) {
      expect(terminalWriteSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("terminalAckSchema", () => {
  it("accepts in-bounds acks including the edges", () => {
    expect(terminalAckSchema.safeParse({ sessionId: SESSION, bytes: 1 }).success).toBe(
      true,
    );
    expect(
      terminalAckSchema.safeParse({ sessionId: SESSION, bytes: 16_000_000 }).success,
    ).toBe(true);
    expect(
      terminalAckSchema.safeParse({ sessionId: SESSION, bytes: 4096 }).success,
    ).toBe(true);
  });

  it("rejects zero, over-cap, fractional and invalid acks", () => {
    for (const bad of [
      { sessionId: SESSION, bytes: 0 },
      { sessionId: SESSION, bytes: -1 },
      { sessionId: SESSION, bytes: 16_000_001 },
      { sessionId: SESSION, bytes: 1.5 },
      { sessionId: SESSION, bytes: Number.NaN },
      { sessionId: SESSION, bytes: "4096" },
      { sessionId: SESSION },
      { sessionId: "", bytes: 1 },
      { bytes: 1 },
      null,
      undefined,
    ]) {
      expect(terminalAckSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("terminalCloseSchema", () => {
  it("accepts a session id and rejects missing/empty ids", () => {
    expect(terminalCloseSchema.safeParse({ sessionId: SESSION }).success).toBe(true);
    expect(terminalCloseSchema.safeParse({ sessionId: "" }).success).toBe(false);
    expect(terminalCloseSchema.safeParse({}).success).toBe(false);
    expect(terminalCloseSchema.safeParse(undefined).success).toBe(false);
  });
});
