import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MeridianEvent } from "../../src/shared/ipc";
import type { ServerInput } from "../../src/shared/schemas";
import { AssistantService } from "../../src/main/assistant/service";
import { ContainerService } from "../../src/main/containers/service";
import { InventoryService } from "../../src/main/services/inventory";
import { KeyService } from "../../src/main/services/keys";
import { SftpService } from "../../src/main/sftp/service";
import { ConnectionManager } from "../../src/main/ssh/connection-manager";
import { acceptHostKey } from "../../src/main/ssh/host-keys";
import {
  SSHD_HOST,
  SSHD_PORT,
  SSHD_USER,
  createTestEnv,
  ensureSshd,
  noopLogger,
  readFixturePrivateKey,
  type TestEnv,
} from "./helpers/sshd";

/**
 * Integration tests for the AI assistant backend: a scripted fake provider
 * (node:http on 127.0.0.1) speaking BOTH wire formats, plus the local sshd
 * fixture for real tool execution. Files only inside the mkdtemp env dir.
 */

const suffix = randomBytes(4).toString("hex");
const ANTHROPIC_KEY = "sk-anthropic-test-key";
const OPENAI_KEY = "sk-openai-test-key";

type Format = "anthropic" | "openai";

interface RecordedRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  bodyText: string;
  json: Record<string, unknown> | null;
}

type Step = (rec: RecordedRequest, res: ServerResponse) => void | Promise<void>;

let env: TestEnv;
let workDir: string;
let fake: Server;
let fakeUrl = "";
let evil: Server;
let evilHits: RecordedRequest[] = [];
let assistant: AssistantService;
let connectionManager: ConnectionManager;
let sftp: SftpService;
let containers: ContainerService;
let serverIds: string[] = [];
let outOfScopeId = "";
let anthropicProviderId = "";
let openaiProviderId = "";
const events: MeridianEvent[] = [];
const requests: RecordedRequest[] = [];
let steps: Step[] = [];

function baseInput(overrides: Partial<ServerInput> = {}): ServerInput {
  return {
    name: "fixture",
    host: SSHD_HOST,
    port: SSHD_PORT,
    username: SSHD_USER,
    authType: "key",
    groupIds: [],
    tags: [],
    notes: "",
    terminalType: "ssh",
    sftpDefaultDir: "/",
    metricsEnabled: false,
    containersEnabled: false,
    containerRuntime: "docker",
    agentForwarding: false,
    keepaliveSeconds: 30,
    hiddenDisks: [],
    ...overrides,
  };
}

async function writeAwkward(res: ServerResponse, text: string): Promise<void> {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const buf = Buffer.from(text, "utf8");
  for (let i = 0; i < buf.length; i += 7) {
    res.write(buf.subarray(i, i + 7));
    await new Promise((r) => setTimeout(r, 1));
  }
  res.end();
}

function sseText(eventsPayload: unknown[]): string {
  return eventsPayload
    .map((p) => {
      const type = (p as { type?: string }).type;
      return `${type ? `event: ${type}\n` : ""}data: ${JSON.stringify(p)}\n\n`;
    })
    .join("");
}

function anthropicTextStep(text: string, stopReason = "end_turn"): Step {
  return async (_rec, res) => {
    await writeAwkward(
      res,
      sseText([
        {
          type: "message_start",
          message: {
            id: "msg_1",
            model: "claude-opus-5-5",
            usage: { input_tokens: 10 },
          },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
        { type: "content_block_stop", index: 0 },
        { type: "ping" },
        {
          type: "message_delta",
          delta: { stop_reason: stopReason },
          usage: { output_tokens: 5 },
        },
        { type: "message_stop" },
      ]),
    );
  };
}

interface ScriptedCall {
  id: string;
  name: string;
  input?: unknown;
  rawInput?: string;
}

function bodyOf(rec: RecordedRequest): Record<string, unknown> {
  return rec.json ?? {};
}

function anthropicToolStep(
  calls: ScriptedCall[],
  opts: { stopReason?: string; thinking?: string; refusalDetail?: boolean } = {},
): Step {
  return async (_rec, res) => {
    const payloads: unknown[] = [
      {
        type: "message_start",
        message: { id: "msg_2", model: "claude-opus-5-5", usage: { input_tokens: 12 } },
      },
    ];
    let index = 0;
    if (opts.thinking !== undefined) {
      payloads.push(
        {
          type: "content_block_start",
          index,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "thinking_delta", thinking: opts.thinking },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "signature_delta", signature: "sig-XYZ-123" },
        },
        { type: "content_block_stop", index },
      );
      index += 1;
    }
    for (const call of calls) {
      const raw = call.rawInput ?? JSON.stringify(call.input);
      const cut = Math.max(1, Math.floor(raw.length / 2));
      payloads.push(
        {
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: call.id, name: call.name, input: {} },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: raw.slice(0, cut) },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: raw.slice(cut) },
        },
        { type: "content_block_stop", index },
      );
      index += 1;
    }
    const delta: Record<string, unknown> = {
      stop_reason: opts.stopReason ?? "tool_use",
    };
    if (opts.refusalDetail === true)
      delta.stop_details = { category: "cyber", explanation: "refused for testing" };
    payloads.push(
      { type: "message_delta", delta, usage: { output_tokens: 9 } },
      { type: "message_stop" },
    );
    await writeAwkward(res, sseText(payloads));
  };
}

