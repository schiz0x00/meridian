/**
 * Saving a file as root: the command that copies a staged temporary file over
 * the target, and what sudo's exit status and messages mean. Pure.
 */
import { MeridianError } from "../../shared/ipc";
import type { ErrorCode } from "../../shared/ipc";
import { shellQuote } from "../services/keys";
import { sanitizePromptText } from "../ssh/auth-prompt";

/**
 * Runs as root. `$1` is the staged copy, `$2` the file to replace. It must
 * not contain single quotes, backslashes or `!`, which login shells treat
 * differently inside quotes. `cp` opens the source before it truncates the
 * target, so an unreadable source leaves the target alone, and `/dev/null`
 * on its stdin keeps the password away from it.
 */
export const SUDO_COPY_SCRIPT =
  'test -f "$1" && test -r "$1" || exit 71; if test -L "$2"; then exit 72; fi; test -f "$2" || exit 72; cp -- "$1" "$2" </dev/null || exit 73';

export type SudoAttempt = "passwordless" | "password";

export function buildSudoCommand(
  attempt: SudoAttempt,
  tempPath: string,
  targetPath: string,
): string {
  // `-k` with `-S`: cached credentials are ignored, so sudo always consumes
  // the password and never leaves it on stdin for the command.
  const flags = attempt === "password" ? "-k -S" : "-n";
  return `env LC_ALL=C sudo ${flags} -- sh -c ${shellQuote(SUDO_COPY_SCRIPT)} sh ${shellQuote(tempPath)} ${shellQuote(targetPath)}`;
}

/**
 * Login shells such as fish read backslashes differently inside quotes, so as
 * root such a path could name another file. Control characters go too.
 */
export function assertSudoPath(path: string): void {
  if (path.includes("\\") || /\p{Cc}/u.test(path)) {
    throw new MeridianError(
      "UNSUPPORTED",
      `Paths with a backslash or control character cannot be saved with sudo: ${sanitizePromptText(path, 200)}`,
    );
  }
}

export interface SudoRunResult {
  /** Null when the command ended without reporting an exit status. */
  code: number | null;
  stderr: string;
  timedOut?: boolean;
}

export type SudoOutcome =
  | { kind: "saved" }
  | { kind: "password-required" }
  | { kind: "failed"; error: MeridianError };

const MAX_DETAIL_CHARS = 200;

function failed(code: ErrorCode, message: string): SudoOutcome {
  return { kind: "failed", error: new MeridianError(code, message) };
}

/** Server text for display, or nothing if it repeats the password. */
function detail(line: string | undefined, password: string | undefined): string {
  if (!line || (password && line.includes(password))) return "";
  const clean = sanitizePromptText(line, MAX_DETAIL_CHARS).trim();
  return clean ? ` (${clean})` : "";
}

export function classifySudoResult(
  result: SudoRunResult,
  attempt: SudoAttempt,
  paths: { temp: string; target: string },
  password?: string,
): SudoOutcome {
  const { code, stderr } = result;
  const path = paths.target;

  // Without an exit status (or with a signal reported as 128+n) the copy may
  // or may not have run.
  if (code === null || code >= 128) {
    return failed(
      result.timedOut ? "TIMEOUT" : "NETWORK",
      `Could not confirm whether the file was saved; reload to check: ${path}`,
    );
  }

  const lines = stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");

  switch (code) {
    case 0:
      return { kind: "saved" };
    case 71:
      return failed(
        "INTERNAL",
        `The staged copy could not be read as root; file not changed: ${path}`,
      );
    case 72:
      return failed("CONFLICT", `No longer a regular file: ${path}`);
    case 73: {
      const last = [...lines].reverse().find((line) => line.includes("cp: ")) ?? "";
      const cpError = last ? last.slice(last.indexOf("cp: ")) : lines.at(-1);
      return failed(
        "INTERNAL",
        `The copy failed and the file may be incomplete: ${path}. Your edits are still in the editor.${detail(cpError, password)}`,
      );
    }
    case 127:
      return failed("UNSUPPORTED", `sudo is not installed; file not changed: ${path}`);
  }

  // sudo repeats the command in some messages; a file name must not match.
  const text = stderr.split(paths.target).join("").split(paths.temp).join("");

  if (/must have a tty/i.test(text)) {
    return failed(
      "UNSUPPORTED",
      `sudo on this server needs a terminal; file not changed: ${path}`,
    );
  }
  if (attempt === "passwordless") {
    if (/(password|authentication) is required/i.test(text)) {
      return { kind: "password-required" };
    }
  } else if (
    /incorrect (password|authentication) attempt|no password was provided|authentication fail|(password|authentication) is required|sorry, try again/i.test(
      text,
    )
  ) {
    return failed(
      "AUTH_FAILED",
      `sudo did not accept the password; file not changed: ${path}`,
    );
  }
  if (/not in the sudoers|is not allowed|not allowed to|may not run/i.test(text)) {
    return failed(
      "PERMISSION_DENIED",
      `This user may not do this with sudo; file not changed: ${path}`,
    );
  }
  const last = [...lines].reverse().find((line) => /sudo(-rs)?: /.test(line));
  return failed(
    "PERMISSION_DENIED",
    `sudo refused; file not changed: ${path}${detail(last?.slice(last.search(/sudo(-rs)?: /)), password)}`,
  );
}
