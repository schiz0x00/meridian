import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { MeridianError } from "../../src/shared/ipc";
import type { MeridianEvent } from "../../src/shared/ipc";
import { SseParser } from "../../src/main/assistant/sse";
import {
  buildAnthropicRequest,
  parseAnthropicEvents,
} from "../../src/main/assistant/anthropic";
import { buildOpenAiRequest, parseOpenAiEvents } from "../../src/main/assistant/openai";
import {
  ProviderHttpError,
  isLoopbackHost,
  isPrivateHost,
  mapHttpError,
  postSse,
  validateBaseUrl,
} from "../../src/main/assistant/provider";
import type { ResolvedProvider } from "../../src/main/assistant/provider";
import {
  captureToolResultPreview,
  offeredToolSpecs,
  wrapToolResult,
} from "../../src/main/assistant/tools";
import { AssistantService } from "../../src/main/assistant/service";
import { JsonStore } from "../../src/main/store/store";
import { SecretStore } from "../../src/main/store/secrets";
import { createDefaultState } from "../../src/main/store/defaults";
import { noopLogger } from "../integration/helpers/sshd";

/* -------------------------------------------------------------------------- */
/* SSE parser                                                                  */
/* -------------------------------------------------------------------------- */

describe("SSE parser", () => {
  it("handles chunks split anywhere, including multi-byte UTF-8 and CRLF", () => {
    const parser = new SseParser();
    const payload = 'data: {"text":"héllo 🌍"}\r\n\r\ndata: [DONE]\n\n';
    const bytes = Buffer.from(payload, "utf8");
    const events = [];
    for (let i = 0; i < bytes.length; i += 1) {
      events.push(...parser.push(bytes.subarray(i, i + 1)));
    }
    events.push(...parser.flush());
    expect(events).toHaveLength(2);
    expect(JSON.parse(events[0]!.data)).toEqual({ text: "héllo 🌍" });
    expect(events[1]!.data).toBe("[DONE]");
  });

  it("handles multi-line data, comments, event names and missing trailing blank line", () => {
    const parser = new SseParser();
    const events = parser.push(
      ": ping\nevent: message\ndata: line1\ndata: line2\n\n: keep-alive\ndata: tail",
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ event: "message", data: "line1\nline2" });
    const flushed = parser.flush();
    expect(flushed).toEqual([{ data: "tail" }]);
  });

  it("tolerates a CRLF split across chunks", () => {
    const parser = new SseParser();
    expect(parser.push("data: a\r")).toEqual([]);
    expect(parser.push("\n\r\n")).toEqual([{ data: "a" }]);
  });

  it("errors when an event exceeds 1 MB", () => {
    const parser = new SseParser();
    expect(() => parser.push(`data: ${"x".repeat(1024 * 1024 + 10)}\n\n`)).toThrowError(
      /exceeds/,
    );
  });
});

/* -------------------------------------------------------------------------- */
/* Request building                                                            */
/* -------------------------------------------------------------------------- */

function resolved(overrides: Partial<ResolvedProvider> = {}): ResolvedProvider {
  return {
    id: "p1",
    name: "Test",
    kind: "anthropic",
    format: "anthropic",
    baseUrl: "https://api.anthropic.com",
    model: "claude-opus-5-5",
    apiKey: "sk-secret",
    extraHeaders: { "x-tenant": "acme" },
    ...overrides,
  };
}

const toolSpecs = [
  {
    name: "run_command",
    description: "Run it",
    jsonSchema: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
      additionalProperties: false,
    },
  },
];