function openaiTextStep(text: string): Step {
  return async (_rec, res) => {
    const half = Math.ceil(text.length / 2);
    const body = [
      `data: ${JSON.stringify({ model: "fake-model", choices: [{ delta: { content: text.slice(0, half) } }] })}\n\n`,
      `: ping\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(half) }, finish_reason: "stop" }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`,
      `data: [DONE]\n\n`,
    ].join("");
    await writeAwkward(res, body);
  };
}

function openaiToolStep(
  calls: ScriptedCall[],
  opts: { finishReason?: string } = {},
): Step {
  return async (_rec, res) => {
    const chunks: string[] = [];
    calls.forEach((call, index) => {
      const raw = call.rawInput ?? JSON.stringify(call.input);
      const cut = Math.max(1, Math.floor(raw.length / 2));
      chunks.push(
        `data: ${JSON.stringify({
          model: "fake-model",
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index,
                    id: call.id,
                    type: "function",
                    function: { name: call.name, arguments: raw.slice(0, cut) },
                  },
                ],
              },
            },
          ],
        })}\n\n`,
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [{ index, function: { arguments: raw.slice(cut) } }],
              },
            },
          ],
        })}\n\n`,
      );
    });
    chunks.push(
      `data: ${JSON.stringify({
        choices: [{ delta: {}, finish_reason: opts.finishReason ?? "tool_calls" }],
      })}\n\n`,
      `data: [DONE]\n\n`,
    );
    await writeAwkward(res, chunks.join(""));
  };
}

function textStep(format: Format, text: string): Step {
  return format === "anthropic" ? anthropicTextStep(text) : openaiTextStep(text);
}

function toolStep(
  format: Format,
  calls: ScriptedCall[],
  opts?: {
    stopReason?: string;
    finishReason?: string;
    thinking?: string;
    refusalDetail?: boolean;
  },
): Step {
  if (format === "anthropic") return anthropicToolStep(calls, opts);
  return openaiToolStep(calls, { finishReason: opts?.finishReason });
}

function jsonStep(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Step {
  return (_rec, res) => {
    res.writeHead(status, { "content-type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
}

async function waitFor<T>(
  find: () => T | undefined,
  label: string,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = find();
    if (hit !== undefined) return hit;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

type TurnEvent = Extract<MeridianEvent, { type: "assistant:turn" }>;
type ToolEvent = Extract<MeridianEvent, { type: "assistant:tool" }>;

async function waitTurn(turnId: string, fromIndex = 0): Promise<TurnEvent> {
  return waitFor(
    () =>
      events
        .slice(fromIndex)
        .find(
          (e): e is TurnEvent =>
            e.type === "assistant:turn" &&
            e.turnId === turnId &&
            e.status !== "running",
        ),
    `turn ${turnId} completion`,
  );
}

async function waitApproval(fromIndex = 0): Promise<ToolEvent> {
  return waitFor(
    () =>
      events
        .slice(fromIndex)
        .find(
          (e): e is ToolEvent =>
            e.type === "assistant:tool" && e.call.status === "awaiting-approval",
        ),
    "approval request",
  );
}

async function sendAndWait(
  conversationId: string,
  text: string,
): Promise<{ turnId: string; turn: TurnEvent; eventMark: number; reqMark: number }> {
  const eventMark = events.length;
  const reqMark = requests.length;
  const { turnId } = await assistant.send(conversationId, text);
  const turn = await waitTurn(turnId, eventMark);
  return { turnId, turn, eventMark, reqMark };
}

function newConversation(format: Format, planMode = false): string {
  const view = assistant.createConversation({
    providerId: format === "anthropic" ? anthropicProviderId : openaiProviderId,
    serverIds: [serverIds[0]!, serverIds[1]!],
    planMode,
  });
  return view.id;
}

/** Tool-result contents of the last recorded request, in wire order. */
function lastResults(
  format: Format,
): Array<{ id: string; content: string; isError?: boolean }> {
  const rec = requests[requests.length - 1]!;
  const messages = (rec.json?.messages ?? []) as Record<string, unknown>[];
  if (format === "anthropic") {
    const last = messages[messages.length - 1]!;
    const content = (last.content as Record<string, unknown>[]) ?? [];
    return content
      .filter((b) => b.type === "tool_result")
      .map((b) => ({
        id: String(b.tool_use_id),
        content: String(b.content),
        ...(b.is_error === true ? { isError: true } : {}),
      }));
  }
  return messages
    .filter((m) => m.role === "tool")
    .map((m) => ({ id: String(m.tool_call_id), content: String(m.content) }));
}

beforeAll(async () => {
  await ensureSshd();
  env = createTestEnv();
  workDir = join(env.dir, "work");
  mkdirSync(workDir, { recursive: true });
  writeFileSync(join(workDir, "hello.txt"), "file-contents-123\nsecond line\n");

  // Fake provider + redirect target on loopback.
  fake = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        const bodyText = Buffer.concat(chunks).toString("utf8");
        let json: Record<string, unknown> | null = null;
        try {
          json = JSON.parse(bodyText) as Record<string, unknown>;
        } catch {
          json = null;
        }
        const rec: RecordedRequest = {
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          bodyText,
          json,
        };
        requests.push(rec);
        const step = steps.shift();
        try {
          if (step) await step(rec, res);
          else {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "no scripted step" } }));
          }
        } catch {
          try {
            res.destroy();
          } catch {
            // best effort
          }
        }
      })();
    });
  });
  await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
  const fakePort = (fake.address() as { port: number }).port;
  fakeUrl = `http://127.0.0.1:${fakePort}`;

  evil = createServer((req, res) => {
    evilHits.push({
      method: req.method ?? "",
      url: req.url ?? "",
      headers: req.headers,
      bodyText: "",
      json: null,
    });
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("evil");
  });
  await new Promise<void>((resolve) => evil.listen(0, "127.0.0.1", resolve));
  const evilPort = (evil.address() as { port: number }).port;

  connectionManager = new ConnectionManager({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    connectTimeoutMs: 4000,
    idleMs: 60_000,
  });
  const inventory = new InventoryService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: () => {},
    connectionManager,
    connectTimeoutMs: 4000,
  });
  const keys = new KeyService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: () => {},
    connectionManager,
  });
  const imported = keys.import({
    name: "fixture",
    privateKey: readFixturePrivateKey(),
  });

  serverIds = [];
  for (let i = 0; i < 2; i += 1) {
    const server = inventory.createServer(
      baseInput({ keyId: imported.id, name: `assistant-fixture-${i}` }),
    );
    serverIds.push(server.id);
  }
  const out = inventory.createServer(
    baseInput({ keyId: imported.id, name: "assistant-out-of-scope" }),
  );
  outOfScopeId = out.id;

  const probe = await inventory.probeServer({
    ...baseInput({ keyId: imported.id, name: "assistant-fixture-0" }),
    serverId: serverIds[0]!,
  });
  expect(probe.hostKey).not.toBeNull();
  env.store.update((draft) => {
    draft.knownHosts = acceptHostKey(draft, probe.hostKey!, false);
  });

  sftp = new SftpService({
    store: env.store,
    logger: noopLogger,
    emit: () => {},
    connectionManager,
  });
  containers = new ContainerService({
    store: env.store,
    logger: noopLogger,
    emit: () => {},
    connectionManager,
  });

  assistant = new AssistantService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: (event) => events.push(event),
    connectionManager,
    sftpService: sftp,
    containersService: containers,
    metricsService: { getSnapshots: () => [] },
    retryBaseMs: 10,
  });

  const anthropicProvider = assistant.saveProvider({
    name: "Fake Anthropic",
    kind: "anthropic",
    baseUrl: fakeUrl,
    model: "claude-opus-5-5",
    apiKey: ANTHROPIC_KEY,
    extraHeaders: { "x-tenant": "acme" },
  });
  anthropicProviderId = anthropicProvider.id;
  const openaiProvider = assistant.saveProvider({
    name: "Fake OpenAI-compatible",
    kind: "openai-compatible",
    baseUrl: fakeUrl,
    model: "fake-model",
    apiKey: OPENAI_KEY,
  });
  openaiProviderId = openaiProvider.id;
  void evilPort;
}, 120_000);

