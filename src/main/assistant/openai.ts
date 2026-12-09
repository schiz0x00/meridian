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
import { streamSseEvents } from "./sse";
import type { SseEvent } from "./sse";

/* -------------------------------------------------------------------------- */
/* Assistant (T8a) — OpenAI chat-completions format adapter                    */
/*                                                                             */
/* POST {baseUrl}/chat/completions, SSE chunks terminated by `data: [DONE]`.   */
/* Tolerates: missing stream_options support (one retry without), servers      */
/* without tool support (one retry without tools, flagged), whole tool calls   */
/* in a single chunk, a missing [DONE], and keep-alive comment lines.          */
/* -------------------------------------------------------------------------- */

export function openAiTokenLimit(
  provider: ResolvedProvider,
  override?: number,
): { field: "max_completion_tokens" | "max_tokens"; value: number } {
  const value = override ?? provider.maxOutputTokens ?? 16000;
  return {
    field: provider.kind === "openai" ? "max_completion_tokens" : "max_tokens",
    value,
  };
}

export function buildOpenAiRequest(
  provider: ResolvedProvider,
  system: string,
  apiMessages: unknown[],
  tools: ToolSpec[],
  opts: { maxTokensOverride?: number; includeUsage?: boolean } = {},
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (provider.apiKey !== undefined && provider.apiKey !== "") {
    headers["authorization"] = `Bearer ${provider.apiKey}`;
  }
  for (const [name, value] of Object.entries(provider.extraHeaders)) {
    headers[name] = value;
  }
  const body: Record<string, unknown> = {
    model: provider.model,
    stream: true,
    messages: [{ role: "system", content: system }, ...apiMessages],
  };
  if (opts.includeUsage !== false) body["stream_options"] = { include_usage: true };
  const limit = openAiTokenLimit(provider, opts.maxTokensOverride);
  body[limit.field] = limit.value;
  if (
    provider.reasoningEffort === "low" ||
    provider.reasoningEffort === "medium" ||
    provider.reasoningEffort === "high"
  ) {
    body["reasoning_effort"] = provider.reasoningEffort;
  }
  if (tools.length > 0) {
    body["tools"] = tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.jsonSchema,
      },
    }));
  }
  return { url: `${provider.baseUrl}/chat/completions`, headers, body };
}

/* -------------------------------------------------------------------------- */
/* Stream assembly (pure, unit-tested)                                         */
/* -------------------------------------------------------------------------- */

interface OpenAiToolState {
  id?: string;
  name?: string;
  arguments: string;
}

interface OpenAiState {
  text: string;
  thinking: string;
  tools: Map<number, OpenAiToolState>;
  finishReason?: string;
  usage: AssistantUsage;
  model?: string;
}

function newState(): OpenAiState {
  return { text: "", thinking: "", tools: new Map(), usage: {} };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function applyUsage(state: OpenAiState, rawUsage: unknown): void {
  const usage = asRecord(rawUsage);
  if (!usage) return;
  const input = num(usage.prompt_tokens) ?? num(usage.input_tokens);
  const output = num(usage.completion_tokens) ?? num(usage.output_tokens);
  const total = num(usage.total_tokens);
  if (input !== undefined) state.usage.inputTokens = input;
  if (output !== undefined) state.usage.outputTokens = output;
  if (total !== undefined) state.usage.totalTokens = total;
  else if (input !== undefined || output !== undefined)
    state.usage.totalTokens = (input ?? 0) + (output ?? 0);
}

function applyOpenAiChunk(
  state: OpenAiState,
  payload: Record<string, unknown>,
  onDelta?: (kind: "text" | "thinking", text: string) => void,
): void {
  if (typeof payload.model === "string") state.model = payload.model;
  applyUsage(state, payload.usage);
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  for (const rawChoice of choices) {
    const choice = asRecord(rawChoice);
    if (!choice) continue;
    if (typeof choice.finish_reason === "string")
      state.finishReason = choice.finish_reason;
    const delta = asRecord(choice.delta);
    if (!delta) continue;
    if (typeof delta.content === "string" && delta.content.length > 0) {
      state.text += delta.content;
      onDelta?.("text", delta.content);
    }
    const reasoning =
      typeof delta.reasoning_content === "string"
        ? delta.reasoning_content
        : typeof delta.reasoning === "string"
          ? delta.reasoning
          : undefined;
    if (reasoning !== undefined && reasoning.length > 0) {
      state.thinking += reasoning;
      onDelta?.("thinking", reasoning);
    }
    const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    toolCalls.forEach((rawCall, position) => {
      const call = asRecord(rawCall);
      if (!call) return;
      const index = num(call.index) ?? position;
      let tool = state.tools.get(index);
      if (!tool) {
        tool = { arguments: "" };
        state.tools.set(index, tool);
      }
      if (typeof call.id === "string" && call.id.length > 0) tool.id = call.id;
      const fn = asRecord(call.function);
      if (typeof fn?.name === "string" && fn.name.length > 0) tool.name = fn.name;
      if (typeof fn?.arguments === "string") tool.arguments += fn.arguments;
    });
  }
}

function finishOpenAiState(state: OpenAiState): TurnResult {
  const indices = [...state.tools.keys()].sort((a, b) => a - b);
  const toolCalls: NormalizedToolCall[] = indices.map((index) => {
    const tool = state.tools.get(index)!;
    const parsed = parseToolInput(tool.arguments);
    return {
      id: tool.id ?? `call_${index}`,
      name: tool.name ?? "",
      rawInput: tool.arguments,
      input: parsed.input,
      ...(parsed.parseError !== undefined ? { parseError: parsed.parseError } : {}),
    };
  });
  let finishKind: FinishKind = "other";
  switch (state.finishReason) {
    case "stop":
      finishKind = "end";
      break;
    case "tool_calls":
      finishKind = "tool_use";
      break;
    case "length":
      finishKind = "max_tokens";
      break;
    case "content_filter":
      finishKind = "refused";
      break;
    default:
      if (state.finishReason === undefined)
        finishKind = toolCalls.length > 0 ? "tool_use" : "end";
      break;
  }
  const assistantMessage: Record<string, unknown> = {
    role: "assistant",
    content: state.text,
  };
  if (toolCalls.length > 0) {
    assistantMessage["tool_calls"] = toolCalls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: call.rawInput },
    }));
  }
  return {
    assistantMessage,
    text: state.text,
    thinking: state.thinking,
    toolCalls,
    finishKind,
    usage: { ...state.usage },
    ...(state.finishReason !== undefined
      ? { rawFinishReason: state.finishReason }
      : {}),
    ...(state.model !== undefined ? { model: state.model } : {}),
  };
}

