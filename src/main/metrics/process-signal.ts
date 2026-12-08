import { MeridianError } from "../../shared/ipc";
import type { ProcessSignal } from "../../shared/types";
import type { ExecResult } from "../ssh/connection";

/**
 * Process-signal helpers (B). The remote command is built only from a
 * validated integer pid and a validated signal enum — never from raw
 * caller-supplied strings — so no shell injection is possible.
 */

export const PROCESS_SIGNALS: readonly ProcessSignal[] = [
  "TERM",
  "KILL",
  "HUP",
  "INT",
  "STOP",
  "CONT",
];

export const MIN_PID = 2;
export const MAX_PID = 4_194_304;
const MAX_ERROR_CHARS = 500;

export function isValidPid(pid: unknown): pid is number {
  return (
    typeof pid === "number" && Number.isInteger(pid) && pid >= MIN_PID && pid <= MAX_PID
  );
}

export function isProcessSignal(value: unknown): value is ProcessSignal {
  return (
    typeof value === "string" && (PROCESS_SIGNALS as readonly string[]).includes(value)
  );
}

export function assertValidPid(pid: number): void {
  if (!isValidPid(pid)) {
    throw new MeridianError(
      "VALIDATION",
      `Invalid pid ${String(pid)}: expected an integer between ${MIN_PID} and ${MAX_PID}`,
    );
  }
}

export function assertValidSignal(signal: ProcessSignal): void {
  if (!isProcessSignal(signal)) {
    throw new MeridianError("VALIDATION", `Invalid signal '${String(signal)}'`);
  }
}

/** Build `kill -s <SIGNAL> -- <pid>` from validated parts only. */
export function buildSignalCommand(pid: number, signal: ProcessSignal): string {
  assertValidPid(pid);
  assertValidSignal(signal);
  return `kill -s ${signal} -- ${pid}`;
}

function cap(text: string): string {
  return text.slice(0, MAX_ERROR_CHARS);
}

/**
 * Map a failed `kill` invocation onto a normalized error.
 * "No such process" -> NOT_FOUND, "Operation not permitted" ->
 * PERMISSION_DENIED, otherwise INTERNAL carrying the (capped) stderr text.
 */
export function mapSignalFailure(
  pid: number,
  stderr: string,
  stdout = "",
): MeridianError {
  const text = `${stderr}\n${stdout}`;
  if (/no such process/i.test(text)) {
    return new MeridianError("NOT_FOUND", `No such process: ${pid}`);
  }
  if (/operation not permitted|permission denied/i.test(text)) {
    return new MeridianError(
      "PERMISSION_DENIED",
      `Operation not permitted for process ${pid}`,
    );
  }
  const detail = cap((stderr || stdout).trim());
  return new MeridianError(
    "INTERNAL",
    detail
      ? `Failed to signal process ${pid}: ${detail}`
      : `Failed to signal process ${pid}`,
  );
}

export type SignalExecFn = (
  command: string,
  options?: { timeoutMs?: number; maxBytes?: number },
) => Promise<ExecResult>;

/**
 * Run the signal command through an injected exec function.
 * Throws a {@link MeridianError} on failure; resolves on exit code 0.
 */
export async function executeSignalProcess(
  exec: SignalExecFn,
  pid: number,
  signal: ProcessSignal,
): Promise<{ delivered: true }> {
  const command = buildSignalCommand(pid, signal);
  const result = await exec(command, { timeoutMs: 10_000, maxBytes: 65_536 });
  if (result.code !== 0) {
    throw mapSignalFailure(pid, result.stderr, result.stdout);
  }
  return { delivered: true };
}