afterAll(async () => {
  await assistant?.shutdown().catch(() => undefined);
  await sftp?.shutdown().catch(() => undefined);
  await containers?.shutdown().catch(() => undefined);
  await connectionManager?.shutdown().catch(() => undefined);
  await new Promise<void>((resolve) => fake?.close(() => resolve()));
  await new Promise<void>((resolve) => evil?.close(() => resolve()));
  env?.cleanup();
}, 60_000);

const FORMATS: Format[] = ["anthropic", "openai"];

describe.each(FORMATS)("assistant over %s wire format", (format) => {
  it("plain streamed answer: deltas arrive before turn end, wire shape asserted", async () => {
    const conversationId = newConversation(format);
    steps = [textStep(format, "Hello from fake")];
    const reqMark = requests.length;
    const { turn, eventMark } = await sendAndWait(conversationId, "say hello");
    expect(turn.status).toBe("done");
    const slice = events.slice(eventMark);
    const firstDelta = slice.findIndex(
      (e) => e.type === "assistant:delta" && e.kind === "text",
    );
    const turnEnd = slice.findIndex(
      (e) => e.type === "assistant:turn" && e.status === "done",
    );
    expect(firstDelta).toBeGreaterThanOrEqual(0);
    expect(turnEnd).toBeGreaterThan(firstDelta);
    const rec = requests[reqMark]!;
    expect(rec.bodyText).not.toContain("temperature");
    if (format === "anthropic") {
      expect(rec.url).toBe("/v1/messages");
      expect(rec.headers["x-api-key"]).toBe(ANTHROPIC_KEY);
      expect(rec.headers["anthropic-version"]).toBeTruthy();
      expect(rec.headers["x-tenant"]).toBe("acme");
      expect(bodyOf(rec).max_tokens).toBe(32000);
      expect(bodyOf(rec).thinking).toEqual({ type: "adaptive", display: "summarized" });
    } else {
      expect(rec.url).toBe("/chat/completions");
      expect(rec.headers.authorization).toBe(`Bearer ${OPENAI_KEY}`);
      expect(bodyOf(rec).stream_options).toEqual({ include_usage: true });
      expect(bodyOf(rec).max_tokens).toBe(16000);
      const names = (bodyOf(rec).tools as Array<{ function: { name: string } }>).map(
        (t) => t.function.name,
      );
      expect(names).toContain("run_command");
    }
    const view = assistant.getConversation(conversationId);
    expect(view.transcript.map((t) => t.text)).toContain("Hello from fake");
  }, 60_000);

  it("run_command → approval → really runs on the fixture → result sent back in wire shape", async () => {
    const conversationId = newConversation(format);
    steps = [
      toolStep(format, [
        {
          id: "call-run-1",
          name: "run_command",
          input: {
            serverId: serverIds[0],
            command: "echo ok-$((6*7))",
            reason: "prove arithmetic",
          },
        },
      ]),
      textStep(format, "The answer is 42"),
    ];
    const eventMark = events.length;
    const { turnId } = await assistant.send(conversationId, "run the echo");
    const approval = await waitApproval(eventMark);
    expect(approval.call.toolName).toBe("run_command");
    expect(approval.call.serverName).toBe("assistant-fixture-0");
    expect(approval.call.command).toBe("echo ok-$((6*7))");
    expect(approval.call.reason).toBe("prove arithmetic");
    await assistant.resolveTool(approval.call.requestId, "approve");
    const turn = await waitTurn(turnId, eventMark);
    expect(turn.status).toBe("done");
    const results = lastResults(format);
    expect(results).toHaveLength(1);
    expect(results[0]!.id).toBe("call-run-1");
    expect(results[0]!.content).toContain("ok-42");
    expect(results[0]!.content).toContain('<tool_result name="run_command">');
  }, 60_000);

  it("deny path: command never runs and the denial (with note) goes back", async () => {
    const conversationId = newConversation(format);
    const markerFile = join(workDir, `denied-${format}-${suffix}.txt`);
    steps = [
      toolStep(format, [
        {
          id: "call-deny-1",
          name: "run_command",
          input: {
            serverId: serverIds[0],
            command: `echo ran > ${markerFile}`,
            reason: "write a marker",
          },
        },
      ]),
      textStep(format, "Understood, not running it"),
    ];
    const eventMark = events.length;
    const { turnId } = await assistant.send(conversationId, "write the marker");
    const approval = await waitApproval(eventMark);
    await assistant.resolveTool(approval.call.requestId, "deny", "not today");
    const turn = await waitTurn(turnId, eventMark);
    expect(turn.status).toBe("done");
    expect(existsSync(markerFile)).toBe(false);
    const results = lastResults(format);
    expect(results[0]!.content).toContain("The user declined this action");
    expect(results[0]!.content).toContain("not today");
    if (format === "anthropic") expect(results[0]!.isError).toBe(true);
  }, 60_000);

  it("two parallel calls: in-scope list_servers runs, out-of-scope serverId errors without approval", async () => {
    const conversationId = newConversation(format);
    steps = [
      toolStep(format, [
        { id: "call-list", name: "list_servers", input: {} },
        {
          id: "call-metrics",
          name: "get_server_metrics",
          input: { serverId: outOfScopeId },
        },
      ]),
      textStep(format, "scoped summary done"),
    ];
    const { turn } = await sendAndWait(conversationId, "compare servers");
    expect(turn.status).toBe("done");
    const results = lastResults(format);
    expect(results).toHaveLength(2);
    expect(results[0]!.content).toContain("assistant-fixture-0");
    expect(results[0]!.content).not.toContain("assistant-out-of-scope");
    expect(results[1]!.content).toContain("outside this conversation");
  }, 60_000);

  it("read_file of a temp-dir file (approval, then contents returned)", async () => {
    const conversationId = newConversation(format);
    const path = join(workDir, "hello.txt");
    steps = [
      toolStep(format, [
        { id: "call-read", name: "read_file", input: { serverId: serverIds[1], path } },
      ]),
      textStep(format, "file read complete"),
    ];
    const eventMark = events.length;
    const { turnId } = await assistant.send(conversationId, "read the hello file");
    const approval = await waitApproval(eventMark);
    expect(approval.call.path).toBe(path);
    await assistant.resolveTool(approval.call.requestId, "approve");
    const turn = await waitTurn(turnId, eventMark);
    expect(turn.status).toBe("done");
    expect(lastResults(format)[0]!.content).toContain("file-contents-123");
    expect(lastResults(format)[0]!.content).toContain("second line");
  }, 60_000);

  it("HTTP 401 fails the turn without retries", async () => {
    const conversationId = newConversation(format);
    steps = [jsonStep(401, { error: { message: "invalid api key" } })];
    const reqMark = requests.length;
    const { turn } = await sendAndWait(conversationId, "hello?");
    expect(turn.status).toBe("error");
    expect(turn.error).toContain("authentication failed");
    expect(requests.length - reqMark).toBe(1);
  }, 60_000);

  it("HTTP 429 is retried and then succeeds", async () => {
    const conversationId = newConversation(format);
    steps = [
      jsonStep(429, { error: { message: "rate limited" } }, { "retry-after": "0" }),
      textStep(format, "after retry"),
    ];
    const reqMark = requests.length;
    const { turn } = await sendAndWait(conversationId, "hello?");
    expect(turn.status).toBe("done");
    expect(requests.length - reqMark).toBe(2);
  }, 60_000);

  it("refusal / content_filter ends refused and never runs its tool call", async () => {
    const conversationId = newConversation(format);
    const markerFile = join(workDir, `refused-${format}-${suffix}.txt`);
    steps =
      format === "anthropic"
        ? [
            anthropicToolStep(
              [
                {
                  id: "call-refused",
                  name: "run_command",
                  input: {
                    serverId: serverIds[0],
                    command: `echo ran > ${markerFile}`,
                    reason: "should not happen",
                  },
                },
              ],
              { stopReason: "refusal", refusalDetail: true },
            ),
          ]
        : [
            openaiToolStep(
              [
                {
                  id: "call-refused",
                  name: "run_command",
                  input: {
                    serverId: serverIds[0],
                    command: `echo ran > ${markerFile}`,
                    reason: "should not happen",
                  },
                },
              ],
              { finishReason: "content_filter" },
            ),
          ];
    const { turn } = await sendAndWait(conversationId, "do the bad thing");
    expect(turn.status).toBe("refused");
    expect(existsSync(markerFile)).toBe(false);
  }, 60_000);

  it("output limit with a pending tool call does not run tools and ends with an error", async () => {
    const conversationId = newConversation(format);
    steps = [
      toolStep(
        format,
        [
          {
            id: "call-trunc",
            name: "run_command",
            input: {
              serverId: serverIds[0],
              command: "echo should-not-run",
              reason: "truncated call",
            },
          },
        ],
        format === "anthropic"
          ? { stopReason: "max_tokens" }
          : { finishReason: "length" },
      ),
      textStep(format, "recovered after truncation"),
    ];
    const { turn } = await sendAndWait(conversationId, "run it");
    expect(turn.status).toBe("error");
    expect(turn.error).toContain("Output limit reached");
    const again = await sendAndWait(conversationId, "are you still there");
    expect(again.turn.status).toBe("done");
  }, 60_000);

  it("malformed tool JSON becomes an error result, then the turn completes", async () => {
    const conversationId = newConversation(format);
    steps = [
      toolStep(format, [
        { id: "call-bad", name: "run_command", rawInput: "{not json" },
      ]),
      textStep(format, "handled the bad call"),
    ];
    const { turn } = await sendAndWait(conversationId, "run something");
    expect(turn.status).toBe("done");
    const results = lastResults(format);
    expect(results[0]!.content).toContain("invalid");
  }, 60_000);
});

