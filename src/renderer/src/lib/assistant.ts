import type { AiProviderInput } from "@shared/schemas";
import { isValidExtraHeaderName } from "@shared/schemas";
import type {
  AiProviderFormat,
  AiProviderKind,
  AiProviderSnapshot,
  AiReasoningEffort,
  AssistantConversationSummary,
  AssistantToolStatus,
  AssistantTranscriptEntry,
  AssistantTurnStatus,
  AssistantUsage,
} from "@shared/types";

/** Pure helpers for the Assistant UI. No React, no IPC: safe to unit test. */

export function providerFormat(kind: AiProviderKind): AiProviderFormat {
  return kind === "anthropic" ? "anthropic" : "openai";
}

export function formatLabel(format: AiProviderFormat): string {
  return format === "anthropic" ? "Anthropic format" : "OpenAI format";
}

export function kindLabel(kind: AiProviderKind): string {
  switch (kind) {
    case "anthropic":
      return "Anthropic";
    case "openai":
      return "OpenAI";
    case "openai-compatible":
      return "OpenAI-compatible";
  }
  return String(kind);
}

/** Host portion of a URL for display (no credentials/query). */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Only http:/https: links may open externally. */
export function isSafeExternalUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* Base URL validation (mirrors main-process validateBaseUrl)                  */
/* -------------------------------------------------------------------------- */

function parseIpv4(host: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts : null;
}

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host === "[::1]") return true;
  const v4 = parseIpv4(host);
  return v4 !== null && v4[0] === 127;
}

export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (isLoopbackHost(host)) return true;
  const v4 = parseIpv4(host);
  if (v4) {
    const [a, b] = v4 as [number, number, number, number];
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  const v6 = host.replace(/^\[|\]$/g, "");
  if (v6.startsWith("fc") || v6.startsWith("fd")) return true;
  if (/^fe[89ab]/.test(v6)) return true;
  return false;
}

export const COMPATIBLE_EXAMPLES =
  "examples: https://openrouter.ai/api/v1, http://localhost:11434/v1 (Ollama), " +
  "http://localhost:1234/v1 (LM Studio), http://localhost:8000/v1 (vLLM)";