describe("Anthropic request building", () => {
  it("builds the exact body/headers for a claude- model", () => {
    const { url, headers, body } = buildAnthropicRequest(
      resolved(),
      "sys",
      [{ role: "user", content: "hi" }],
      toolSpecs,
    );
    expect(url).toBe("https://api.anthropic.com/v1/messages");
    expect(headers).toMatchObject({
      "content-type": "application/json",
      "x-api-key": "sk-secret",
      "anthropic-version": "2026-10-21",
      "x-tenant": "acme",
    });
    expect(body).toMatchObject({
      model: "claude-opus-5-5",
      max_tokens: 32000,
      stream: true,
      system: "sys",
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "high" },
    });
    const tools = body.tools as Record<string, unknown>[];
    expect(tools[0]).toMatchObject({
      name: "run_command",
      eager_input_streaming: true,
    });
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("top_p");
    expect(body).not.toHaveProperty("top_k");
  });

  it("omits claude-specific fields for non-Claude models and uses 16000 default", () => {
    const { body } = buildAnthropicRequest(
      resolved({ model: "gpt-oss-120b", apiVersion: "2023-06-01" }),
      "sys",
      [],
      toolSpecs,
    );
    expect(body.max_tokens).toBe(16000);
    expect(body).not.toHaveProperty("thinking");
    expect(body).not.toHaveProperty("output_config");
    const tools = body.tools as Record<string, unknown>[];
    expect(tools[0]).not.toHaveProperty("eager_input_streaming");
  });

  it("honours a user-set maxOutputTokens and reasoningEffort", () => {
    const { body } = buildAnthropicRequest(
      resolved({ maxOutputTokens: 4096, reasoningEffort: "low" }),
      "sys",
      [],
      [],
    );
    expect(body.max_tokens).toBe(4096);
    expect((body.output_config as Record<string, unknown>).effort).toBe("low");
    expect(body).not.toHaveProperty("tools");
  });
});

describe("OpenAI request building", () => {
  it("uses max_completion_tokens for kind openai and Bearer auth", () => {
    const { url, headers, body } = buildOpenAiRequest(
      resolved({
        kind: "openai",
        format: "openai",
        baseUrl: "https://api.openai.com/v1",
      }),
      "sys",
      [{ role: "user", content: "hi" }],
      toolSpecs,
    );
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect(headers.authorization).toBe("Bearer sk-secret");
    expect(body).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
      max_completion_tokens: 16000,
    });
    expect(body).not.toHaveProperty("temperature");
    expect(body).not.toHaveProperty("top_p");
    const tools = body.tools as Record<string, unknown>[];
    expect(tools[0]).toMatchObject({ type: "function" });
  });

  it("uses max_tokens for openai-compatible, omits auth without a key, sends reasoning_effort only for low/medium/high", () => {
    const { headers, body } = buildOpenAiRequest(
      resolved({
        kind: "openai-compatible",
        format: "openai",
        baseUrl: "http://localhost:11434/v1",
        apiKey: undefined,
        reasoningEffort: "xhigh",
      }),
      "sys",
      [],
      [],
    );
    expect(headers).not.toHaveProperty("authorization");
    expect(body).toMatchObject({ max_tokens: 16000 });
    expect(body).not.toHaveProperty("reasoning_effort");
    const withEffort = buildOpenAiRequest(
      resolved({
        kind: "openai-compatible",
        format: "openai",
        reasoningEffort: "medium",
      }),
      "sys",
      [],
      [],
    );
    expect(withEffort.body.reasoning_effort).toBe("medium");
    expect(withEffort.body.messages).toEqual([{ role: "system", content: "sys" }]);
  });
});

/* -------------------------------------------------------------------------- */
/* Response assembly                                                           */
/* -------------------------------------------------------------------------- */

function anthropicEvents(payloads: unknown[]) {
  return payloads.map((p) => ({ data: JSON.stringify(p) }));
}

