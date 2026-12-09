import type { SnippetInput } from "@shared/schemas";
import type {
  ScriptBatch,
  ScriptRunStatus,
  ScriptRunSummary,
  Snippet,
} from "@shared/types";

/**
 * Pure helpers for the Scripts UI: snippet form <-> input with validation,
 * tag parsing, snippet filtering, target resolution preview, batch
 * summaries, bounded output buffers, ANSI stripping and `{{name}}`
 * placeholder detection/substitution. No React, no IPC.
 */

export const MAX_OUTPUT_LINES = 2000;
export const MAX_OUTPUT_BYTES_PER_RUN = 1024 * 1024;
export const MAX_COMMAND_CHARS = 100_000;

/* -------------------------------------------------------------------------- */
/* Tags                                                                        */
/* -------------------------------------------------------------------------- */

/** Parse a free-text tag list (comma and/or whitespace separated). */
export function parseTags(text: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of text.split(/[,\s]+/)) {
    const tag = raw.trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(tag);
  }
  return tags;
}

export function formatTags(tags: readonly string[]): string {
  return tags.join(", ");
}

/** All distinct tags across snippets, sorted. */
export function allSnippetTags(snippets: readonly Snippet[]): string[] {
  const tags = new Set<string>();
  for (const s of snippets) for (const t of s.tags) tags.add(t);
  return [...tags].sort((a, b) => a.localeCompare(b));
}

/* -------------------------------------------------------------------------- */
/* Snippet form <-> input                                                      */
/* -------------------------------------------------------------------------- */

export interface SnippetFormState {
  name: string;
  description: string;
  /** Free text; parsed with {@link parseTags}. */
  tagsText: string;
  command: string;
}

export type SnippetFormErrors = Partial<
  Record<"name" | "description" | "tags" | "command", string>
>;

export function createEmptySnippetForm(): SnippetFormState {
  return { name: "", description: "", tagsText: "", command: "" };
}

export function snippetFormFromSnippet(snippet: Snippet): SnippetFormState {
  return {
    name: snippet.name,
    description: snippet.description,
    tagsText: formatTags(snippet.tags),
    command: snippet.command,
  };
}

export function duplicateSnippetForm(snippet: Snippet): SnippetFormState {
  return {
    name: `${snippet.name} copy`.slice(0, 120),
    description: snippet.description,
    tagsText: formatTags(snippet.tags),
    command: snippet.command,
  };
}

export function validateSnippetForm(state: SnippetFormState): SnippetFormErrors {
  const errors: SnippetFormErrors = {};
  const name = state.name.trim();
  if (!name) errors.name = "Name is required";
  else if (name.length > 120) errors.name = "Name must be at most 120 characters";
  else if (name.includes("\0")) errors.name = "Name must not contain NUL";
  if (state.description.length > 2000) {
    errors.description = "Description must be at most 2000 characters";
  }
  const tags = parseTags(state.tagsText);
  if (tags.length > 50) errors.tags = "At most 50 tags";
  else if (tags.some((t) => t.length > 48)) {
    errors.tags = "Each tag must be at most 48 characters";
  }
  if (!state.command || state.command.length < 1) {
    errors.command = "Command is required";
  } else if (state.command.length > MAX_COMMAND_CHARS) {
    errors.command = `Command must be at most ${MAX_COMMAND_CHARS} characters`;
  } else if (state.command.includes("\0")) {
    errors.command = "Command must not contain NUL";
  }
  return errors;
}

export function snippetFormToInput(state: SnippetFormState): SnippetInput {
  return {
    name: state.name.trim(),
    description: state.description,
    tags: parseTags(state.tagsText),
    command: state.command,
  };
}

export interface BuildSnippetInputResult {
  input: SnippetInput | null;
  errors: SnippetFormErrors;
}

export function buildSnippetInput(state: SnippetFormState): BuildSnippetInputResult {
  const errors = validateSnippetForm(state);
  if (Object.keys(errors).length > 0) return { input: null, errors };
  return { input: snippetFormToInput(state), errors };
}

