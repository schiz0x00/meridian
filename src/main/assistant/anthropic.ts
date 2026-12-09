import { MeridianError } from "../../shared/ipc";
import type { AssistantUsage } from "../../shared/types";
import { ProviderHttpError, parseToolInput, postSse } from "./provider";
import type {
  FinishKind,
  NormalizedToolCall,
  PostSseDeps,
  ProviderAdapter,
  ResolvedProvider,
  StreamTurnArgs,
  ToolOutcome,
  ToolSpec,
  TurnResult,
} from "./provider";
import { isAbortError, streamSseEvents } from "./sse";
import type { SseEvent } from "./sse";

/* -------------------------------------------------------------------------- */
/* Assistant (T8a) — Anthropic Messages API format adapter                     */
/*                                                                             */
/* POST {baseUrl}/v1/messages, SSE streaming. Assembled assistant content      */
/* (thinking blocks with signatures, unknown blocks verbatim) is history: it   */
/* is appended unchanged and resent unchanged.                                 */
/* -------------------------------------------------------------------------- */

export function isClaudeModel(model: string): boolean {
  return model.startsWith("claude-");
}

export function anthropicMaxTokens(
  provider: ResolvedProvider,
  override?: number,
): number {
  if (override !== undefined) return override;
  if (provider.maxOutputTokens !== undefined) return provider.maxOutputTokens;
  return isClaudeModel(provider.model) ? 32000 : 16000;
}

export function buildAnthropicRequest(
  provider: ResolvedProvider,
  system: string,
  apiMessages: unknown[],
  tools: ToolSpec[],
  opts: { maxTokensOverride?: number } = {},
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "anthropic-version": provider.apiVersion ?? "2026-10-21",
  };
  if (provider.apiKey !== undefined && provider.apiKey !== "") {
    headers["x-api-key"] = provider.apiKey;
  }
  for (const [name, value] of Object.entries(provider.extraHeaders)) {
    headers[name] = value;
  }
  const claude = isClaudeModel(provider.model);
  const toolDefs = tools.map((tool) => {
    const def: Record<string, unknown> = {
      name: tool.name,
      description: tool.description,
      input_schema: tool.jsonSchema,
    };
    if (claude) def["eager_input_streaming"] = true;
    return def;
  });
  const body: Record<string, unknown> = {
    model: provider.model,
    max_tokens: anthropicMaxTokens(provider, opts.maxTokensOverride),
    stream: true,
    system,
    messages: apiMessages,
  };
  if (toolDefs.length > 0) body["tools"] = toolDefs;
  if (claude) {
    body["thinking"] = { type: "adaptive", display: "summarized" };
    body["output_config"] = { effort: provider.reasoningEffort ?? "high" };
  }
  return { url: `${provider.baseUrl}/v1/messages`, headers, body };
}

/* -------------------------------------------------------------------------- */
/* Stream assembly (pure, unit-tested)                                         */
/* -------------------------------------------------------------------------- */

type BlockMap = Map<number, Record<string, unknown>>;

interface AnthropicState {
  blocks: BlockMap;
  rawJson: Map<number, string>;
  usage: AssistantUsage;
  model?: string;
  messageId?: string;
  stopReason?: string;
  stopDetails?: string;
}

