/**
 * Assistant skills (T11a): pure helpers shared by main and renderer.
 *
 * A skill is a named, reusable prompt invoked with a leading `/name` in the
 * assistant composer. Expansion is a pure function so the renderer preview
 * and the main-process send produce identical text.
 */

export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function isValidSkillName(name: string): boolean {
  return SKILL_NAME_RE.test(name);
}

export interface StarterSkill {
  name: string;
  description: string;
  prompt: string;
  planMode?: boolean;
}

const READ_FIRST =
  "Inspect before proposing any change. State what you checked and what you did not check. Propose any commands and wait for approval before running them; never make changes without approval.";

export function starterSkills(): StarterSkill[] {
  return [
    {
      name: "disk-report",
      description: "Report disk usage across the servers in scope",
      prompt: `Give a disk usage report for the servers in scope: {{servers}}.\n\n${READ_FIRST}\nUse read-only inspection (disk and filesystem usage, the largest consumers you can identify safely) and summarise per-server usage, anything close to full, and any obvious growth risks. {{input}}`,
    },
    {
      name: "failed-services",
      description: "Find services that have failed on the servers in scope",
      prompt: `Check which services have failed on the servers in scope: {{servers}}.\n\n${READ_FIRST}\nList failed units per server with their recent status, and distinguish long-standing failures from recent ones where the output allows it. {{input}}`,
    },
    {
      name: "recent-errors",
      description: "Summarise recent errors and warnings from system logs",
      prompt: `Summarise recent errors and warnings on the servers in scope: {{servers}}.\n\n${READ_FIRST}\nFocus on the last day unless the output suggests otherwise, group repeated errors, and call out anything that looks new or escalating. {{input}}`,
    },
    {
      name: "container-health",
      description: "Report container health across the servers in scope",
      prompt: `Report container health on the servers in scope: {{servers}}.\n\n${READ_FIRST}\nList containers that are not running as expected (exited, restarting, unhealthy), their restart counts and recent log tails where available, and say which servers have no container runtime reachable. {{input}}`,
    },
    {
      name: "security-updates",
      description: "Check for pending security updates (read-only)",
      prompt: `Check for pending security updates on the servers in scope: {{servers}}.\n\n${READ_FIRST}\nOnly check and list what is available — do not install anything. Note the package manager findings per server and flag anything security-labelled. {{input}}`,
    },
  ];
}

export interface ParsedSkillCommand {
  name: string;
  /** Text typed after the command (trimmed), "" when none. */
  input: string;
}

/**
 * Parse a leading `/name` command. Returns null when the text does not start
 * with a slash command (a `/` anywhere else is ordinary text). The name is
 * the first whitespace-delimited word after `/`.
 */
export function parseSkillCommand(text: string): ParsedSkillCommand | null {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith("/")) return null;
  const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return null;
  return { name: match[1]!, input: (match[2] ?? "").trim() };
}

/**
 * Expand a skill prompt in a single pass:
 * - `{{servers}}` → comma-separated server names, or "no servers in scope".
 * - `{{input}}` → the extra text typed after the command.
 * When the prompt has no `{{input}}` and extra text was typed, the extra
 * text is appended on a new line. Text inserted by a replacement is never
 * re-scanned, so braces in the user's input stay literal.
 */
export function expandSkillPrompt(
  prompt: string,
  servers: readonly string[],
  input: string,
): string {
  const serversText = servers.length > 0 ? servers.join(", ") : "no servers in scope";
  const hasInput = prompt.includes("{{input}}");
  const expanded = prompt.replace(/\{\{(servers|input)\}\}/g, (_m, key: string) =>
    key === "servers" ? serversText : input,
  );
  if (!hasInput && input.length > 0) {
    return `${expanded}${expanded.endsWith("\n") ? "" : "\n"}${input}`;
  }
  return expanded;
}