/** True when the form differs from the snippet it was derived from. */
export function isSnippetFormDirty(
  state: SnippetFormState,
  snippet: Snippet | null,
): boolean {
  if (!snippet) {
    return (
      state.name.trim() !== "" ||
      state.description !== "" ||
      state.tagsText.trim() !== "" ||
      state.command !== ""
    );
  }
  const original = snippetFormFromSnippet(snippet);
  return (
    state.name !== original.name ||
    state.description !== original.description ||
    parseTags(state.tagsText).join("\n") !== parseTags(original.tagsText).join("\n") ||
    state.command !== original.command
  );
}

/* -------------------------------------------------------------------------- */
/* Snippet filtering                                                           */
/* -------------------------------------------------------------------------- */

export interface SnippetFilter {
  query: string;
  tag: string | "all";
}

/** Filter by free text (name/description/command/tags) and a single tag. */
export function filterSnippets(
  snippets: readonly Snippet[],
  filter: SnippetFilter,
): Snippet[] {
  const query = filter.query.trim().toLowerCase();
  return snippets.filter((s) => {
    if (filter.tag !== "all" && !s.tags.includes(filter.tag)) return false;
    if (!query) return true;
    const haystack = [s.name, s.description, s.command, ...s.tags]
      .join("\n")
      .toLowerCase();
    return haystack.includes(query);
  });
}

/* -------------------------------------------------------------------------- */
/* Placeholders (`{{name}}`)                                                   */
/* -------------------------------------------------------------------------- */

const PLACEHOLDER_RE = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

/** Unique placeholder names in a script, in first-appearance order. */
export function findPlaceholders(script: string): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const match of script.matchAll(PLACEHOLDER_RE)) {
    const name = match[1]!;
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  }
  return names;
}

export function hasPlaceholders(script: string): boolean {
  return findPlaceholders(script).length > 0;
}

/**
 * Substitute `{{name}}` tokens with values. Missing names are replaced with
 * an empty string only when `allowMissing` is set; otherwise the token is
 * left untouched (callers should ask the user for every name first).
 */
export function substitutePlaceholders(
  script: string,
  values: Readonly<Record<string, string>>,
): string {
  return script.replace(PLACEHOLDER_RE, (_token, name: string) => {
    const value = values[name];
    return value === undefined ? "" : value;
  });
}

/* -------------------------------------------------------------------------- */
/* Target resolution preview                                                   */
/* -------------------------------------------------------------------------- */

export interface TargetServerLike {
  id: string;
  groupIds: readonly string[];
}

export interface TargetGroupLike {
  id: string;
}

export interface ResolveTargetsResult {
  serverIds: string[];
  count: number;
}

/**
 * Preview of the backend's target resolution: explicit servers (in the
 * order given) union members of the selected groups, de-duplicated.
 * Unknown explicit ids are skipped in the preview (the backend would
 * reject them); group members follow the server list order.
 */
export function resolveTargetPreview(
  servers: readonly TargetServerLike[],
  serverIds: readonly string[],
  groupIds: readonly string[],
): ResolveTargetsResult {
  const known = new Set(servers.map((s) => s.id));
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (id: string): void => {
    if (!seen.has(id) && known.has(id)) {
      seen.add(id);
      result.push(id);
    }
  };
  for (const id of serverIds) add(id);
  const groupSet = new Set(groupIds);
  if (groupSet.size > 0) {
    for (const server of servers) {
      if (server.groupIds.some((g) => groupSet.has(g))) add(server.id);
    }
  }
  return { serverIds: result, count: result.length };
}

/** First non-empty lines of a script, for confirmation dialogs. */
export function firstLines(script: string, count: number): string[] {
  const lines = script.split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if (line.trim()) out.push(line);
    if (out.length >= count) break;
  }
  return out;
}

export function scriptFirstLine(script: string): string {
  const lines = firstLines(script, 1);
  return lines[0] ?? "";
}

/* -------------------------------------------------------------------------- */
/* Batch summaries                                                             */
/* -------------------------------------------------------------------------- */

export type RunStatusCounts = Record<ScriptRunStatus, number>;