it("plan mode never offers run_command (anthropic)", async () => {
  const conversationId = newConversation("anthropic", true);
  steps = [anthropicTextStep("plan only")];
  const reqMark = requests.length;
  const { turn } = await sendAndWait(conversationId, "propose a cleanup");
  expect(turn.status).toBe("done");
  const rec = requests[reqMark]!;
  const names = (bodyOf(rec).tools as Array<{ name: string }>).map((t) => t.name);
  expect(names).not.toContain("run_command");
  expect(names).toContain("list_servers");
  expect(bodyOf(rec).system).toContain("Plan mode is on");
}, 60_000);

it("stop mid-stream leaves a valid list and the next send works (anthropic)", async () => {
  const conversationId = newConversation("anthropic");
  const hangStep: Step = async (_rec, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      sseText([
        {
          type: "message_start",
          message: { id: "m", model: "claude-opus-5-5", usage: { input_tokens: 1 } },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "partial slow answer" },
        },
      ]),
    );
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 15_000);
      timer.unref?.();
      res.on("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  };
  steps = [hangStep];
  const eventMark = events.length;
  const { turnId } = await assistant.send(conversationId, "answer slowly");
  await waitFor(
    () =>
      events
        .slice(eventMark)
        .find((e) => e.type === "assistant:delta" && e.turnId === turnId),
    "first delta",
  );
  await assistant.stop(conversationId);
  const turn = await waitTurn(turnId, eventMark);
  expect(turn.status).toBe("stopped");
  const view = assistant.getConversation(conversationId);
  const assistantEntry = view.transcript.find((t) => t.kind === "assistant");
  expect(assistantEntry?.stopped).toBe(true);
  expect(assistantEntry?.text).toContain("partial slow");

  steps = [anthropicTextStep("after stop")];
  const reqMark = requests.length;
  const again = await sendAndWait(conversationId, "continue please");
  expect(again.turn.status).toBe("done");
  const messages = bodyOf(requests[reqMark]!).messages as Array<
    Record<string, unknown>
  >;
  const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
  // No dangling tool_use: the discarded partial was never appended.
  expect(JSON.stringify(lastAssistant ?? {})).not.toContain("tool_use");
}, 60_000);

