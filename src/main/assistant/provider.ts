import { MeridianError } from "../../shared/ipc";
import type { ErrorCode } from "../../shared/ipc";
import type {
  AiProvider,
  AiProviderKind,
  AiProviderFormat,
  AiReasoningEffort,
  AssistantUsage,
} from "../../shared/types";
import { abortError, isAbortError } from "./sse";

// Assistant (T8a) — shared provider plumbing
// Both wire-format adapters are small streaming HTTP clients over the
// global fetch, built by postSse. Secrets (API key, extra header values)
// only ever appear in request headers: logging here is limited to
// provider id, model, status code, token usage and timing.

export interface ResolvedProvider {
  id: string;
  name: string;
  kind: AiProviderKind;
  format: AiProviderFormat;
  baseUrl: string;
  model: string;
  apiKey?: string;
  extraHeaders: Record<string, string>;
  maxOutputTokens?: number;
  apiVersion?: string;
  reasoningEffort?: AiReasoningEffort;
  allowInsecure?: boolean;
}

export function providerFormat(kind: AiProviderKind): AiProviderFormat {
  return kind === "anthropic" ? "anthropic" : "openai";
}

export const KIND_DEFAULTS: Record<
  AiProviderKind,
  { baseUrl: string; model?: string; apiVersion?: string }
> = {
  anthropic: {
    baseUrl: "https://api.anthropic.com",
    model: "claude-opus-5-5",
    apiVersion: "2026-10-21",
  },
  openai: { baseUrl: "https://api.openai.com/v1" },
  "openai-compatible": { baseUrl: "" },
};

export interface ToolSpec {
  name: string;
  description: string;
  jsonSchema: Record<string, unknown>;
}

export interface NormalizedToolCall {
  id: string;
  name: string;
  /** Raw arguments text as streamed (concatenated fragments). */
  rawInput: string;
  /** Strictly parsed JSON input, or null when `parseError` is set. */
  input: unknown;
  parseError?: string;
}

export type FinishKind =
  "end" | "tool_use" | "max_tokens" | "pause_turn" | "refused" | "other";

export interface TurnResult {
  /** Provider-format assistant message, ready to append to the API list. */
  assistantMessage: unknown;
  text: string;
  thinking: string;
  toolCalls: NormalizedToolCall[];
  finishKind: FinishKind;
  rawFinishReason?: string;
  refusalDetail?: string;
  usage: AssistantUsage;
  model?: string;
  /** Set when the server rejected tools and the turn was retried without. */
  toolsUnavailable?: boolean;
}

export interface ToolOutcome {
  callId: string;
  content: string;
  isError: boolean;
}

export interface StreamTurnArgs {
  system: string;
  apiMessages: unknown[];
  tools: ToolSpec[];
  signal: AbortSignal;
  onDelta: (kind: "text" | "thinking", text: string) => void;
  /** Small output cap override (provider test requests). */
  maxTokensOverride?: number;
}

export interface ProviderAdapter {
  readonly format: AiProviderFormat;
  streamTurn(args: StreamTurnArgs): Promise<TurnResult>;
  encodeUserMessage(text: string): unknown;
  encodeAssistantTextMessage(text: string): unknown;
  encodeToolResults(outcomes: ToolOutcome[]): unknown[];
}

/* -------------------------------------------------------------------------- */
/* Errors                                                                      */
/* -------------------------------------------------------------------------- */

export class ProviderHttpError extends MeridianError {
  readonly status?: number;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
  /** Human message extracted from the error body (capped), if any. */
  readonly providerMessage?: string;

  constructor(params: {
    code: ErrorCode;
    message: string;
    status?: number;
    retryable?: boolean;
    retryAfterSeconds?: number;
    providerMessage?: string;
  }) {
    super(params.code, params.message);
    this.status = params.status;
    this.retryable = params.retryable ?? false;
    if (params.retryAfterSeconds !== undefined)
      this.retryAfterSeconds = params.retryAfterSeconds;
    if (params.providerMessage !== undefined)
      this.providerMessage = params.providerMessage;
  }
}

export function extractProviderErrorMessage(bodyText: string): string | undefined {
  try {
    const parsed = JSON.parse(bodyText) as Record<string, unknown>;
    const error = parsed.error;
    if (typeof error === "object" && error !== null) {
      const message = (error as Record<string, unknown>).message;
      if (typeof message === "string" && message.length > 0)
        return message.slice(0, 500);
    }
    if (typeof parsed.message === "string" && parsed.message.length > 0)
      return parsed.message.slice(0, 500);
  } catch {
    // Not JSON: fall through.
  }
  return undefined;
}

export function parseRetryAfterSeconds(value: string | null): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value.trim());
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

