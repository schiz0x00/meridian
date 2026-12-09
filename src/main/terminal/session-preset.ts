/**
 * Terminal session presets (T10b, C11): pure command builder.
 *
 * The session name is the injection barrier: it must match
 * `[A-Za-z0-9_-]{1,32}` (validated again in the service and at the IPC
 * schema), so interpolating it into the command can never break out of the
 * argument — no spaces, quotes, semicolons or leading dashes survive.
 */
import type { TerminalSessionMode } from "../../shared/types";

// First character must be alphanumeric so a name can never be read as a flag.
export const TERMINAL_SESSION_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
export const DEFAULT_TERMINAL_SESSION_NAME = "meridian";

export function isValidTerminalSessionName(name: string): boolean {
  return TERMINAL_SESSION_NAME_RE.test(name);
}

/**
 * Command to send as the shell's first input for a preset, or null for a
 * plain shell. Throws MeridianError-free `Error` on an invalid mode/name so
 * callers can map it to their own error surface; the service validates
 * before calling and surfaces VALIDATION.
 */
export function buildSessionPresetCommand(
  mode: TerminalSessionMode | undefined,
  name: string | undefined,
): string | null {
  const effective = mode ?? "plain";
  if (effective === "plain") return null;
  const sessionName = name ?? DEFAULT_TERMINAL_SESSION_NAME;
  if (!isValidTerminalSessionName(sessionName)) {
    throw new Error(`Invalid terminal session name: ${JSON.stringify(sessionName)}`);
  }
  if (effective === "tmux") return `tmux new-session -A -s ${sessionName}`;
  if (effective === "zellij") return `zellij attach -c ${sessionName}`;
  throw new Error(`Unknown terminal session mode: ${JSON.stringify(effective)}`);
}