function newState(): AnthropicState {
  return { blocks: new Map(), rawJson: new Map(), usage: {} };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function applyAnthropicEvent(
  state: AnthropicState,
  payload: Record<string, unknown>,
  onDelta?: (kind: "text" | "thinking", text: string) => void,
): void {
  const type = typeof payload.type === "string" ? payload.type : "";
  switch (type) {
    case "message_start": {
      const message = asRecord(payload.message);
      if (message) {
        if (typeof message.id === "string") state.messageId = message.id;
        if (typeof message.model === "string") state.model = message.model;
        const usage = asRecord(message.usage);
        const input = num(usage?.input_tokens);
        if (input !== undefined) state.usage.inputTokens = input;
      }
      break;
    }
    case "content_block_start": {
      const index = num(payload.index);
      const block = asRecord(payload.content_block);
      if (index !== undefined && block) {
        state.blocks.set(index, structuredClone(block));
        if (block.type === "tool_use") state.rawJson.set(index, "");
      }
      break;
    }
    case "content_block_delta": {
      const index = num(payload.index);
      const delta = asRecord(payload.delta);
      if (index === undefined || !delta) break;
      const block = state.blocks.get(index);
      const deltaType = typeof delta.type === "string" ? delta.type : "";
      if (deltaType === "text_delta" && typeof delta.text === "string") {
        if (block) {
          const current = typeof block.text === "string" ? block.text : "";
          block.text = current + delta.text;
        }
        onDelta?.("text", delta.text);
      } else if (deltaType === "thinking_delta" && typeof delta.thinking === "string") {
        if (block) {
          const current = typeof block.thinking === "string" ? block.thinking : "";
          block.thinking = current + delta.thinking;
        }
        onDelta?.("thinking", delta.thinking);
      } else if (
        deltaType === "signature_delta" &&
        typeof delta.signature === "string"
      ) {
        if (block) {
          const current = typeof block.signature === "string" ? block.signature : "";
          block.signature = current + delta.signature;
        }
      } else if (
        deltaType === "input_json_delta" &&
        typeof delta.partial_json === "string"
      ) {
        const current = state.rawJson.get(index) ?? "";
        state.rawJson.set(index, current + delta.partial_json);
      }
      // Unknown delta types are ignored for display.
      break;
    }
    case "content_block_stop":
      break;
    case "message_delta": {
      const delta = asRecord(payload.delta);
      if (typeof delta?.stop_reason === "string") state.stopReason = delta.stop_reason;
      const details = asRecord(delta?.stop_details);
      if (details) {
        const category =
          typeof details.category === "string" ? details.category : undefined;
        const explanation =
          typeof details.explanation === "string" ? details.explanation : undefined;
        const parts = [category, explanation].filter(
          (v): v is string => v !== undefined && v.length > 0,
        );
        if (parts.length > 0) state.stopDetails = parts.join(": ");
      }
      const usage = asRecord(payload.usage);
      const output = num(usage?.output_tokens);
      if (output !== undefined) state.usage.outputTokens = output;
      break;
    }
    case "message_stop":
    case "ping":
      break;
    case "error": {
      const error = asRecord(payload.error);
      const message =
        typeof error?.message === "string"
          ? error.message.slice(0, 500)
          : "Provider error";
      throw new ProviderHttpError({ code: "INTERNAL", message });
    }
    default:
      // Unknown event types are ignored for display.
      break;
  }
}

function finishAnthropicState(state: AnthropicState): TurnResult {
  const indices = [...state.blocks.keys()].sort((a, b) => a - b);
  const content: Record<string, unknown>[] = [];
  const toolCalls: NormalizedToolCall[] = [];
  let text = "";
  let thinking = "";
  for (const index of indices) {
    const block = state.blocks.get(index)!;
    if (block.type === "text") {
      text += typeof block.text === "string" ? block.text : "";
    } else if (block.type === "thinking") {
      thinking += typeof block.thinking === "string" ? block.thinking : "";
    } else if (block.type === "tool_use") {
      const raw = state.rawJson.get(index) ?? "";
      const parsed = parseToolInput(raw);
      block.input = parsed.input ?? {};
      const call: NormalizedToolCall = {
        id: typeof block.id === "string" ? block.id : "",
        name: typeof block.name === "string" ? block.name : "",
        rawInput: raw,
        input: parsed.input,
        ...(parsed.parseError !== undefined ? { parseError: parsed.parseError } : {}),
      };
      toolCalls.push(call);
    }
    content.push(block);
  }
  const usage: AssistantUsage = { ...state.usage };
  if (usage.inputTokens !== undefined || usage.outputTokens !== undefined) {
    usage.totalTokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
  }
  let finishKind: FinishKind = "other";
  switch (state.stopReason) {
    case "end_turn":
    case "stop_sequence":
      finishKind = "end";
      break;
    case "tool_use":
      finishKind = "tool_use";
      break;
    case "max_tokens":
      finishKind = "max_tokens";
      break;
    case "pause_turn":
      finishKind = "pause_turn";
      break;
    case "refusal":
      finishKind = "refused";
      break;
    default:
      if (state.stopReason === undefined) finishKind = "end";
      break;
  }
  const result: TurnResult = {
    assistantMessage: { role: "assistant", content },
    text,
    thinking,
    toolCalls,
    finishKind,
    usage,
    ...(state.stopReason !== undefined ? { rawFinishReason: state.stopReason } : {}),
    ...(state.model !== undefined ? { model: state.model } : {}),
    ...(finishKind === "refused" && state.stopDetails !== undefined
      ? { refusalDetail: state.stopDetails }
      : {}),
  };
  return result;
}

/**
 * Assemble a full turn from recorded Anthropic SSE events (unit-tested).
 * `data` payloads that are not JSON objects are skipped.
 */
export function parseAnthropicEvents(
  events: SseEvent[],
  onDelta?: (kind: "text" | "thinking", text: string) => void,
): TurnResult {
  const state = newState();
  for (const event of events) {
    if (event.data === "[DONE]") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(event.data) as unknown;
    } catch {
      continue;
    }
    const payload = asRecord(parsed);
    if (payload) applyAnthropicEvent(state, payload, onDelta);
  }
  return finishAnthropicState(state);
}