/** Map an HTTP error response to a typed provider error. */
export function mapHttpError(params: {
  status: number;
  bodyText: string;
  retryAfter?: number;
}): ProviderHttpError {
  const { status, bodyText } = params;
  const providerMessage = extractProviderErrorMessage(bodyText);
  const detail = providerMessage !== undefined ? `: ${providerMessage}` : "";
  const base = { status, providerMessage, retryAfterSeconds: params.retryAfter };
  switch (status) {
    case 400:
      return new ProviderHttpError({
        ...base,
        code: "VALIDATION",
        message: `Provider rejected the request (400)${detail}`,
      });
    case 401:
    case 403:
      return new ProviderHttpError({
        ...base,
        code: "AUTH_FAILED",
        message: `Provider authentication failed (${status})${detail}`,
      });
    case 404:
      return new ProviderHttpError({
        ...base,
        code: "NOT_FOUND",
        message: `Provider endpoint or model not found (404) — check the base URL and model${detail}`,
      });
    case 413:
      return new ProviderHttpError({
        ...base,
        code: "QUOTA",
        message: `Provider rejected the request as too large (413)${detail}`,
      });
    case 429: {
      const retryNote =
        params.retryAfter !== undefined ? ` Retry after ${params.retryAfter}s.` : "";
      return new ProviderHttpError({
        ...base,
        code: "RATE_LIMITED",
        retryable: true,
        message: `Provider rate limit (429).${retryNote}${detail}`,
      });
    }
    default:
      if (status >= 500) {
        return new ProviderHttpError({
          ...base,
          code: "NETWORK",
          retryable: true,
          message: `Provider error (${status})${detail}`,
        });
      }
      return new ProviderHttpError({
        ...base,
        code: "INTERNAL",
        message: `Provider request failed (${status})${detail}`,
      });
  }
}

/* -------------------------------------------------------------------------- */
/* Base URL validation                                                         */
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
  // IPv6 unique-local (fc00::/7) and link-local (fe80::/10).
  const v6 = host.replace(/^\[|\]$/g, "");
  if (v6.startsWith("fc") || v6.startsWith("fd")) return true;
  if (/^fe[89ab]/.test(v6)) return true;
  return false;
}

const COMPATIBLE_EXAMPLES =
  "examples: https://openrouter.ai/api/v1, http://localhost:11434/v1 (Ollama), " +
  "http://localhost:1234/v1 (LM Studio), http://localhost:8000/v1 (vLLM)";

/**
 * Validate and normalise a provider base URL. https is required, except
 * http to loopback hosts, and http to private-network hosts when the
 * provider explicitly allows insecure transport. No credentials, query or
 * fragment. Trailing slashes are stripped.
 */