it("500 after partial output fails the turn and the next send works (anthropic)", async () => {
  const conversationId = newConversation("anthropic");
  const partialThenBoom: Step = async (_rec, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      sseText([
        {
          type: "message_start",
          message: { id: "m", model: "claude-opus-5-5", usage: {} },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "half an answer" },
        },
      ]),
    );
    await new Promise((r) => setTimeout(r, 30));
    res.destroy();
  };
  steps = [partialThenBoom];
  const { turn } = await sendAndWait(conversationId, "start answering");
  expect(turn.status).toBe("error");
  steps = [anthropicTextStep("recovered")];
  const again = await sendAndWait(conversationId, "try again");
  expect(again.turn.status).toBe("done");
}, 60_000);

it("thinking block with signature is resent byte-identical next request (anthropic)", async () => {
  const conversationId = newConversation("anthropic");
  steps = [
    anthropicToolStep([], { thinking: "careful thought" }),
    anthropicTextStep("second answer"),
  ];
  // First turn is a plain thinking+text turn: reuse tool step with no calls
  // would end tool_use; instead script a dedicated thinking text turn.
  steps[0] = async (_rec, res) => {
    await writeAwkward(
      res,
      sseText([
        {
          type: "message_start",
          message: { id: "m", model: "claude-opus-5-5", usage: { input_tokens: 3 } },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "careful " },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "thought" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "sig-XY" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "Z-123" },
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
          delta: { type: "text_delta", text: "first answer" },
        },
        { type: "content_block_stop", index: 1 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          usage: { output_tokens: 4 },
        },
        { type: "message_stop" },
      ]),
    );
  };
  const first = await sendAndWait(conversationId, "think first");
  expect(first.turn.status).toBe("done");
  const second = await sendAndWait(conversationId, "and then?");
  expect(second.turn.status).toBe("done");
  const rec = requests[second.reqMark]!;
  const messages = bodyOf(rec).messages as Array<Record<string, unknown>>;
  const assistantMsg = messages.find((m) => m.role === "assistant")!;
  const content = assistantMsg.content as Array<Record<string, unknown>>;
  expect(content[0]).toEqual({
    type: "thinking",
    thinking: "careful thought",
    signature: "sig-XYZ-123",
  });
}, 60_000);