/** Assemble a full turn from recorded OpenAI SSE events (unit-tested). */
export function parseOpenAiEvents(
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
    if (payload) applyOpenAiChunk(state, payload, onDelta);
  }
  return finishOpenAiState(state);
}

/* -------------------------------------------------------------------------- */
/* Adapter                                                                     */
/* -------------------------------------------------------------------------- */

function mentionsTerm(error: unknown, terms: string[]): boolean {
  if (!(error instanceof ProviderHttpError) || error.status !== 400) return false;
  const haystack = `${error.providerMessage ?? ""} ${error.message}`.toLowerCase();
  return terms.some((term) => haystack.includes(term));
}

export class OpenAiAdapter implements ProviderAdapter {
  readonly format = "openai" as const;

  constructor(
    private readonly provider: ResolvedProvider,
    private readonly deps: PostSseDeps = {},
  ) {}

  encodeUserMessage(text: string): unknown {
    return { role: "user", content: text };
  }

  encodeAssistantTextMessage(text: string): unknown {
    return { role: "assistant", content: text };
  }

  encodeToolResults(outcomes: ToolOutcome[]): unknown[] {
    return outcomes.map((outcome) => ({
      role: "tool",
      tool_call_id: outcome.callId,
      content: outcome.content,
    }));
  }

  private async attempt(
    args: StreamTurnArgs,
    opts: {
      includeUsage: boolean;
      tools: ToolSpec[];
    },
  ): Promise<TurnResult> {
    const { url, headers, body } = buildOpenAiRequest(
      this.provider,
      args.system,
      args.apiMessages,
      opts.tools,
      {
        includeUsage: opts.includeUsage,
        ...(args.maxTokensOverride !== undefined
          ? { maxTokensOverride: args.maxTokensOverride }
          : {}),
      },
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
    for await (const event of streamSseEvents(response.body, args.signal)) {
      if (event.data === "[DONE]") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(event.data) as unknown;
      } catch {
        continue;
      }
      const payload = asRecord(parsed);
      if (payload) applyOpenAiChunk(state, payload, args.onDelta);
    }
    return finishOpenAiState(state);
  }

  async streamTurn(args: StreamTurnArgs): Promise<TurnResult> {
    let includeUsage = true;
    let tools = args.tools;
    let toolsDropped = false;
    for (let pass = 0; pass < 3; pass += 1) {
      try {
        const result = await this.attempt(args, { includeUsage, tools });
        if (toolsDropped) result.toolsUnavailable = true;
        return result;
      } catch (error) {
        if (includeUsage && mentionsTerm(error, ["stream_options"])) {
          includeUsage = false;
          continue;
        }
        if (tools.length > 0 && mentionsTerm(error, ["tool", "function"])) {
          tools = [];
          toolsDropped = true;
          continue;
        }
        throw error;
      }
    }
    throw new MeridianError("INTERNAL", "Provider request failed");
  }
}

export function createOpenAiAdapter(
  provider: ResolvedProvider,
  deps: PostSseDeps = {},
): OpenAiAdapter {
  return new OpenAiAdapter(provider, deps);
}
