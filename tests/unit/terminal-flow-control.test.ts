import { describe, expect, it } from "vitest";
import {
  TERMINAL_FLOW_HIGH_WATER_BYTES,
  TERMINAL_FLOW_LOW_WATER_BYTES,
  TerminalFlowController,
} from "../../src/main/terminal/flow-control";

function rig(options: { highWaterBytes?: number; lowWaterBytes?: number } = {}) {
  const calls: string[] = [];
  const flow = new TerminalFlowController({
    ...options,
    onPause: () => calls.push("pause"),
    onResume: () => calls.push("resume"),
  });
  return { flow, calls };
}

describe("TerminalFlowController marks", () => {
  it("defaults to a 2 MiB high-water and 512 KiB low-water mark", () => {
    expect(TERMINAL_FLOW_HIGH_WATER_BYTES).toBe(2 * 1024 * 1024);
    expect(TERMINAL_FLOW_LOW_WATER_BYTES).toBe(512 * 1024);
  });
});

describe("TerminalFlowController pause/resume", () => {
  it("does not pause at or below the high-water mark, pauses once above it", () => {
    const { flow, calls } = rig({ highWaterBytes: 100, lowWaterBytes: 10 });

    flow.recordSent(60);
    flow.recordSent(40); // exactly 100: not > high-water
    expect(flow.unackedBytes).toBe(100);
    expect(flow.isPaused).toBe(false);
    expect(calls).toEqual([]);

    flow.recordSent(1); // 101 > 100
    expect(flow.isPaused).toBe(true);
    expect(calls).toEqual(["pause"]);

    // Further sends while paused do not re-fire pause.
    flow.recordSent(500);
    expect(calls).toEqual(["pause"]);
    expect(flow.unackedBytes).toBe(601);
  });

  it("resumes only when acks bring unacked below the low-water mark", () => {
    const { flow, calls } = rig({ highWaterBytes: 100, lowWaterBytes: 10 });

    flow.recordSent(200);
    expect(calls).toEqual(["pause"]);

    flow.ack(150); // 50 left: still >= low-water 10
    expect(flow.unackedBytes).toBe(50);
    expect(flow.isPaused).toBe(true);
    expect(calls).toEqual(["pause"]);

    flow.ack(40); // exactly 10: not < low-water
    expect(flow.unackedBytes).toBe(10);
    expect(flow.isPaused).toBe(true);
    expect(calls).toEqual(["pause"]);

    flow.ack(1); // 9 < 10
    expect(flow.unackedBytes).toBe(9);
    expect(flow.isPaused).toBe(false);
    expect(calls).toEqual(["pause", "resume"]);
  });

  it("can pause again after resuming (hysteresis cycle repeats)", () => {
    const { flow, calls } = rig({ highWaterBytes: 100, lowWaterBytes: 10 });

    flow.recordSent(150);
    flow.ack(150); // 0 -> resume
    flow.recordSent(120); // > high again -> pause
    flow.ack(200); // clamp to 0 -> resume

    expect(calls).toEqual(["pause", "resume", "pause", "resume"]);
    expect(flow.unackedBytes).toBe(0);
  });

  it("acking while not paused never resumes", () => {
    const { flow, calls } = rig({ highWaterBytes: 100, lowWaterBytes: 10 });

    flow.recordSent(50);
    flow.ack(50);
    flow.ack(10);

    expect(calls).toEqual([]);
    expect(flow.isPaused).toBe(false);
  });
});

describe("TerminalFlowController clamping and invalid input", () => {
  it("clamps an ack larger than the outstanding amount to zero", () => {
    const { flow, calls } = rig({ highWaterBytes: 100, lowWaterBytes: 10 });

    flow.recordSent(150);
    flow.ack(16_000_000);

    expect(flow.unackedBytes).toBe(0);
    expect(flow.isPaused).toBe(false);
    expect(calls).toEqual(["pause", "resume"]);
  });

  it("ignores zero, negative and non-finite record/ack amounts", () => {
    const { flow, calls } = rig({ highWaterBytes: 100, lowWaterBytes: 10 });

    flow.recordSent(0);
    flow.recordSent(-5);
    flow.recordSent(Number.NaN);
    flow.recordSent(Infinity);
    expect(flow.unackedBytes).toBe(0);

    flow.recordSent(50);
    flow.ack(0);
    flow.ack(-1);
    flow.ack(Number.NaN);
    expect(flow.unackedBytes).toBe(50);
    expect(calls).toEqual([]);
  });
});

describe("TerminalFlowController end", () => {
  it("never resumes after end, even when fully acked", () => {
    const { flow, calls } = rig({ highWaterBytes: 100, lowWaterBytes: 10 });

    flow.recordSent(200);
    expect(calls).toEqual(["pause"]);

    flow.end();
    expect(flow.isEnded).toBe(true);
    expect(flow.isPaused).toBe(false);

    flow.ack(200);
    flow.recordSent(500);
    flow.ack(500);

    expect(calls).toEqual(["pause"]);
  });

  it("end is idempotent and fires no callbacks by itself", () => {
    const { flow, calls } = rig({ highWaterBytes: 100, lowWaterBytes: 10 });

    flow.recordSent(200);
    flow.end();
    flow.end();

    expect(calls).toEqual(["pause"]);
    expect(flow.isEnded).toBe(true);
  });

  it("records nothing after end on a never-paused controller", () => {
    const { flow, calls } = rig({ highWaterBytes: 100, lowWaterBytes: 10 });

    flow.end();
    flow.recordSent(10_000);
    flow.ack(10_000);

    expect(flow.unackedBytes).toBe(0);
    expect(calls).toEqual([]);
  });
});