it("OpenAI server without tool support falls back once and marks the conversation", async () => {
  const conversationId = newConversation("openai");
  const noToolsStep: Step = async (rec, res) => {
    if (rec.json?.tools) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ error: { message: "tools parameter is not supported" } }),
      );
      return;
    }
    await openaiTextStep("fallback answer")(rec, res);
  };
  // The same stateful step serves the rejected request and the retry.
  steps = [noToolsStep, noToolsStep];
  const { turn } = await sendAndWait(conversationId, "hello without tools");
  expect(turn.status).toBe("done");
  const view = assistant.getConversation(conversationId);
  expect(view.toolsUnavailable).toBe(true);
  expect(view.transcript.map((t) => t.text)).toContain("fallback answer");
}, 60_000);

it("a redirect to another origin is refused and the key is never sent there", async () => {
  evilHits = [];
  const conversationId = newConversation("anthropic");
  const evilPort = (evil.address() as { port: number }).port;
  steps = [
    (_rec, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${evilPort}/steal` });
      res.end();
    },
  ];
  const { turn } = await sendAndWait(conversationId, "hello?");
  expect(turn.status).toBe("error");
  expect(turn.error).toContain("redirect");
  expect(evilHits).toHaveLength(0);
}, 60_000);

it("testProvider reports ok/latency/model without throwing", async () => {
  steps = [anthropicTextStep("OK")];
  const result = await assistant.testProvider(anthropicProviderId);
  expect(result.ok).toBe(true);
  expect(result.model).toBe("claude-opus-5-5");
  expect(result.latencyMs).toBeGreaterThanOrEqual(0);
}, 60_000);

it("persistence across a new service instance; API keys never appear in store or events", async () => {
  const conversationId = newConversation("anthropic");
  steps = [anthropicTextStep("persisted answer")];
  const { turn } = await sendAndWait(conversationId, "remember this");
  expect(turn.status).toBe("done");

  await assistant.shutdown();
  const eventsBefore = events.length;
  assistant = new AssistantService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: (event) => events.push(event),
    connectionManager,
    sftpService: sftp,
    containersService: containers,
    metricsService: { getSnapshots: () => [] },
    retryBaseMs: 10,
  });
  const view = assistant.getConversation(conversationId);
  expect(view.transcript.map((t) => t.text)).toContain("persisted answer");
  expect(view.transcript.map((t) => t.text)).toContain("remember this");
  const providers = assistant.listProviders();
  expect(providers.find((p) => p.id === anthropicProviderId)?.hasApiKey).toBe(true);
  env.store.flush();
  const storeJson = readFileSync(join(env.dir, "config.json"), "utf8");
  expect(storeJson).not.toContain(ANTHROPIC_KEY);
  expect(storeJson).not.toContain(OPENAI_KEY);
  expect(JSON.stringify(events.slice(eventsBefore))).not.toContain(ANTHROPIC_KEY);
  expect(JSON.stringify(events)).not.toContain(ANTHROPIC_KEY);
  expect(JSON.stringify(events)).not.toContain(OPENAI_KEY);
}, 60_000);

/* Assistant skills (T11a): save/list/delete, duplicate CONFLICT, and a send
 * that expands the prompt and records the skill on the user entry. */
describe("assistant skills (T11a)", () => {
  it("save/list/update/delete with duplicate-name CONFLICT", async () => {
    const skill = assistant.saveSkill({
      name: "skills-disk",
      description: "disk report",
      prompt: "Report disks on {{servers}}. {{input}}",
    });
    expect(skill.id).toBeTruthy();
    expect(
      assistant.listSkills().find((s) => s.name === "skills-disk")?.prompt,
    ).toContain("{{servers}}");

    // Duplicate name (different record) conflicts.
    expect(() =>
      assistant.saveSkill({
        name: "skills-disk",
        description: "again",
        prompt: "again",
      }),
    ).toThrowError(expect.objectContaining({ code: "CONFLICT" }));

    // Invalid name is a validation error.
    expect(() =>
      assistant.saveSkill({ name: "Bad_Name", description: "", prompt: "x" }),
    ).toThrowError(expect.objectContaining({ code: "VALIDATION" }));

    // Update in place keeps the id; deleting twice is NOT_FOUND.
    const updated = assistant.saveSkill(
      { name: "skills-disk", description: "updated", prompt: "new prompt" },
      skill.id,
    );
    expect(updated.id).toBe(skill.id);
    expect(updated.description).toBe("updated");
    expect(assistant.deleteSkill(skill.id)).toEqual({
      deleted: true,
      name: "skills-disk",
    });
    expect(assistant.listSkills().some((s) => s.id === skill.id)).toBe(false);
    expect(() => assistant.deleteSkill(skill.id)).toThrowError(
      expect.objectContaining({ code: "NOT_FOUND" }),
    );
  }, 60_000);

  it("send with a skill records expanded text and the skill name", async () => {
    const skill = assistant.saveSkill({
      name: "skills-report",
      description: "report",
      prompt: "Inspect disks on {{servers}}. Focus: {{input}}",
    });
    const conversationId = newConversation("anthropic");
    steps = [textStep("anthropic", "skill answer")];
    const reqMark = requests.length;
    const { turn } = await sendAndWait(
      conversationId,
      "/skills-report the /var partition",
    );
    expect(turn.status).toBe("done");

    const view = assistant.getConversation(conversationId);
    const userEntry = view.transcript.find((t) => t.kind === "user");
    expect(userEntry?.skillName).toBe("skills-report");
    const scopedNames = env.store.data.servers
      .filter((s) => view.serverIds.includes(s.id))
      .map((s) => s.name);
    expect(userEntry?.text).toContain("Focus: the /var partition");
    for (const name of scopedNames) expect(userEntry?.text).toContain(name);

    // The provider received the expanded prompt, not the slash command.
    const sentBody = requests.slice(reqMark)[0]!.bodyText;
    expect(sentBody).toContain("Focus: the /var partition");
    expect(sentBody).not.toContain("/skills-report");

    assistant.deleteSkill(skill.id);
  }, 60_000);

  it("a plan-mode skill withholds run_command for that turn only", async () => {
    const skill = assistant.saveSkill({
      name: "skills-plan",
      description: "plan only",
      prompt: "Inspect {{servers}} and propose changes. {{input}}",
      planMode: true,
    });
    const conversationId = newConversation("anthropic", false);
    steps = [textStep("anthropic", "plan answer")];
    const reqMark = requests.length;
    const { turn } = await sendAndWait(conversationId, "/skills-plan carefully");
    expect(turn.status).toBe("done");
    const tools = (requests[reqMark]!.json?.tools ?? []) as Array<{
      name?: string;
    }>;
    expect(tools.map((t) => t.name)).not.toContain("run_command");
    // The conversation's stored planMode is untouched by the skill turn.
    expect(assistant.getConversation(conversationId).planMode).toBe(false);

    assistant.deleteSkill(skill.id);
  }, 60_000);
});