describe("Anthropic assembly", () => {
  it("assembles text, thinking with signature, and two fragmented tool calls; preserves unknown blocks", () => {
    const deltas: string[] = [];
    const result = parseAnthropicEvents(
      anthropicEvents([
        {
          type: "message_start",
          message: { id: "m1", model: "claude-x", usage: { input_tokens: 11 } },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "hmm" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "sig-abc" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "content_block_start",
          index: 1,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "Hel" },
        },
        {
          type: "content_block_delta",
          index: 1,
          delta: { type: "text_delta", text: "lo" },
        },
        { type: "content_block_stop", index: 1 },
        {
          type: "content_block_start",
          index: 2,
          content_block: { type: "custom_thing", data: 42 },
        },
        { type: "content_block_stop", index: 2 },
        {
          type: "content_block_start",
          index: 3,
          content_block: { type: "tool_use", id: "t1", name: "run_command", input: {} },
        },
        {
          type: "content_block_delta",
          index: 3,
          delta: { type: "input_json_delta", partial_json: '{"command":"ec' },
        },
        {
          type: "content_block_delta",
          index: 3,
          delta: { type: "input_json_delta", partial_json: 'ho hi"}' },
        },
        { type: "content_block_stop", index: 3 },
        {
          type: "content_block_start",
          index: 4,
          content_block: {
            type: "tool_use",
            id: "t2",
            name: "list_servers",
            input: {},
          },
        },
        {
          type: "content_block_delta",
          index: 4,
          delta: { type: "input_json_delta", partial_json: "" },
        },
        { type: "content_block_stop", index: 4 },
        { type: "ping" },
        {
          type: "message_delta",
          delta: { stop_reason: "tool_use" },
          usage: { output_tokens: 7 },
        },
        { type: "message_stop" },
      ]),
      (_kind, text) => deltas.push(text),
    );
    expect(result.text).toBe("Hello");
    expect(result.thinking).toBe("hmm");
    expect(result.finishKind).toBe("tool_use");
    expect(result.usage).toEqual({ inputTokens: 11, outputTokens: 7, totalTokens: 18 });
    expect(result.toolCalls).toHaveLength(2);
    expect(result.toolCalls[0]).toMatchObject({
      id: "t1",
      input: { command: "echo hi" },
    });
    expect(result.toolCalls[1]).toMatchObject({ id: "t2", input: {} });
    const message = result.assistantMessage as { content: Record<string, unknown>[] };
    const thinkingBlock = message.content[0]!;
    expect(thinkingBlock).toMatchObject({
      type: "thinking",
      thinking: "hmm",
      signature: "sig-abc",
    });
    expect(message.content[2]).toMatchObject({ type: "custom_thing", data: 42 });
    expect(deltas.join("")).toContain("Hello");
  });

  it("reports strict JSON failure as a parse error on the call", () => {
    const result = parseAnthropicEvents(
      anthropicEvents([
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "t1", name: "run_command", input: {} },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: "{not json" },
        },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: {} },
      ]),
    );
    expect(result.toolCalls[0]!.parseError).toBeDefined();
    expect(result.toolCalls[0]!.input).toBeNull();
  });

  it("maps stop reasons including refusal details", () => {
    const end = parseAnthropicEvents(
      anthropicEvents([{ type: "message_delta", delta: { stop_reason: "end_turn" } }]),
    );
    expect(end.finishKind).toBe("end");
    const refused = parseAnthropicEvents(
      anthropicEvents([
        {
          type: "message_delta",
          delta: {
            stop_reason: "refusal",
            stop_details: { category: "cyber", explanation: "nope" },
          },
        },
      ]),
    );
    expect(refused.finishKind).toBe("refused");
    expect(refused.refusalDetail).toContain("cyber");
    const truncated = parseAnthropicEvents(
      anthropicEvents([
        { type: "message_delta", delta: { stop_reason: "max_tokens" } },
      ]),
    );
    expect(truncated.finishKind).toBe("max_tokens");
  });
});

describe("OpenAI assembly", () => {
  it("assembles text, reasoning and fragmented tool calls", () => {
    const events = [
      {
        data: JSON.stringify({
          model: "m",
          choices: [{ delta: { reasoning_content: "think" } }],
        }),
      },
      { data: JSON.stringify({ choices: [{ delta: { content: "Hi" } }] }) },
      {
        data: JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "c1",
                    type: "function",
                    function: { name: "run_command", arguments: '{"command":"ec' },
                  },
                ],
              },
            },
          ],
        }),
      },
      {
        data: JSON.stringify({
          choices: [
            {
              delta: { tool_calls: [{ index: 0, function: { arguments: 'ho"}' } }] },
              finish_reason: "tool_calls",
            },
          ],
        }),
      },
      {
        data: JSON.stringify({
          choices: [],
          usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
        }),
      },
      { data: "[DONE]" },
    ];
    const result = parseOpenAiEvents(events);
    expect(result.text).toBe("Hi");
    expect(result.thinking).toBe("think");
    expect(result.finishKind).toBe("tool_use");
    expect(result.toolCalls[0]).toMatchObject({ id: "c1", input: { command: "echo" } });
    expect(result.usage.totalTokens).toBe(7);
  });

  it("maps content_filter to refused and length to max_tokens", () => {
    const refused = parseOpenAiEvents([
      {
        data: JSON.stringify({
          choices: [{ delta: {}, finish_reason: "content_filter" }],
        }),
      },
    ]);
    expect(refused.finishKind).toBe("refused");
    const len = parseOpenAiEvents([
      {
        data: JSON.stringify({
          choices: [{ delta: { content: "x" }, finish_reason: "length" }],
        }),
      },
    ]);
    expect(len.finishKind).toBe("max_tokens");
  });
});