export function validateBaseUrl(
  raw: string | undefined,
  opts: { kind?: AiProviderKind; allowInsecure?: boolean } = {},
): string {
  const value = (raw ?? "").trim();
  if (value.length === 0) {
    if (opts.kind === "openai-compatible") {
      throw new MeridianError(
        "VALIDATION",
        `Base URL is required for OpenAI-compatible providers (${COMPATIBLE_EXAMPLES})`,
      );
    }
    throw new MeridianError("VALIDATION", "Base URL must not be empty");
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new MeridianError("VALIDATION", `Invalid base URL '${value.slice(0, 100)}'`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new MeridianError(
      "VALIDATION",
      "Base URL must not contain credentials — put the API key in the key field instead",
    );
  }
  if (url.search !== "" || url.hash !== "") {
    throw new MeridianError(
      "VALIDATION",
      "Base URL must not contain a query string or fragment",
    );
  }
  if (url.protocol === "http:") {
    if (isLoopbackHost(url.hostname)) {
      // allowed
    } else if (isPrivateHost(url.hostname) && opts.allowInsecure === true) {
      // allowed by explicit opt-in
    } else if (isPrivateHost(url.hostname)) {
      throw new MeridianError(
        "VALIDATION",
        "Plain http:// is only allowed for loopback hosts, or for private-network hosts when 'allow insecure' is enabled",
      );
    } else {
      throw new MeridianError(
        "VALIDATION",
        "Plain http:// is not allowed for public hosts — use https:// (http:// is allowed for localhost and private-network hosts with 'allow insecure' enabled)",
      );
    }
  } else if (url.protocol !== "https:") {
    throw new MeridianError(
      "VALIDATION",
      `Base URL must use https:// (got ${url.protocol})`,
    );
  }
  return url.href.replace(/\/+$/, "");
}

/** Defaults applied on provider create (kind-based). */
export function applyKindDefaults(
  kind: AiProviderKind,
  input: { baseUrl?: string; model?: string; apiVersion?: string },
): { baseUrl: string; model: string; apiVersion?: string } {
  const defaults = KIND_DEFAULTS[kind];
  const baseUrl = validateBaseUrl(input.baseUrl ?? defaults.baseUrl, { kind });
  const model = (input.model ?? defaults.model ?? "").trim();
  if (model.length === 0) {
    throw new MeridianError(
      "VALIDATION",
      kind === "openai-compatible"
        ? `Model is required for OpenAI-compatible providers (free-text model id, e.g. the id your endpoint serves; ${COMPATIBLE_EXAMPLES})`
        : "Model must not be empty",
    );
  }
  const apiVersion =
    kind === "anthropic" ? (input.apiVersion ?? defaults.apiVersion) : input.apiVersion;
  return {
    baseUrl,
    model,
    ...(apiVersion !== undefined ? { apiVersion } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Streaming HTTP POST with bounded pre-byte retries                           */
/* -------------------------------------------------------------------------- */

export type FetchFn = typeof fetch;

export interface PostSseDeps {
  fetchFn?: FetchFn;
  /** Logs provider id / model / status / timing only — never bodies or headers. */
  logger?: ProviderLogger;
  /** Base delay for retry backoff; tests may shrink it. */
  retryBaseMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const MAX_RETRIES = 2;

/**
 * POST and return the streaming response. Retries (max 2, backoff) only
 * connection failures before the first byte and 429/5xx/529 responses —
 * i.e. only before any content could have been streamed to the caller.
 * Redirects are never followed (`manual`), so an API key can never be
 * carried to a different origin.
 */
export async function postSse(params: {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  signal: AbortSignal;
  providerId: string;
  model: string;
  deps?: PostSseDeps;
}): Promise<Response> {
  const fetchFn = params.deps?.fetchFn ?? fetch;
  const sleep = params.deps?.sleep ?? defaultSleep;
  const baseMs = params.deps?.retryBaseMs ?? 300;
  let lastError: ProviderHttpError | null = null;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    if (params.signal.aborted) throw abortError();
    const started = Date.now();
    let response: Response;
    try {
      response = await fetchFn(params.url, {
        method: "POST",
        headers: params.headers,
        body: JSON.stringify(params.body),
        redirect: "manual",
        signal: params.signal,
      });
    } catch (error) {
      if (isAbortError(error) || params.signal.aborted) throw abortError();
      lastError = new ProviderHttpError({
        code: "NETWORK",
        retryable: true,
        message: `Could not connect to the provider: ${error instanceof Error ? error.message : String(error)}`,
      });
      if (attempt < MAX_RETRIES) {
        await sleep(baseMs * 2 ** attempt, params.signal);
        continue;
      }
      throw lastError;
    }

    if (response.status >= 300 && response.status < 400) {
      try {
        await response.body?.cancel();
      } catch {
        // best effort
      }
      throw new ProviderHttpError({
        code: "NETWORK",
        status: response.status,
        message:
          "Provider responded with a redirect, which was refused (redirects are never followed, to avoid sending your API key to another origin)",
      });
    }

    if (response.status === 200) {
      params.deps?.logger?.info("assistant provider request", {
        providerId: params.providerId,
        model: params.model,
        status: response.status,
        durationMs: Date.now() - started,
      });
      return response;
    }

    const bodyText = await response.text().catch(() => "");
    const retryAfter = parseRetryAfterSeconds(response.headers.get("retry-after"));
    const mapped = mapHttpError({ status: response.status, bodyText, retryAfter });
    params.deps?.logger?.warn("assistant provider request failed", {
      providerId: params.providerId,
      model: params.model,
      status: response.status,
      durationMs: Date.now() - started,
    });
    lastError = mapped;
    if (mapped.retryable && attempt < MAX_RETRIES) {
      const waitMs =
        retryAfter !== undefined
          ? Math.min(retryAfter * 1000, 5000)
          : baseMs * 2 ** attempt;
      await sleep(waitMs, params.signal);
      continue;
    }
    throw mapped;
  }
  throw lastError ?? new MeridianError("INTERNAL", "Provider request failed");
}

/** Strictly parse a tool-call arguments string (empty string means {}). */
export function parseToolInput(raw: string): { input: unknown; parseError?: string } {
  if (raw.trim().length === 0) return { input: {} };
  try {
    return { input: JSON.parse(raw) as unknown };
  } catch (error) {
    return {
      input: null,
      parseError: `Invalid JSON arguments from model: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** Resolve a stored provider record + secrets into request-ready fields. */
export function resolveProvider(
  provider: AiProvider,
  secrets: {
    get(ref: string): string | null;
  },
): ResolvedProvider {
  const apiKey =
    provider.apiKeyRef !== undefined
      ? (secrets.get(provider.apiKeyRef) ?? undefined)
      : undefined;
  const extraHeaders: Record<string, string> = {};
  for (const [name, ref] of Object.entries(provider.extraHeaderRefs ?? {})) {
    const value = secrets.get(ref);
    if (value !== null && value !== undefined) extraHeaders[name] = value;
  }
  const resolved: ResolvedProvider = {
    id: provider.id,
    name: provider.name,
    kind: provider.kind,
    format: providerFormat(provider.kind),
    baseUrl: provider.baseUrl,
    model: provider.model,
    extraHeaders,
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(provider.maxOutputTokens !== undefined
      ? { maxOutputTokens: provider.maxOutputTokens }
      : {}),
    ...(provider.apiVersion !== undefined ? { apiVersion: provider.apiVersion } : {}),
    ...(provider.reasoningEffort !== undefined
      ? { reasoningEffort: provider.reasoningEffort }
      : {}),
    ...(provider.allowInsecure !== undefined
      ? { allowInsecure: provider.allowInsecure }
      : {}),
  };
  return resolved;
}

export interface ProviderLogger {
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
}