/** Returns validation error message or null. Mirrors backend messages. */
export function validateBaseUrlMessage(
  raw: string,
  opts: { kind?: AiProviderKind; allowInsecure?: boolean } = {},
): string | null {
  const value = raw.trim();
  if (value.length === 0) {
    if (opts.kind === "openai-compatible") {
      return `Base URL is required for OpenAI-compatible providers (${COMPATIBLE_EXAMPLES})`;
    }
    return "Base URL must not be empty";
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `Invalid base URL '${value.slice(0, 100)}'`;
  }
  if (url.username !== "" || url.password !== "") {
    return "Base URL must not contain credentials — put the API key in the key field instead";
  }
  if (url.search !== "" || url.hash !== "") {
    return "Base URL must not contain a query string or fragment";
  }
  if (url.protocol === "http:") {
    if (isLoopbackHost(url.hostname)) return null;
    if (isPrivateHost(url.hostname) && opts.allowInsecure === true) return null;
    if (isPrivateHost(url.hostname)) {
      return "Plain http:// is only allowed for loopback hosts, or for private-network hosts when 'allow insecure' is enabled";
    }
    return "Plain http:// is not allowed for public hosts — use https:// (http:// is allowed for localhost and private-network hosts with 'allow insecure' enabled)";
  }
  if (url.protocol !== "https:") {
    return `Base URL must use https:// (got ${url.protocol})`;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Presets                                                                     */
/* -------------------------------------------------------------------------- */

export interface ProviderPreset {
  id: string;
  label: string;
  description: string;
  kind: AiProviderKind;
  baseUrl: string;
  model: string;
  modelSuggestion?: string;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  {
    id: "anthropic-api",
    label: "Anthropic API",
    description: "Anthropic Messages format at api.anthropic.com",
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com",
    model: "claude-opus-5-5",
    modelSuggestion: "claude-opus-5-5",
  },
  {
    id: "openai-api",
    label: "OpenAI API",
    description: "OpenAI chat-completions format at api.openai.com",
    kind: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "",
    modelSuggestion: "e.g. gpt-5",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    description: "OpenAI format via openrouter.ai",
    kind: "openai-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    model: "",
    modelSuggestion: "e.g. anthropic/claude-opus-5-5",
  },
  {
    id: "ollama",
    label: "Ollama (local)",
    description: "Local Ollama server, OpenAI format",
    kind: "openai-compatible",
    baseUrl: "http://localhost:11434/v1",
    model: "",
    modelSuggestion: "e.g. llama3.1",
  },
  {
    id: "lm-studio",
    label: "LM Studio (local)",
    description: "Local LM Studio server, OpenAI format",
    kind: "openai-compatible",
    baseUrl: "http://localhost:1234/v1",
    model: "",
    modelSuggestion: "the model id LM Studio is serving",
  },
  {
    id: "custom-anthropic",
    label: "Custom Anthropic-compatible",
    description: "Any endpoint speaking the Anthropic Messages format",
    kind: "anthropic",
    baseUrl: "",
    model: "",
  },
  {
    id: "custom-openai",
    label: "Custom OpenAI-compatible",
    description: "Any endpoint speaking the OpenAI chat-completions format",
    kind: "openai-compatible",
    baseUrl: "",
    model: "",
  },
];

/* -------------------------------------------------------------------------- */
/* Provider form <-> input                                                     */
/* -------------------------------------------------------------------------- */

export interface ExtraHeaderRow {
  name: string;
  value: string;
}

export interface ProviderFormState {
  name: string;
  kind: AiProviderKind;
  baseUrl: string;
  model: string;
  /** "" = keep (when editing) / no key (when creating). */
  apiKey: string;
  clearApiKey: boolean;
  enabled: boolean;
  maxOutputTokens: string;
  apiVersion: string;
  reasoningEffort: string;
  allowInsecure: boolean;
  extraHeaders: ExtraHeaderRow[];
}

export type ProviderFormErrors = Partial<Record<string, string>>;

export function emptyProviderForm(preset?: ProviderPreset): ProviderFormState {
  return {
    name: preset?.label ?? "",
    kind: preset?.kind ?? "anthropic",
    baseUrl: preset?.baseUrl ?? "",
    model: preset?.model ?? "",
    apiKey: "",
    clearApiKey: false,
    enabled: true,
    maxOutputTokens: "",
    apiVersion: "",
    reasoningEffort: "",
    allowInsecure: false,
    extraHeaders: [],
  };
}

export function providerFormFromSnapshot(p: AiProviderSnapshot): ProviderFormState {
  return {
    name: p.name,
    kind: p.kind,
    baseUrl: p.baseUrl,
    model: p.model,
    apiKey: "",
    clearApiKey: false,
    enabled: p.enabled,
    maxOutputTokens: p.maxOutputTokens !== undefined ? String(p.maxOutputTokens) : "",
    apiVersion: p.apiVersion ?? "",
    reasoningEffort: p.reasoningEffort ?? "",
    allowInsecure: p.allowInsecure ?? false,
    extraHeaders: (p.extraHeaderNames ?? []).map((name) => ({ name, value: "" })),
  };
}

export function validateProviderForm(state: ProviderFormState): ProviderFormErrors {
  const errors: ProviderFormErrors = {};
  if (!state.name.trim()) errors.name = "Name is required";
  else if (state.name.trim().length > 120)
    errors.name = "Name must be at most 120 characters";

  const urlErr = validateBaseUrlMessage(state.baseUrl, {
    kind: state.kind,
    allowInsecure: state.allowInsecure,
  });
  // On create/edit both need a URL in the form (preset/backend defaults fill
  // anthropic/openai, but the form always shows a value; require non-empty
  // semantics by validating what is shown — empty only allowed if kind has
  // backend default AND form untouched? We require explicit URL except we
  // mirror backend: empty valid only for anthropic/openai kinds).
  if (urlErr) errors.baseUrl = urlErr;

  if (!state.model.trim()) {
    errors.model =
      state.kind === "openai-compatible"
        ? `Model is required for OpenAI-compatible providers (free-text model id, e.g. the id your endpoint serves; ${COMPATIBLE_EXAMPLES})`
        : "Model is required";
  } else if (state.model.trim().length > 255) {
    errors.model = "Model must be at most 255 characters";
  }

  if (state.apiKey.length > 4096) errors.apiKey = "API key is too long";

  if (state.maxOutputTokens.trim()) {
    const n = Number(state.maxOutputTokens.trim());
    if (!Number.isInteger(n) || n < 1 || n > 200_000) {
      errors.maxOutputTokens =
        "Max output tokens must be a whole number between 1 and 200000";
    }
  }
  if (state.apiVersion.trim() && state.apiVersion.trim().length > 64) {
    errors.apiVersion = "API version must be at most 64 characters";
  }
  const rows = state.extraHeaders.filter((r) => r.name.trim() || r.value.trim());
  if (rows.length > 10) errors.extraHeaders = "At most 10 extra headers are allowed";
  const seen = new Set<string>();
  for (const row of rows) {
    const name = row.name.trim();
    if (!name) {
      errors.extraHeaders = "Extra header name is required";
      break;
    }
    if (!isValidExtraHeaderName(name)) {
      errors.extraHeaders =
        "Extra header names must be valid HTTP header names and must not override reserved headers (authorization, content-type, x-api-key, anthropic-version, host)";
      break;
    }
    if (seen.has(name.toLowerCase())) {
      errors.extraHeaders = `Duplicate extra header '${name}'`;
      break;
    }
    seen.add(name.toLowerCase());
    if (!row.value || /[\r\n\0]/.test(row.value)) {
      errors.extraHeaders = `Extra header '${name}' needs a value without line breaks`;
      break;
    }
    if (row.value.length > 4096) {
      errors.extraHeaders = `Extra header '${name}' value is too long`;
      break;
    }
  }
  return errors;
}

export function providerFormToInput(
  state: ProviderFormState,
  opts: { editing: boolean },
): AiProviderInput {
  const input: AiProviderInput = {
    name: state.name.trim(),
    kind: state.kind,
    baseUrl: state.baseUrl.trim() || undefined,
    model: state.model.trim() || undefined,
    enabled: state.enabled,
  };
  if (state.clearApiKey) input.apiKey = null;
  else if (state.apiKey) input.apiKey = state.apiKey;

  if (state.maxOutputTokens.trim()) {
    input.maxOutputTokens = Number(state.maxOutputTokens.trim());
  } else if (opts.editing) {
    // backend: omitted keeps existing; cannot clear numeric via input schema
    // (no nullable) — leave omitted.
  }
  if (state.kind === "anthropic" && state.apiVersion.trim()) {
    input.apiVersion = state.apiVersion.trim();
  }
  if (state.reasoningEffort) {
    input.reasoningEffort = state.reasoningEffort as AiReasoningEffort;
  }
  input.allowInsecure = state.allowInsecure;

  const rows = state.extraHeaders.filter((r) => r.name.trim() && r.value);
  if (rows.length > 0) {
    const obj: Record<string, string> = {};
    for (const r of rows) obj[r.name.trim()] = r.value;
    input.extraHeaders = obj;
  } else if (opts.editing && state.extraHeaders.length === 0) {
    // Only clear when user removed all rows that existed; caller decides via
    // clearExtraHeaders flag — handled by explicit param below.
  }
  return input;
}

/* -------------------------------------------------------------------------- */
/* Conversation grouping                                                       */
/* -------------------------------------------------------------------------- */

export interface ConversationGroup {
  label: string;
  items: AssistantConversationSummary[];
}

function dayLabel(iso: string, now: Date): string {
  const d = new Date(iso);
  const startOf = (x: Date): number =>
    new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOf(now) - startOf(d)) / 86_400_000);
  if (diffDays <= 0) return "Today";
  if (diffDays === 1) return "Yesterday";
  if (diffDays < 7) return "Last 7 days";
  if (diffDays < 30) return "Last 30 days";
  return d.toLocaleDateString(undefined, { year: "numeric", month: "long" });
}