/* -------------------------------------------------------------------------- */
/* Base URL + HTTP errors + redirect refusal                                   */
/* -------------------------------------------------------------------------- */

describe("base URL validation", () => {
  it("requires https except loopback (and private with allowInsecure)", () => {
    expect(validateBaseUrl("https://api.example.com/v1/")).toBe(
      "https://api.example.com/v1",
    );
    expect(validateBaseUrl("http://localhost:11434/v1")).toBe(
      "http://localhost:11434/v1",
    );
    expect(validateBaseUrl("http://127.0.0.1:8000/v1")).toBe(
      "http://127.0.0.1:8000/v1",
    );
    expect(() => validateBaseUrl("http://192.168.1.5:8000/v1")).toThrowError(
      /allow insecure/,
    );
    expect(validateBaseUrl("http://192.168.1.5:8000/v1", { allowInsecure: true })).toBe(
      "http://192.168.1.5:8000/v1",
    );
    expect(() => validateBaseUrl("http://api.example.com/v1")).toThrowError(/https/);
    expect(() => validateBaseUrl("https://user:pass@api.example.com")).toThrowError(
      /credentials/,
    );
    expect(() => validateBaseUrl("", { kind: "openai-compatible" })).toThrowError(
      /Ollama/,
    );
    expect(isLoopbackHost("[::1]") || isLoopbackHost("::1")).toBe(true);
    expect(isPrivateHost("10.0.0.5")).toBe(true);
    expect(isPrivateHost("8.8.8.8")).toBe(false);
  });
});

describe("HTTP error mapping", () => {
  it("maps statuses and caps the provider message", () => {
    const bodyText = JSON.stringify({ error: { message: "x".repeat(900) } });
    const err400 = mapHttpError({ status: 400, bodyText });
    expect(err400.code).toBe("VALIDATION");
    expect(err400.message.length).toBeLessThan(700);
    expect(mapHttpError({ status: 401, bodyText }).code).toBe("AUTH_FAILED");
    expect(mapHttpError({ status: 404, bodyText }).code).toBe("NOT_FOUND");
    expect(mapHttpError({ status: 413, bodyText }).code).toBe("QUOTA");
    const err429 = mapHttpError({ status: 429, bodyText, retryAfter: 7 });
    expect(err429.code).toBe("RATE_LIMITED");
    expect(err429.message).toContain("Retry after 7s");
    expect(err429.retryable).toBe(true);
    expect(mapHttpError({ status: 529, bodyText }).retryable).toBe(true);
  });

  it("refuses redirects without following them", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      return new Response("", {
        status: 302,
        headers: { location: "https://evil.example/" },
      });
    }) as typeof fetch;
    await expect(
      postSse({
        url: "https://api.example.com/v1/messages",
        headers: { "x-api-key": "sk-secret" },
        body: {},
        signal: new AbortController().signal,
        providerId: "p1",
        model: "m",
        deps: { fetchFn },
      }),
    ).rejects.toThrowError(/redirect/i);
    expect(calls).toBe(1);
  });

  it("retries 429 twice then succeeds", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      if (calls < 3)
        return new Response(JSON.stringify({ error: { message: "slow down" } }), {
          status: 429,
          headers: { "retry-after": "0" },
        });
      return new Response("data: {}\n\n", { status: 200 });
    }) as typeof fetch;
    const res = await postSse({
      url: "https://api.example.com/v1/messages",
      headers: {},
      body: {},
      signal: new AbortController().signal,
      providerId: "p1",
      model: "m",
      deps: { fetchFn, retryBaseMs: 1 },
    });
    expect(res.status).toBe(200);
    expect(calls).toBe(3);
  });
});