/* -------------------------------------------------------------------------- */
/* Adapter                                                                     */
/* -------------------------------------------------------------------------- */

export class AnthropicAdapter implements ProviderAdapter {
  readonly format = "anthropic" as const;

  constructor(
    private readonly provider: ResolvedProvider,
    private readonly deps: PostSseDeps = {},
  ) {}

  encodeUserMessage(text: string): unknown {
    return { role: "user", content: text };
  }

  encodeAssistantTextMessage(text: string): unknown {
    return { role: "assistant", content: [{ type: "text", text }] };
  }

  encodeToolResults(outcomes: ToolOutcome[]): unknown[] {
    return [
      {
        role: "user",
        content: outcomes.map((outcome) => ({
          type: "tool_result",
          tool_use_id: outcome.callId,
          ...(outcome.isError ? { is_error: true } : {}),
          content: outcome.content,
        })),
      },
    ];
  }

  async streamTurn(args: StreamTurnArgs): Promise<TurnResult> {
    const started = Date.now();
    const { url, headers, body } = buildAnthropicRequest(
      this.provider,
      args.system,
      args.apiMessages,
      args.tools,
      args.maxTokensOverride !== undefined
        ? { maxTokensOverride: args.maxTokensOverride }
        : {},
    );
    const response = await postSse({
      url,
      headers,
      body,
      signal: args.signal,
      providerId: this.provider.id,
      model: this.provider.model,
      deps: this.deps,
    });
    if (!response.body) {
      throw new MeridianError("INTERNAL", "Provider returned an empty response body");
    }
    const state = newState();
    try {
      for await (const event of streamSseEvents(response.body, args.signal)) {
        if (event.data === "[DONE]") continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(event.data) as unknown;
        } catch {
          continue;
        }
        const payload = asRecord(parsed);
        if (payload) applyAnthropicEvent(state, payload, args.onDelta);
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      throw error;
    }
    const result = finishAnthropicState(state);
    void started;
    return result;
  }
}

export function createAnthropicAdapter(
  provider: ResolvedProvider,
  deps: PostSseDeps = {},
): AnthropicAdapter {
  return new AnthropicAdapter(provider, deps);
}