export function groupConversationsByDate(
  items: readonly AssistantConversationSummary[],
  now: Date = new Date(),
): ConversationGroup[] {
  const sorted = [...items].sort(
    (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
  );
  const order: string[] = [];
  const map = new Map<string, AssistantConversationSummary[]>();
  for (const item of sorted) {
    const label = dayLabel(item.updatedAt, now);
    if (!map.has(label)) {
      map.set(label, []);
      order.push(label);
    }
    map.get(label)!.push(item);
  }
  return order.map((label) => ({ label, items: map.get(label)! }));
}

/* -------------------------------------------------------------------------- */
/* Transcript -> render blocks                                                 */
/* -------------------------------------------------------------------------- */

export type RenderBlock =
  | { type: "user"; entry: AssistantTranscriptEntry }
  | {
      type: "assistant";
      entry: AssistantTranscriptEntry;
      tools: AssistantTranscriptEntry[];
    }
  | { type: "tool"; entry: AssistantTranscriptEntry }
  | { type: "error"; entry: AssistantTranscriptEntry };

export function transcriptToRenderBlocks(
  transcript: readonly AssistantTranscriptEntry[],
): RenderBlock[] {
  const blocks: RenderBlock[] = [];
  for (const entry of transcript) {
    if (entry.kind === "tool") {
      const last = blocks[blocks.length - 1];
      if (last?.type === "assistant") last.tools.push(entry);
      else blocks.push({ type: "tool", entry });
    } else if (entry.kind === "assistant") {
      blocks.push({ type: "assistant", entry, tools: [] });
    } else if (entry.kind === "user") {
      blocks.push({ type: "user", entry });
    } else {
      blocks.push({ type: "error", entry });
    }
  }
  return blocks;
}

/* -------------------------------------------------------------------------- */
/* Status labels / tones                                                       */
/* -------------------------------------------------------------------------- */

export function turnStatusLabel(status: AssistantTurnStatus): string {
  switch (status) {
    case "running":
      return "Running";
    case "done":
      return "Done";
    case "stopped":
      return "Stopped";
    case "error":
      return "Error";
    case "refused":
      return "Declined";
    case "truncated":
      return "Truncated";
  }
}

export type Tone = "neutral" | "mint" | "amber" | "red" | "blue" | "violet" | "accent";

export function turnStatusTone(status: AssistantTurnStatus): Tone {
  switch (status) {
    case "running":
      return "blue";
    case "done":
      return "mint";
    case "stopped":
      return "neutral";
    case "error":
      return "red";
    case "refused":
      return "amber";
    case "truncated":
      return "amber";
  }
}

export function toolStatusLabel(status: AssistantToolStatus): string {
  switch (status) {
    case "awaiting-approval":
      return "Awaiting approval";
    case "running":
      return "Running";
    case "done":
      return "Done";
    case "error":
      return "Error";
    case "denied":
      return "Denied";
  }
}

export function toolStatusTone(status: AssistantToolStatus): Tone {
  switch (status) {
    case "awaiting-approval":
      return "amber";
    case "running":
      return "blue";
    case "done":
      return "mint";
    case "error":
      return "red";
    case "denied":
      return "neutral";
  }
}

export function toolPlainName(toolName: string): string {
  switch (toolName) {
    case "run_command":
      return "Run command";
    case "read_file":
      return "Read file";
    case "list_servers":
      return "List servers";
    case "get_server_metrics":
      return "Server metrics";
    case "list_containers":
      return "List containers";
    default:
      return toolName;
  }
}

/* -------------------------------------------------------------------------- */
/* Usage                                                                       */
/* -------------------------------------------------------------------------- */

export function formatUsage(usage: AssistantUsage | undefined): string {
  if (!usage) return "";
  const parts: string[] = [];
  if (usage.inputTokens !== undefined) parts.push(`${usage.inputTokens} in`);
  if (usage.outputTokens !== undefined) parts.push(`${usage.outputTokens} out`);
  if (
    usage.totalTokens !== undefined &&
    usage.inputTokens === undefined &&
    usage.outputTokens === undefined
  ) {
    parts.push(`${usage.totalTokens} tokens`);
  }
  return parts.length ? parts.join(" · ") : "";
}

export function hasPendingApproval(
  tools: readonly { status?: AssistantToolStatus }[],
): boolean {
  return tools.some((t) => t.status === "awaiting-approval");
}

/* -------------------------------------------------------------------------- */
/* GFM pipe tables (pre-pass; no markdown plugin available)                    */
/* -------------------------------------------------------------------------- */

export type TableAlign = "left" | "center" | "right" | null;

export interface ParsedTable {
  headers: string[];
  aligns: TableAlign[];
  rows: string[][];
}

export type MarkdownSegment =
  { type: "markdown"; text: string } | { type: "table"; table: ParsedTable };

/**
 * Split a row on unescaped pipes that are not inside inline code spans.
 * `\|` becomes a literal `|` in the cell text. Leading/trailing empty
 * cells from outer pipes are dropped.
 */
export function splitTableRow(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let inCode = false;
  let escaped = false;
  for (const ch of line) {
    if (escaped) {
      current += ch === "|" ? "|" : `\\${ch}`;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (escaped) current += "\\";
  cells.push(current);
  // Drop the empty cells produced by leading/trailing outer pipes.
  if (cells.length > 1 && cells[0]!.trim() === "") cells.shift();
  if (cells.length > 1 && cells[cells.length - 1]!.trim() === "") cells.pop();
  return cells.map((c) => c.trim());
}

function parseDelimiterRow(line: string): TableAlign[] | null {
  if (!line.includes("-")) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const aligns: TableAlign[] = [];
  for (const cell of cells) {
    const m = /^(:?)-+(:?)$/.exec(cell);
    if (!m) return null;
    aligns.push(
      m[1] === ":" && m[2] === ":"
        ? "center"
        : m[2] === ":"
          ? "right"
          : m[1] === ":"
            ? "left"
            : null,
    );
  }
  return aligns;
}

function fenceMarker(line: string): string | null {
  const m = /^\s*(```|~~~)/.exec(line);
  return m ? m[1]! : null;
}

/**
 * Split markdown text into plain-markdown and GFM-table segments.
 * Only exact matches convert: a header row containing `|`, a delimiter
 * row with the same cell count, then body rows containing `|`. Anything
 * else (including fenced code) stays plain markdown. A table whose
 * delimiter row has arrived but whose body is still streaming (partial
 * last row) converts immediately, so it never flickers back to raw text.
 */
export function splitMarkdownTables(text: string): MarkdownSegment[] {
  const lines = text.split("\n");
  const segments: MarkdownSegment[] = [];
  let buffer: string[] = [];
  const flushBuffer = (): void => {
    if (buffer.length > 0) {
      segments.push({ type: "markdown", text: buffer.join("\n") });
      buffer = [];
    }
  };

  let i = 0;
  let activeFence: string | null = null;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = fenceMarker(line);
    if (fence) {
      buffer.push(line);
      activeFence =
        activeFence === fence ? null : activeFence === null ? fence : activeFence;
      i += 1;
      continue;
    }
    if (activeFence === null && line.includes("|") && i + 1 < lines.length) {
      const aligns = parseDelimiterRow(lines[i + 1]!);
      const headers = splitTableRow(line);
      if (aligns && aligns.length === headers.length && headers.length > 0) {
        flushBuffer();
        const rows: string[][] = [];
        i += 2;
        while (i < lines.length) {
          const rowLine = lines[i]!;
          if (rowLine.trim() === "" || !rowLine.includes("|") || fenceMarker(rowLine))
            break;
          const cells = splitTableRow(rowLine);
          const padded = headers.map((_, idx) => cells[idx] ?? "");
          rows.push(padded);
          i += 1;
        }
        segments.push({ type: "table", table: { headers, aligns, rows } });
        continue;
      }
    }
    buffer.push(line);
    i += 1;
  }
  flushBuffer();
  return segments;
}

/** Inline tokens for a table cell: code, links, bold, italic, plain text. */
export type InlineToken =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "bold"; text: string }
  | { type: "italic"; text: string }
  | { type: "link"; text: string; href: string };

const INLINE_RE =
  /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*|\b_[^_\s][^_]*_\b)|(\[[^\]]*\]\([^)\s]+\))/g;

export function tokenizeInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE_RE)) {
    const index = match.index ?? 0;
    if (index > last) tokens.push({ type: "text", text: text.slice(last, index) });
    const raw = match[0];
    if (match[1]) tokens.push({ type: "code", text: raw.slice(1, -1) });
    else if (match[2]) tokens.push({ type: "bold", text: raw.slice(2, -2) });
    else if (match[3]) {
      const inner = raw.startsWith("*") || raw.startsWith("_") ? raw.slice(1, -1) : raw;
      tokens.push({ type: "italic", text: inner });
    } else if (match[4]) {
      const m = /^\[([^\]]*)\]\(([^)\s]+)\)$/.exec(raw);
      if (m) tokens.push({ type: "link", text: m[1]!, href: m[2]! });
      else tokens.push({ type: "text", text: raw });
    }
    last = index + raw.length;
  }
  if (last < text.length) tokens.push({ type: "text", text: text.slice(last) });
  return tokens;
}