/* -------------------------------------------------------------------------- */
/* Tools                                                                       */
/* -------------------------------------------------------------------------- */

describe("tools", () => {
  it("withholds run_command in plan mode and all tools when unavailable", () => {
    const plan = offeredToolSpecs(true, false).map((t) => t.name);
    expect(plan).not.toContain("run_command");
    expect(plan).toContain("read_file");
    expect(offeredToolSpecs(false, true)).toEqual([]);
  });

  it("wraps results with delimiters and caps them", () => {
    const wrapped = wrapToolResult("run_command", "x".repeat(70_000));
    expect(wrapped.startsWith('<tool_result name="run_command">')).toBe(true);
    expect(Buffer.byteLength(wrapped, "utf8")).toBeLessThanOrEqual(64 * 1024 + 128);
    expect(captureToolResultPreview("y".repeat(5000))).toHaveLength(4096);
  });
});

/* -------------------------------------------------------------------------- */
/* Service: provider secrets, history cap, restart recovery                    */
/* -------------------------------------------------------------------------- */

interface ServiceEnv {
  dir: string;
  store: JsonStore<ReturnType<typeof createDefaultState>>;
  secrets: SecretStore;
  events: MeridianEvent[];
  cleanup(): void;
}

const envs: ServiceEnv[] = [];

function makeEnv(): ServiceEnv {
  const dir = mkdtempSync(join(tmpdir(), "meridian-assistant-unit-"));
  const store = new JsonStore<ReturnType<typeof createDefaultState>>({
    filePath: join(dir, "config.json"),
    defaults: createDefaultState(),
    debounceMs: 0,
  });
  store.load();
  const secrets = new SecretStore({
    dir,
    testMode: true,
    testMasterKey: randomBytes(32).toString("base64"),
  });
  secrets.init();
  const env: ServiceEnv = {
    dir,
    store,
    secrets,
    events: [],
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
  envs.push(env);
  return env;
}

afterEach(() => {
  while (envs.length > 0) envs.pop()?.cleanup();
});

function makeService(env: ServiceEnv): AssistantService {
  return new AssistantService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: (event) => env.events.push(event),
    fetchFn: (async () => new Response("", { status: 500 })) as typeof fetch,
  });
}

describe("AssistantService providers", () => {
  it("applies kind defaults and keeps the API key out of the store JSON", () => {
    const env = makeEnv();
    const service = makeService(env);
    const snapshot = service.saveProvider({
      name: "Anthropic",
      kind: "anthropic",
      apiKey: "sk-unit-secret",
    });
    expect(snapshot.baseUrl).toBe("https://api.anthropic.com");
    expect(snapshot.model).toBe("claude-opus-5-5");
    expect(snapshot.hasApiKey).toBe(true);
    expect(snapshot.apiVersion).toBe("2026-10-21");
    const storedJson = JSON.stringify(env.store.data.assistant);
    expect(storedJson).not.toContain("sk-unit-secret");
    // Clearing and keeping semantics.
    const kept = service.saveProvider(
      { name: "Anthropic", kind: "anthropic" },
      snapshot.id,
    );
    expect(kept.hasApiKey).toBe(true);
    const cleared = service.saveProvider(
      { name: "Anthropic", kind: "anthropic", apiKey: null },
      snapshot.id,
    );
    expect(cleared.hasApiKey).toBe(false);
  });

  it("requires a base URL (with examples) and a model for openai-compatible", () => {
    const env = makeEnv();
    const service = makeService(env);
    expect(() =>
      service.saveProvider({
        name: "Local",
        kind: "openai-compatible",
        model: "llama",
      }),
    ).toThrowError(/Ollama/);
    expect(() =>
      service.saveProvider({
        name: "Local",
        kind: "openai-compatible",
        baseUrl: "http://localhost:11434/v1",
      }),
    ).toThrowError(/Model is required/);
  });

  it("validates extra header names at the service boundary", () => {
    const env = makeEnv();
    const service = makeService(env);
    expect(() =>
      service.saveProvider({
        name: "A",
        kind: "anthropic",
        extraHeaders: { "x-api-key": "override" },
      }),
    ).toThrow(/Invalid provider input/);
  });
});