export interface BatchSummary {
  total: number;
  counts: RunStatusCounts;
  /** Fraction of runs in a terminal state, 0..1 (0 when no runs). */
  progress: number;
  /** succeeded / total, 0..1. */
  successFraction: number;
  isRunning: boolean;
  isTerminal: boolean;
  /** Wall-clock duration from start to finish (or now while running), ms. */
  durationMs: number;
  failedCount: number;
  succeededCount: number;
}

export function isTerminalRunStatus(status: ScriptRunStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

export function summarizeBatch(
  batch: ScriptBatch,
  nowMs: number = Date.now(),
): BatchSummary {
  const counts: RunStatusCounts = {
    queued: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
  };
  for (const run of batch.runs) counts[run.status] += 1;
  const total = batch.runs.length;
  const terminal = counts.succeeded + counts.failed + counts.cancelled;
  const startMs = Date.parse(batch.startedAt);
  const endMs = batch.finishedAt ? Date.parse(batch.finishedAt) : nowMs;
  const durationMs = Number.isFinite(startMs)
    ? Math.max(0, (Number.isFinite(endMs) ? endMs : nowMs) - startMs)
    : 0;
  return {
    total,
    counts,
    progress: total === 0 ? 0 : terminal / total,
    successFraction: total === 0 ? 0 : counts.succeeded / total,
    isRunning: batch.status === "running",
    isTerminal: total > 0 && terminal === total,
    durationMs,
    failedCount: counts.failed,
    succeededCount: counts.succeeded,
  };
}

export function runStatusLabel(status: ScriptRunStatus): string {
  switch (status) {
    case "queued":
      return "Queued";
    case "running":
      return "Running";
    case "succeeded":
      return "Succeeded";
    case "failed":
      return "Failed";
    case "cancelled":
      return "Cancelled";
  }
}

export type BatchStatusTone = "mint" | "amber" | "red" | "blue" | "neutral";

export function runStatusTone(status: ScriptRunStatus): BatchStatusTone {
  switch (status) {
    case "succeeded":
      return "mint";
    case "failed":
      return "red";
    case "cancelled":
      return "neutral";
    case "running":
      return "blue";
    case "queued":
      return "amber";
  }
}

/** Servers whose runs failed (for "Re-run failed only"). */
export function failedServerIds(batch: ScriptBatch): string[] {
  return batch.runs.filter((r) => r.status === "failed").map((r) => r.serverId);
}

/** Format a millisecond duration compactly: `450ms`, `2.3s`, `1m 5s`. */
export function formatRunDuration(durationMs: number | undefined): string {
  if (durationMs === undefined || !Number.isFinite(durationMs)) return "—";
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const seconds = durationMs / 1000;
  if (seconds < 60) return `${seconds.toFixed(1).replace(/\.0$/, "")}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m ${rest}s`;
}

/* -------------------------------------------------------------------------- */
/* Output buffers                                                              */
/* -------------------------------------------------------------------------- */

/** Strip ANSI escape sequences (CSI, OSC, and single-char escapes). */
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const CSI_RE = new RegExp(
  `[${ESC}\\u009b][[\\]()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]`,
  "g",
);
const OSC_RE = new RegExp(`${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, "g");

export function stripAnsi(text: string): string {
  // Also remove OSC sequences terminated by BEL or ST (e.g. hyperlinks).
  return text
    .replace(OSC_RE, "")
    .replace(CSI_RE, "")
    .replace(/\r(?!\n)/g, "\n");
}

export interface OutputBuffer {
  /** Retained text (with any omission marker kept as its own line). */
  text: string;
  /** Partial (unterminated) last line, or "" when text ends with a newline. */
  partialLine: string;
  /** Total lines seen (including dropped ones). */
  totalLines: number;
  /** Bytes dropped by the caps, plus omission-marker accounting. */
  omittedBytes: number;
  truncated: boolean;
}

export interface OutputBufferOptions {
  maxLines?: number;
  maxBytes?: number;
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/**
 * Append a chunk to a retained output string, capping at `maxLines` lines
 * (keeping the tail) and `maxBytes` bytes (keeping the tail). A partial
 * last line is preserved so streaming chunks that split mid-line render
 * correctly. When content is dropped an omission marker line
 * (`[... N bytes omitted ...]`) is kept at the top.
 */
export function appendToOutputBuffer(
  current: string,
  chunk: string,
  options: OutputBufferOptions = {},
): OutputBuffer {
  const maxLines = options.maxLines ?? MAX_OUTPUT_LINES;
  const maxBytes = options.maxBytes ?? MAX_OUTPUT_BYTES_PER_RUN;
  const clean = stripAnsi(chunk);
  const combined = current + clean;

  const lines = combined.split("\n");
  const partialLine =
    lines.length > 1 && combined.endsWith("\n") ? "" : (lines[lines.length - 1] ?? "");
  let keptLines = lines;
  let omittedBytes = 0;
  let truncated = false;

  if (lines.length > maxLines) {
    const dropped = lines.slice(0, lines.length - maxLines);
    omittedBytes += byteLength(dropped.join("\n") + "\n");
    keptLines = lines.slice(lines.length - maxLines);
    truncated = true;
  }

  let text = keptLines.join("\n");
  let bytes = byteLength(text);
  if (bytes > maxBytes) {
    // Keep the tail within budget (plus room for the marker line).
    const markerReserve = 48;
    const budget = Math.max(0, maxBytes - markerReserve);
    // Trim whole lines from the front until within budget.
    const kept = text.split("\n");
    while (kept.length > 1 && byteLength(kept.join("\n")) > budget) {
      const droppedLine = kept.shift() ?? "";
      omittedBytes += byteLength(droppedLine) + 1;
      truncated = true;
    }
    text = kept.join("\n");
    if (byteLength(text) > budget) {
      const excess = byteLength(text) - budget;
      omittedBytes += excess;
      text = text.slice(text.length - Math.max(0, budget));
      truncated = true;
    }
    bytes = byteLength(text);
  }

  if (omittedBytes > 0) {
    truncated = true;
    const marker = `[... ${omittedBytes} bytes omitted ...]`;
    // Avoid duplicating a marker that is already the first line.
    if (!text.startsWith("[...")) {
      text = `${marker}\n${text}`;
    } else {
      text = text.replace(/^\[\.\.\. \d+ bytes omitted \.\.\.\]/, marker);
    }
  }

  const totalLines =
    (current ? current.split("\n").length : 0) + clean.split("\n").length - 1;

  return {
    text,
    partialLine,
    totalLines: Math.max(totalLines, keptLines.length),
    omittedBytes,
    truncated,
  };
}

/** Last non-empty line of an output buffer (live tail), "" when none. */
export function lastOutputLine(text: string): string {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (line.trim()) return line;
  }
  return "";
}

/** Omission count parsed from our marker line, when present. */
export function omittedBytesFromMarker(text: string): number {
  const match = /^\[\.\.\. (\d+) bytes omitted \.\.\.\]/.exec(text);
  return match ? Number(match[1]) : 0;
}

/** Byte length helper exported for tests/UI. */
export const outputByteLength = byteLength;

export interface NamedServerLike {
  id: string;
  name: string;
  username?: string;
  host?: string;
  port?: number;
}

/**
 * Ids of servers whose name is shared by at least one other server in the
 * list — those need a `user@host:port` disambiguator in pickers/run lists.
 */
export function duplicateNameServerIds(
  servers: readonly NamedServerLike[],
): Set<string> {
  const counts = new Map<string, number>();
  for (const s of servers) counts.set(s.name, (counts.get(s.name) ?? 0) + 1);
  return new Set(servers.filter((s) => (counts.get(s.name) ?? 0) > 1).map((s) => s.id));
}

/** `user@host:port` label used to tell same-named servers apart. */
export function serverDisambiguation(server: Omit<NamedServerLike, "id">): string {
  const user = server.username ? `${server.username}@` : "";
  const port = server.port !== undefined ? `:${server.port}` : "";
  return `${user}${server.host ?? ""}${port}`;
}

/** Run summary for a server id inside a batch (first match). */
export function runForServer(
  batch: ScriptBatch,
  serverId: string,
): ScriptRunSummary | undefined {
  return batch.runs.find((r) => r.serverId === serverId);
}
