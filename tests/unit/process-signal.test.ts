import { describe, expect, it } from "vitest";
import { MeridianError } from "../../src/shared/ipc";
import { signalProcessSchema } from "../../src/shared/schemas";
import {
  buildSignalCommand,
  executeSignalProcess,
  mapSignalFailure,
} from "../../src/main/metrics/process-signal";
import type { ProcessSignal } from "../../src/shared/types";

describe("signalProcessSchema bounds", () => {
  const ok = { serverId: "srv1", pid: 1234, signal: "TERM" as const };

  it("accepts a valid payload and boundary pids", () => {
    expect(signalProcessSchema.safeParse(ok).success).toBe(true);
    expect(signalProcessSchema.safeParse({ ...ok, pid: 2 }).success).toBe(true);
    expect(signalProcessSchema.safeParse({ ...ok, pid: 4_194_304 }).success).toBe(true);
    for (const signal of [
      "TERM",
      "KILL",
      "HUP",
      "INT",
      "STOP",
      "CONT",
    ] as ProcessSignal[]) {
      expect(signalProcessSchema.safeParse({ ...ok, signal }).success).toBe(true);
    }
  });

  it("rejects pid 0, 1, negative, non-integer, too large, and non-number", () => {
    for (const pid of [0, 1, -1, -500, 1.5, 4_194_305, Number.NaN]) {
      expect(signalProcessSchema.safeParse({ ...ok, pid }).success, `pid=${pid}`).toBe(
        false,
      );
    }
    expect(signalProcessSchema.safeParse({ ...ok, pid: "1234" }).success).toBe(false);
  });

  it("rejects unknown signals and injection-shaped strings", () => {
    for (const signal of [
      "USR1",
      "term",
      "TERM; rm -rf /",
      "TERM && id",
      "",
      "SIGTERM",
    ]) {
      expect(
        signalProcessSchema.safeParse({ ...ok, signal }).success,
        `signal=${signal}`,
      ).toBe(false);
    }
  });

  it("rejects missing serverId", () => {
    expect(signalProcessSchema.safeParse({ pid: 10, signal: "TERM" }).success).toBe(
      false,
    );
    expect(signalProcessSchema.safeParse({ ...ok, serverId: "" }).success).toBe(false);
  });
});

describe("buildSignalCommand", () => {
  it("builds kill -s <SIGNAL> -- <pid> for every signal", () => {
    for (const signal of [
      "TERM",
      "KILL",
      "HUP",
      "INT",
      "STOP",
      "CONT",
    ] as ProcessSignal[]) {
      expect(buildSignalCommand(4242, signal)).toBe(`kill -s ${signal} -- 4242`);
    }
  });

  it("rejects invalid pid/signal instead of interpolating them", () => {
    expect(() => buildSignalCommand(0, "TERM")).toThrow(MeridianError);
    expect(() => buildSignalCommand(1, "TERM")).toThrow(/Invalid pid/);
    expect(() => buildSignalCommand(-3, "KILL")).toThrow(/Invalid pid/);
    expect(() => buildSignalCommand(2.5, "KILL")).toThrow(/Invalid pid/);
    expect(() => buildSignalCommand(100, "TERM; id" as ProcessSignal)).toThrow(
      /Invalid signal/,
    );
  });
});

describe("mapSignalFailure", () => {
  it("No such process -> NOT_FOUND", () => {
    const err = mapSignalFailure(9999, "kill: (9999): No such process\n");
    expect(err).toBeInstanceOf(MeridianError);
    expect(err.code).toBe("NOT_FOUND");
    expect(err.message).toContain("9999");
  });

  it("Operation not permitted -> PERMISSION_DENIED", () => {
    const err = mapSignalFailure(123, "kill: (123): Operation not permitted");
    expect(err.code).toBe("PERMISSION_DENIED");
  });

  it("other failures carry capped stderr text", () => {
    const err = mapSignalFailure(123, "some weird kill failure");
    expect(err.code).toBe("INTERNAL");
    expect(err.message).toContain("some weird kill failure");

    const long = "x".repeat(2000);
    const capped = mapSignalFailure(123, long);
    expect(capped.message.length).toBeLessThanOrEqual(500 + 40);
    expect(capped.message).not.toContain("x".repeat(600));
  });
});

describe("executeSignalProcess", () => {
  it("runs the validated command and resolves delivered on exit 0", async () => {
    const seen: string[] = [];
    const result = await executeSignalProcess(
      async (command) => {
        seen.push(command);
        return { stdout: "", stderr: "", code: 0 };
      },
      777,
      "TERM",
    );
    expect(result).toEqual({ delivered: true });
    expect(seen).toEqual(["kill -s TERM -- 777"]);
  });

  it("maps a non-zero exit with No such process to NOT_FOUND", async () => {
    await expect(
      executeSignalProcess(
        async () => ({ stdout: "", stderr: "kill: No such process", code: 1 }),
        31337,
        "KILL",
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("maps Operation not permitted to PERMISSION_DENIED", async () => {
    await expect(
      executeSignalProcess(
        async () => ({ stdout: "", stderr: "Operation not permitted", code: 1 }),
        50,
        "TERM",
      ),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
  });

  it("validates before exec is ever called", async () => {
    let called = false;
    await expect(
      executeSignalProcess(
        async () => {
          called = true;
          return { stdout: "", stderr: "", code: 0 };
        },
        1,
        "TERM",
      ),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    expect(called).toBe(false);
  });
});