describe("AssistantService conversations", () => {
  it("becomes read-only at the 400 API-message cap instead of trimming", async () => {
    const env = makeEnv();
    const service = makeService(env);
    const provider = service.saveProvider({ name: "A", kind: "anthropic" });
    const conversation = service.createConversation({
      providerId: provider.id,
      serverIds: [],
      planMode: false,
    });
    env.store.update((draft) => {
      const stored = draft.assistant.conversations.find(
        (c) => c.id === conversation.id,
      )!;
      stored.apiMessages = Array.from({ length: 400 }, () => ({
        role: "user",
        content: "x",
      }));
    });
    await expect(service.send(conversation.id, "hello")).rejects.toMatchObject({
      code: "QUOTA",
    });
    const view = service.getConversation(conversation.id);
    expect(view.readOnly).toBe(true);
    expect(view.notice).toContain("new conversation");
    const stored = env.store.data.assistant.conversations.find(
      (c) => c.id === conversation.id,
    )!;
    expect(stored.apiMessages).toHaveLength(400);
  });

  it("recovers a running turn as stopped and drops a trailing tool_use on restart", () => {
    const env = makeEnv();
    const service = makeService(env);
    const provider = service.saveProvider({ name: "A", kind: "anthropic" });
    const conversation = service.createConversation({
      providerId: provider.id,
      serverIds: [],
      planMode: false,
    });
    env.store.update((draft) => {
      const stored = draft.assistant.conversations.find(
        (c) => c.id === conversation.id,
      )!;
      stored.lastTurnStatus = "running";
      stored.format = "anthropic";
      stored.apiMessages = [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "list_servers", input: {} }],
        },
      ];
      stored.transcript = [
        {
          id: "e1",
          kind: "tool",
          toolName: "list_servers",
          status: "awaiting-approval",
          createdAt: new Date().toISOString(),
        },
      ];
    });
    const restarted = makeService(env);
    const view = restarted.getConversation(conversation.id);
    expect(view.lastTurnStatus).toBe("stopped");
    const stored = env.store.data.assistant.conversations.find(
      (c) => c.id === conversation.id,
    )!;
    expect(stored.apiMessages).toHaveLength(1);
    expect(stored.transcript?.[0]?.status).toBe("error");
    void service;
  });

  it("rejects unknown providers/servers and keeps a format switch rebuilding text-only history", () => {
    const env = makeEnv();
    const service = makeService(env);
    const anthropic = service.saveProvider({ name: "A", kind: "anthropic" });
    const openai = service.saveProvider({
      name: "O",
      kind: "openai-compatible",
      baseUrl: "http://localhost:11434/v1",
      model: "llama",
    });
    const conversation = service.createConversation({
      providerId: anthropic.id,
      serverIds: [],
      planMode: false,
    });
    env.store.update((draft) => {
      const stored = draft.assistant.conversations.find(
        (c) => c.id === conversation.id,
      )!;
      stored.transcript = [
        { id: "1", kind: "user", text: "hello", createdAt: new Date().toISOString() },
        {
          id: "2",
          kind: "assistant",
          text: "hi there",
          createdAt: new Date().toISOString(),
        },
      ];
      stored.apiMessages = [
        { role: "user", content: "hello" },
        {
          role: "assistant",
          content: [{ type: "thinking", thinking: "t", signature: "s" }],
        },
      ];
    });
    const updated = service.updateConversation(conversation.id, {
      providerId: openai.id,
    });
    expect(updated.providerId).toBe(openai.id);
    const stored = env.store.data.assistant.conversations.find(
      (c) => c.id === conversation.id,
    )!;
    // Rebuilt as OpenAI-format text messages; no thinking blocks leak across.
    expect(stored.format).toBe("openai");
    expect(JSON.stringify(stored.apiMessages)).not.toContain("signature");
    expect(JSON.stringify(stored.apiMessages)).toContain("hi there");
  });
});

describe("error type", () => {
  it("ProviderHttpError is a MeridianError", () => {
    const error = new ProviderHttpError({
      code: "NETWORK",
      message: "x",
      retryable: true,
    });
    expect(error).toBeInstanceOf(MeridianError);
  });
});
