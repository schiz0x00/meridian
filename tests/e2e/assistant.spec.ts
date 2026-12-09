import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Assistant E2E: scripted fake provider (node:http on 127.0.0.1) speaking
 * both wire formats by path, SSE split into small delayed chunks so
 * streaming is observable. The fixture sshd server is added through the UI.
 * No real provider is contacted. Never calls keys.install.
 */

const TEST_MASTER_KEY = randomBytes(32).toString("base64");
const KEY_NAME = "assistant-fixture-key";
const SERVER_NAME = "Assistant server";
const API_KEY = "sk-test-secret-6789";
const COMMAND = "echo ok-$((6*7))";

function currentUser(): string {
  return (
    process.env.MERIDIAN_SSHD_USER ??
    process.env.USER ??
    process.env.LOGNAME ??
    userInfo().username
  );
}

function findFixtureKey(): string {
  const candidates: string[] = [];
  if (process.env.MERIDIAN_SSHD_KEY) candidates.push(process.env.MERIDIAN_SSHD_KEY);
  if (process.env.MERIDIAN_SSHD_DIR)
    candidates.push(join(process.env.MERIDIAN_SSHD_DIR, "client_ed25519"));
  candidates.push("/tmp/opencode/sshd/client_ed25519");
  candidates.push(join(tmpdir(), "meridian-sshd-fixture", "client_ed25519"));
  for (const c of candidates) if (existsSync(c)) return c;
  try {
    const legacy = readdirSync("/tmp/opencode")
      .filter((name) => name.startsWith("meridian-sshd."))
      .map((name) => join("/tmp/opencode", name, "client_ed25519"))
      .filter((p) => existsSync(p))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (legacy[0]) return legacy[0];
  } catch {
    // fall through
  }
  return candidates[0]!;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface Recorded {
  url: string;
  json: Record<string, unknown> | null;
}

interface FakeState {
  server: Server;
  url: string;
  requests: Recorded[];
  fixtureServerId: string;
  workDir: string;
}

function sse(payloads: unknown[]): string {
  return payloads
    .map((p) => {
      const type = (p as { type?: string }).type;
      return `${type ? `event: ${type}\n` : ""}data: ${JSON.stringify(p)}\n\n`;
    })
    .join("");
}

async function writeSlow(res: ServerResponse, chunks: string[]): Promise<void> {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const c of chunks) {
    if (res.destroyed) return;
    res.write(c);
    await sleep(350);
  }
  if (!res.destroyed) res.end();
}

interface ScriptedCall {
  id: string;
  name: string;
  input: unknown;
}

async function anthropicRespond(
  res: ServerResponse,
  textParts: string[],
  calls: ScriptedCall[],
  opts: { stopReason?: string; refusal?: boolean; hang?: boolean } = {},
): Promise<void> {
  const chunks: string[] = [];
  chunks.push(
    sse([
      {
        type: "message_start",
        message: { id: "m1", model: "fake-model", usage: { input_tokens: 10 } },
      },
    ]),
  );
  let index = 0;
  for (const part of textParts) {
    chunks.push(
      sse([
        {
          type: "content_block_start",
          index,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "text_delta", text: part },
        },
        { type: "content_block_stop", index },
      ]),
    );
    index += 1;
  }
  for (const call of calls) {
    const raw = JSON.stringify(call.input);
    chunks.push(
      sse([
        {
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: call.id, name: call.name, input: {} },
        },
        {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: raw },
        },
        { type: "content_block_stop", index },
      ]),
    );
    index += 1;
  }
  const delta: Record<string, unknown> = {
    stop_reason: opts.stopReason ?? (calls.length ? "tool_use" : "end_turn"),
  };
  if (opts.refusal)
    delta.stop_details = { category: "cyber", explanation: "refused for testing" };
  chunks.push(
    sse([
      { type: "message_delta", delta, usage: { output_tokens: 5 } },
      { type: "message_stop" },
    ]),
  );
  if (opts.hang) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const c of chunks.slice(0, 2)) res.write(c);
    // Hold open until the client aborts (Stop button).
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 15_000);
      res.on("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return;
  }
  await writeSlow(res, chunks);
}

async function openaiRespond(
  res: ServerResponse,
  textParts: string[],
  calls: ScriptedCall[],
  opts: { finishReason?: string; hang?: boolean } = {},
): Promise<void> {
  const chunks: string[] = [];
  for (const part of textParts) {
    chunks.push(
      `data: ${JSON.stringify({ model: "fake-model", choices: [{ delta: { content: part } }] })}\n\n`,
    );
  }
  calls.forEach((call, index) => {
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
                  function: { name: call.name, arguments: JSON.stringify(call.input) },
                },
              ],
            },
          },
        ],
      })}\n\n`,
    );
  });
  chunks.push(
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {},
          finish_reason: opts.finishReason ?? (calls.length ? "tool_calls" : "stop"),
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`,
    `data: [DONE]\n\n`,
  );
  if (opts.hang) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const c of chunks.slice(0, 1)) res.write(c);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 15_000);
      res.on("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return;
  }
  await writeSlow(res, chunks);
}

function bodyTextOf(json: Record<string, unknown> | null): string {
  return json ? JSON.stringify(json) : "";
}

async function handleFake(
  state: FakeState,
  rec: Recorded,
  res: ServerResponse,
): Promise<void> {
  const isAnthropic = rec.url.includes("/v1/messages");
  const body = rec.json ?? {};
  const respond = (
    parts: string[],
    calls: ScriptedCall[],
    opts?: {
      stopReason?: string;
      refusal?: boolean;
      finishReason?: string;
      hang?: boolean;
    },
  ): Promise<void> =>
    isAnthropic
      ? anthropicRespond(res, parts, calls, opts)
      : openaiRespond(res, parts, calls, opts);

  // Provider test probe: tiny system prompt, no tools.
  const system = typeof body.system === "string" ? body.system : "";
  if (system.includes("Reply concisely")) {
    await respond(["OK"], []);
    return;
  }

  // Route only on the LAST message: earlier turns stay in history and must
  // not re-trigger their branches.
  const messages = (body.messages ?? []) as Array<Record<string, unknown>>;
  const lastMessage = messages[messages.length - 1];
  const allText = lastMessage ? bodyTextOf(lastMessage) : "";
  const hasToolResult = allText.includes("tool_result") || lastMessage?.role === "tool";

  // 401 before everything else on first-phase requests.
  if (!hasToolResult && allText.includes("fail auth")) {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "invalid api key" } }));
    return;
  }

  if (hasToolResult) {
    if (allText.includes("ok-42")) await respond(["The command output was ok-42"], []);
    else if (allText.includes("declined"))
      await respond(["Understood, I will not run it"], []);
    else if (allText.includes("outside this conversation"))
      await respond(["That server is out of scope"], []);
    else await respond(["Done with the tool results"], []);
    return;
  }

  if (allText.includes("table please")) {
    await respond(
      [
        "Here is the table:\n\n",
        "| Name | Value |\n|---|---|\n| alpha | 1 |\n| beta | 2 |\n\n",
        "Done.",
      ],
      [],
    );
    return;
  }
  if (allText.includes("unsafe link please")) {
    await respond(
      [
        "See [bad link](javascript:alert(1)) and ![pic](https://example.com/x.png) done.",
      ],
      [],
    );
    return;
  }
  if (allText.includes("markdown please")) {
    await respond(
      [
        "# Report\n\n",
        "- first item\n- second item\n\n",
        "```sh\necho code-line-42\n```\n",
      ],
      [],
    );
    return;
  }
  if (allText.includes("run the echo")) {
    await respond(
      [],
      [
        {
          id: "call-echo",
          name: "run_command",
          input: {
            serverId: state.fixtureServerId,
            command: COMMAND,
            reason: "prove arithmetic",
          },
        },
      ],
    );
    return;
  }
  if (allText.includes("write the marker")) {
    await respond(
      [],
      [
        {
          id: "call-marker",
          name: "run_command",
          input: {
            serverId: state.fixtureServerId,
            command: `echo ran > ${join(state.workDir, "marker.txt")}`,
            reason: "write a marker",
          },
        },
      ],
    );
    return;
  }
  if (allText.includes("compare servers")) {
    await respond(
      [],
      [
        { id: "call-list", name: "list_servers", input: {} },
        {
          id: "call-oos",
          name: "get_server_metrics",
          input: { serverId: "out-of-scope-server-id" },
        },
      ],
    );
    return;
  }
  if (allText.includes("slow answer")) {
    await respond(["partial slow answer"], [], { hang: true });
    return;
  }
  if (allText.includes("refuse me")) {
    await respond(
      [],
      [
        {
          id: "call-refused",
          name: "run_command",
          input: { serverId: state.fixtureServerId, command: "echo no", reason: "bad" },
        },
      ],
      isAnthropic
        ? { stopReason: "refusal", refusal: true }
        : { finishReason: "content_filter" },
    );
    return;
  }
  await respond(["Hello from fake"], []);
}

async function startFake(workDir: string): Promise<FakeState> {
  const state: FakeState = {
    server: null as unknown as Server,
    url: "",
    requests: [],
    fixtureServerId: "",
    workDir,
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      void (async () => {
        let json: Record<string, unknown> | null = null;
        try {
          json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >;
        } catch {
          json = null;
        }
        const rec: Recorded = { url: req.url ?? "", json };
        state.requests.push(rec);
        try {
          await handleFake(state, rec, res);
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
  state.server = server;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  state.url = `http://127.0.0.1:${port}`;
  return state;
}

async function launch(userData: string): Promise<{
  app: ElectronApplication;
  page: Page;
}> {
  const app = await _electron.launch({
    args: ["."],
    env: {
      ...process.env,
      MERIDIAN_TEST_MODE: "1",
      MERIDIAN_TEST_MASTER_KEY: TEST_MASTER_KEY,
      MERIDIAN_USER_DATA: userData,
    } as Record<string, string>,
  });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.getByTestId("titlebar").waitFor({ state: "visible", timeout: 20_000 });
  await page.setViewportSize({ width: 1520, height: 920 }).catch(() => undefined);
  return { app, page };
}

async function gotoHash(page: Page, hash: string): Promise<void> {
  await page.evaluate((h) => {
    window.location.hash = h;
  }, hash);
}

async function addFixtureServer(page: Page): Promise<string> {
  await gotoHash(page, "#/keys");
  await page.getByTestId("import-key-button").click();
  await page.getByTestId("import-key-form").waitFor({ state: "visible" });
  await page.getByTestId("key-import-name").fill(KEY_NAME);
  await page.getByTestId("key-import-file").setInputFiles(findFixtureKey());
  await expect
    .poll(() => page.getByTestId("key-import-private-key").inputValue())
    .toContain("BEGIN OPENSSH PRIVATE KEY");
  await page.getByTestId("key-import-submit").click();
  await expect(page.getByTestId("import-key-form")).toHaveCount(0, {
    timeout: 20_000,
  });

  await gotoHash(page, "#/servers");
  await page.getByTestId("add-server-button").click();
  await page.getByTestId("server-form").waitFor({ state: "visible" });
  await page.getByTestId("server-name").fill(SERVER_NAME);
  await page.getByTestId("server-host").fill("127.0.0.1");
  await page.getByTestId("server-port").fill("2222");
  await page.getByTestId("server-username").fill(currentUser());
  await page.getByTestId("server-auth-type").locator("button").first().click();
  await page.getByRole("option", { name: "Key" }).click();
  await page.getByTestId("server-key-select").locator("button").first().click();
  await page.getByRole("option", { name: new RegExp(KEY_NAME) }).click();
  await page.getByTestId("server-test-connection").click();
  await page.getByTestId("hostkey-trust-prompt").waitFor({
    state: "visible",
    timeout: 30_000,
  });
  await page.getByTestId("trust-host-key").click();
  await expect(page.getByTestId("test-result-success")).toBeVisible({
    timeout: 30_000,
  });
  await page.getByTestId("server-save").click();
  await expect(page.getByTestId("server-form")).toHaveCount(0, {
    timeout: 20_000,
  });
  const snap = await page.evaluate(() => window.meridian.app.bootstrap());
  const id = snap.servers.find((s) => s.name === SERVER_NAME)?.id;
  expect(id).toBeTruthy();
  return id!;
}

async function addProviderViaUI(
  page: Page,
  fakeUrl: string,
  presetTestId: string,
  model: string,
): Promise<string> {
  await gotoHash(page, "#/assistant");
  await page.getByTestId("empty-add-provider").waitFor({
    state: "visible",
    timeout: 20_000,
  });
  await page.getByTestId("empty-add-provider").click();
  await page.getByTestId("add-provider-button").click();
  await page.getByTestId("provider-form").waitFor({ state: "visible" });
  await page.getByTestId(presetTestId).click();

  // Validation errors: public http URL and missing model.
  await page.getByTestId("provider-name").fill("Fake provider");
  await page.getByTestId("provider-base-url").fill("http://example.com/v1");
  await page.getByTestId("provider-model").fill("");
  await page.getByTestId("provider-save").click();
  await expect(page.getByTestId("provider-form")).toContainText(
    "not allowed for public hosts",
    { timeout: 10_000 },
  );
  await expect(page.getByTestId("provider-form")).toContainText("Model is required", {
    timeout: 10_000,
  });

  await page.getByTestId("provider-base-url").fill(fakeUrl);
  await page.getByTestId("provider-model").fill(model);
  await page.getByTestId("provider-api-key").fill(API_KEY);
  await page.getByTestId("provider-save").click();
  await expect(page.getByTestId("provider-form")).toHaveCount(0, {
    timeout: 20_000,
  });

  // The typed key never appears in the DOM after saving.
  const domText = await page.evaluate(() => document.body.innerText);
  expect(domText).not.toContain(API_KEY);
  const keyInputValues = await page.evaluate(() =>
    Array.from(document.querySelectorAll("input")).map((i) => i.value),
  );
  expect(keyInputValues).not.toContain(API_KEY);

  const providers = await page.evaluate(() =>
    window.meridian.assistant.listProviders(),
  );
  expect(providers).toHaveLength(1);
  const providerId = providers[0]!.id;

  // Test shows success with latency and answering model.
  await page.getByTestId(`provider-test-${providerId}`).click();
  await expect(page.getByTestId(`provider-test-result-${providerId}`)).toContainText(
    "OK",
    { timeout: 30_000 },
  );
  await expect(page.getByTestId(`provider-test-result-${providerId}`)).toContainText(
    "ms",
    { timeout: 10_000 },
  );
  return providerId;
}

async function newConversation(page: Page): Promise<void> {
  await page.getByTestId("new-conversation").click();
  await page.getByTestId("conversation-title").waitFor({
    state: "visible",
    timeout: 20_000,
  });
}

async function setScopeToFixture(page: Page): Promise<void> {
  await page.getByTestId("scope-picker-toggle").click();
  const panel = page.getByTestId("scope-picker");
  await panel.getByText(SERVER_NAME).first().click();
  await expect(page.getByTestId("scope-picker-toggle")).toContainText("1 selected", {
    timeout: 15_000,
  });
  await page.getByTestId("scope-picker-toggle").click();
}

async function sendMessage(page: Page, text: string): Promise<void> {
  await page.getByTestId("composer-input").fill(text);
  await page.getByTestId("send-button").click();
  // First send per provider shows the privacy notice.
  const confirm = page.getByTestId("privacy-confirm");
  if (await confirm.isVisible().catch(() => false)) {
    await confirm.click();
  }
  // Fast turns (e.g. immediate 401) may finish before Stop ever renders.
  await page
    .getByTestId("stop-button")
    .waitFor({ state: "visible", timeout: 8_000 })
    .catch(() => undefined);
}

/** Heading renders as "Report" (no leading #) in innerText. Tracks whether
 * the heading was seen before the code block arrived (partial streaming). */
async function assertPartialMarkdown(page: Page): Promise<void> {
  let partialSeen = false;
  await expect
    .poll(
      async () => {
        const text = await page.getByTestId("chat-thread").innerText();
        if (text.includes("Report") && !text.includes("code-line-42"))
          partialSeen = true;
        return text.includes("Report");
      },
      { timeout: 30_000 },
    )
    .toBe(true);
  expect(partialSeen).toBe(true);
}

async function waitTurnDone(page: Page): Promise<void> {
  await expect(page.getByTestId("send-button")).toBeVisible({ timeout: 60_000 });
}

test("assistant anthropic journey", async () => {
  test.setTimeout(600_000);
  expect(existsSync(findFixtureKey())).toBe(true);
  const userData = mkdtempSync(join(tmpdir(), "meridian-assistant-e2e-"));
  const workDir = mkdtempSync(join(tmpdir(), "meridian-assistant-work-"));
  const fake = await startFake(workDir);
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(userData);
    app = launched.app;
    const page = launched.page;

    const serverId = await addFixtureServer(page);
    fake.fixtureServerId = serverId;

    await addProviderViaUI(
      page,
      fake.url,
      "provider-preset-custom-anthropic",
      "claude-opus-5-5",
    );
    // Close the provider manager.
    await page.getByRole("button", { name: "Close", exact: true }).first().click();
    await expect(page.getByTestId("provider-manager")).toHaveCount(0, {
      timeout: 10_000,
    });

    await newConversation(page);
    await setScopeToFixture(page);

    // Streaming markdown: partial text visible before completion.
    await sendMessage(page, "markdown please");
    await assertPartialMarkdown(page);
    await waitTurnDone(page);
    const thread = page.getByTestId("chat-thread");
    await expect(thread).toContainText("first item");
    await expect(thread.locator("h1").first()).toContainText("Report");
    await expect(thread.locator("li").first()).toContainText("first item");
    await expect(thread).toContainText("echo code-line-42");
    // Copy button on the code block works (button flips or success toast).
    await page
      .getByTestId("assistant-markdown")
      .locator("button", { hasText: "Copy" })
      .first()
      .click();
    await expect
      .poll(
        async () => {
          const body = await page.evaluate(() => document.body.innerText);
          return body.includes("Copied");
        },
        { timeout: 10_000 },
      )
      .toBe(true);

    // run_command approval: exact command, approve, real execution.
    await sendMessage(page, "run the echo");
    await expect(page.getByTestId("tool-approval")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("tool-command")).toHaveText(COMMAND);
    await expect(page.getByTestId("nav-assistant-badge")).toBeVisible({
      timeout: 10_000,
    });
    await page.getByTestId("tool-approve").click();
    await waitTurnDone(page);
    await expect(page.getByTestId("tool-result-toggle").first()).toBeVisible({
      timeout: 30_000,
    });
    await page.getByTestId("tool-result-toggle").first().click();
    await expect(page.getByTestId("tool-result").first()).toContainText("ok-42");
    await expect(thread).toContainText("The command output was ok-42");

    // Deny path.
    await sendMessage(page, "write the marker");
    await expect(page.getByTestId("tool-approval")).toBeVisible({ timeout: 30_000 });
    const markerCmd = await page.getByTestId("tool-command").last().innerText();
    expect(markerCmd).toContain("marker.txt");
    await page.getByTestId("tool-deny-note").fill("not today");
    await page.getByTestId("tool-deny").click();
    await waitTurnDone(page);
    expect(existsSync(join(workDir, "marker.txt"))).toBe(false);
    await expect(page.getByTestId("tool-card").last()).toContainText("Denied");
    await expect(thread).toContainText("Understood, I will not run it");

    // Out-of-scope server: error card, no approval prompt.
    await sendMessage(page, "compare servers");
    await waitTurnDone(page);
    await expect(thread).toContainText("That server is out of scope");
    await expect(page.getByTestId("tool-error").first()).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByTestId("tool-approval")).toHaveCount(0);

    // Plan mode: run_command absent from request tools.
    const planToggle = page.getByTestId("conversation-provider");
    expect(planToggle).toBeVisible();
    await page.getByTestId("plan-mode-toggle").click();
    const reqMark = fake.requests.length;
    await sendMessage(page, "plan please");
    await waitTurnDone(page);
    const planReq = fake.requests[reqMark]!;
    const tools = (planReq.json?.tools ?? []) as Array<Record<string, unknown>>;
    const names = tools.map((t) =>
      t.name != null
        ? String(t.name)
        : String((t.function as { name?: string })?.name ?? ""),
    );
    expect(names).not.toContain("run_command");
    expect(names).toContain("list_servers");
    await page.getByTestId("plan-mode-toggle").click();

    // Stop mid-stream leaves conversation usable.
    await sendMessage(page, "slow answer");
    await expect
      .poll(
        async () =>
          (await page.getByTestId("chat-thread").innerText()).includes(
            "partial slow answer",
          ),
        { timeout: 30_000 },
      )
      .toBe(true);
    await page.getByTestId("stop-button").click();
    await expect(page.getByTestId("send-button")).toBeVisible({ timeout: 30_000 });
    await sendMessage(page, "hello again");
    await waitTurnDone(page);
    await expect(thread).toContainText("Hello from fake");

    // 401 shows error with Retry (retry resends same text -> 401 again).
    await sendMessage(page, "fail auth");
    await expect(page.getByTestId("turn-error")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("turn-error")).toContainText("authentication failed");
    await page.getByTestId("turn-retry").click();
    await expect(page.getByTestId("turn-error")).toContainText(
      "authentication failed",
      { timeout: 30_000 },
    );

    // Refusal.
    await sendMessage(page, "refuse me");
    await expect(page.getByTestId("turn-refused")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("turn-refused")).toContainText(
      "declined this request",
    );

    // GFM pipe table renders as a real table.
    await sendMessage(page, "table please");
    await waitTurnDone(page);
    const table = page.getByTestId("assistant-table");
    await expect(table).toBeVisible({ timeout: 20_000 });
    await expect(table).toContainText("alpha");
    await expect(table).toContainText("beta");
    await expect(table.locator("td").first()).toContainText("alpha");
    await expect(table.locator("td").nth(1)).toContainText("1");
    await expect(page.getByTestId("chat-thread")).not.toContainText("| alpha |");

    // Unsafe link: no anchor, plain text + "(link removed)"; image not loaded.
    await sendMessage(page, "unsafe link please");
    await waitTurnDone(page);
    await expect(page.getByTestId("chat-thread")).toContainText("(link removed)");
    await expect(
      page.getByTestId("chat-thread").locator("a", { hasText: "bad link" }),
    ).toHaveCount(0);
    await expect(page.getByTestId("assistant-markdown-image").last()).toBeVisible();
    await expect(page.locator("img")).toHaveCount(0);

    // Full-height layout at the default size: composer + last message in the
    // viewport and the page itself does not scroll.
    const layout = await page.evaluate(() => {
      const composer = document.querySelector('[data-testid="composer-input"]');
      const thread = document.querySelector('[data-testid="chat-thread"]');
      const se = document.scrollingElement;
      const rect = composer?.getBoundingClientRect();
      const lastMsg = thread?.lastElementChild?.getBoundingClientRect();
      return {
        composerInView: !!rect && rect.top >= 0 && rect.bottom <= window.innerHeight,
        lastInView:
          !!lastMsg && lastMsg.top >= 0 && lastMsg.bottom <= window.innerHeight,
        pageScrolls: se ? se.scrollHeight > se.clientHeight + 1 : true,
      };
    });
    expect(layout.composerInView).toBe(true);
    expect(layout.lastInView).toBe(true);
    expect(layout.pageScrolls).toBe(false);

    // Narrow window: list hidden behind the Conversations toggle.
    await page.setViewportSize({ width: 1000, height: 700 });
    await expect(page.getByTestId("conversation-list")).toBeHidden({
      timeout: 10_000,
    });
    const narrow = await page.evaluate(() => {
      const composer = document.querySelector('[data-testid="composer-input"]');
      const rect = composer?.getBoundingClientRect();
      return !!rect && rect.top >= 0 && rect.bottom <= window.innerHeight;
    });
    expect(narrow).toBe(true);
    await page.getByTestId("conversations-toggle").click();
    await expect(page.getByTestId("conversation-list")).toBeVisible({
      timeout: 10_000,
    });
    await page
      .getByTestId(/conversation-open-/)
      .first()
      .click();
    await expect(page.getByTestId("conversation-list")).toBeHidden({
      timeout: 10_000,
    });
    await page.setViewportSize({ width: 1520, height: 920 });

    // Persistence across navigation.
    await gotoHash(page, "#/overview");
    await gotoHash(page, "#/assistant");
    await expect(page.getByTestId("conversation-list")).toContainText(
      "markdown please",
      { timeout: 20_000 },
    );
    await page.getByTestId("conversation-list").locator("button").first().click();
    await expect(page.getByTestId("chat-thread")).toContainText("Hello from fake");
    await expect(page.getByTestId("chat-thread")).toContainText("ok-42");

    // Rename.
    const firstItem = page.getByTestId("conversation-list").locator("button").first();
    const itemContainer = page.getByTestId(/conversation-item-/).first();
    await itemContainer.hover();
    await itemContainer.locator("button").nth(1).click();
    await page.getByTestId("conversation-rename-input").fill("Renamed chat");
    await page.getByTestId("conversation-rename-save").click();
    await expect(page.getByTestId("conversation-list")).toContainText("Renamed chat", {
      timeout: 15_000,
    });
    void firstItem;

    // Delete a fresh conversation.
    await newConversation(page);
    await expect(page.getByTestId(/conversation-item-/)).toHaveCount(2, {
      timeout: 15_000,
    });
    await page
      .getByTestId(/conversation-item-/)
      .first()
      .hover();
    await page
      .getByTestId(/conversation-delete-/)
      .first()
      .click();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(page.getByTestId(/conversation-item-/)).toHaveCount(1, {
      timeout: 15_000,
    });

    // Server detail: Ask assistant opens a scoped conversation.
    await gotoHash(page, `#/servers/${serverId}`);
    await expect(page.getByTestId("detail-ask-assistant")).toBeVisible({
      timeout: 20_000,
    });
    await page.getByTestId("detail-ask-assistant").click();
    await expect(page.getByTestId("scope-picker-toggle")).toContainText("1 selected", {
      timeout: 20_000,
    });

    // Command palette: new assistant conversation.
    const before = await page.getByTestId(/conversation-item-/).count();
    await page.getByTestId("open-palette").click();
    await page.getByLabel("Search commands").fill("New assistant conversation");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId(/conversation-item-/)).toHaveCount(before + 1, {
      timeout: 20_000,
    });
  } finally {
    await app?.close().catch(() => undefined);
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    rmSync(userData, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("assistant openai journey (core path)", async () => {
  test.setTimeout(600_000);
  expect(existsSync(findFixtureKey())).toBe(true);
  const userData = mkdtempSync(join(tmpdir(), "meridian-assistant-oai-"));
  const workDir = mkdtempSync(join(tmpdir(), "meridian-assistant-oai-work-"));
  const fake = await startFake(workDir);
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(userData);
    app = launched.app;
    const page = launched.page;

    const serverId = await addFixtureServer(page);
    fake.fixtureServerId = serverId;

    await addProviderViaUI(
      page,
      fake.url,
      "provider-preset-custom-openai",
      "fake-model",
    );
    await page.getByRole("button", { name: "Close", exact: true }).first().click();
    await expect(page.getByTestId("provider-manager")).toHaveCount(0, {
      timeout: 10_000,
    });

    await newConversation(page);
    await setScopeToFixture(page);

    await sendMessage(page, "markdown please");
    await assertPartialMarkdown(page);
    await waitTurnDone(page);
    await expect(page.getByTestId("chat-thread")).toContainText("echo code-line-42");

    await sendMessage(page, "run the echo");
    await expect(page.getByTestId("tool-approval")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("tool-command")).toHaveText(COMMAND);
    await page.getByTestId("tool-approve").click();
    await waitTurnDone(page);
    await page.getByTestId("tool-result-toggle").first().click();
    await expect(page.getByTestId("tool-result").first()).toContainText("ok-42");
    await expect(page.getByTestId("chat-thread")).toContainText(
      "The command output was ok-42",
    );

    await sendMessage(page, "write the marker");
    await expect(page.getByTestId("tool-approval")).toBeVisible({ timeout: 30_000 });
    await page.getByTestId("tool-deny").click();
    await waitTurnDone(page);
    expect(existsSync(join(workDir, "marker.txt"))).toBe(false);
    await expect(page.getByTestId("chat-thread")).toContainText(
      "Understood, I will not run it",
    );

    // Plan mode absent run_command (openai wire shape).
    await page.getByTestId("plan-mode-toggle").click();
    const reqMark = fake.requests.length;
    await sendMessage(page, "plan please");
    await waitTurnDone(page);
    const planReq = fake.requests[reqMark]!;
    const tools = (planReq.json?.tools ?? []) as Array<{
      function?: { name?: string };
    }>;
    const names = tools.map((t) => t.function?.name ?? "");
    expect(names).not.toContain("run_command");
    await page.getByTestId("plan-mode-toggle").click();

    // Persistence across navigation.
    await gotoHash(page, "#/overview");
    await gotoHash(page, "#/assistant");
    await expect(page.getByTestId("conversation-list")).toBeVisible({
      timeout: 20_000,
    });
    await page.getByTestId("conversation-list").locator("button").first().click();
    await expect(page.getByTestId("chat-thread")).toContainText("ok-42");
  } finally {
    await app?.close().catch(() => undefined);
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    rmSync(userData, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("assistant skills journey (T11a)", async () => {
  test.setTimeout(600_000);
  expect(existsSync(findFixtureKey())).toBe(true);
  const userData = mkdtempSync(join(tmpdir(), "meridian-assistant-skills-"));
  const workDir = mkdtempSync(join(tmpdir(), "meridian-assistant-skills-work-"));
  const fake = await startFake(workDir);
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(userData);
    app = launched.app;
    const page = launched.page;

    const serverId = await addFixtureServer(page);
    fake.fixtureServerId = serverId;

    await addProviderViaUI(
      page,
      fake.url,
      "provider-preset-custom-anthropic",
      "claude-opus-5-5",
    );
    await page.getByRole("button", { name: "Close", exact: true }).first().click();
    await expect(page.getByTestId("provider-manager")).toHaveCount(0, {
      timeout: 10_000,
    });

    // Settings → Assistant → Skills: add the starter skills, then a custom
    // plan-mode skill through the form.
    await gotoHash(page, "#/settings/assistant");
    await expect(page.getByTestId("skills-card")).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("add-starter-skills").click();
    await expect(page.getByTestId("skill-item-disk-report")).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByTestId("skill-item-security-updates")).toBeVisible({
      timeout: 30_000,
    });

    await page.getByTestId("add-skill-button").click();
    await page.getByTestId("skill-name-input").fill("plan-check");
    await page.getByTestId("skill-description-input").fill("plan only check");
    await page
      .getByTestId("skill-prompt-input")
      .fill(
        "Inspect the servers in scope: {{servers}}. Propose changes but do not run anything. {{input}}",
      );
    await expect(page.getByTestId("skill-form-preview")).toContainText(SERVER_NAME);
    await page.getByTestId("skill-plan-mode").check();
    await page.getByTestId("skill-save").click();
    await expect(page.getByTestId("skill-item-plan-check")).toBeVisible({
      timeout: 30_000,
    });

    // Duplicate name: inline form error only; editing the name clears it.
    await page.getByTestId("add-skill-button").click();
    await page.getByTestId("skill-name-input").fill("disk-report");
    await page.getByTestId("skill-prompt-input").fill("duplicate");
    await page.getByTestId("skill-save").click();
    await expect(page.getByTestId("skill-form-error")).toContainText("already exists", {
      timeout: 10_000,
    });
    await page.getByTestId("skill-name-input").fill("disk-report-2");
    await expect(page.getByTestId("skill-form-error")).toHaveCount(0);
    await page.getByTestId("skill-cancel").click();
    await expect(page.getByTestId("skill-form")).toHaveCount(0);

    // Assistant composer: /dis filters, keyboard accepts disk-report.
    await gotoHash(page, "#/assistant");
    await newConversation(page);
    await setScopeToFixture(page);

    const composer = page.getByTestId("composer-input");
    await composer.fill("/dis");
    await expect(page.getByTestId("skill-suggestion-disk-report")).toBeVisible({
      timeout: 10_000,
    });
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(composer).toHaveValue("/disk-report ");
    await expect(page.getByTestId("skill-preview")).toContainText(
      "Give a disk usage report",
    );
    await expect(page.getByTestId("skill-preview")).toContainText(SERVER_NAME);

    await page.getByTestId("send-button").click();
    const privacyConfirm = page.getByTestId("privacy-confirm");
    if (await privacyConfirm.isVisible().catch(() => false)) {
      await privacyConfirm.click();
    }
    await waitTurnDone(page);
    await expect(page.getByTestId("skill-chip").first()).toContainText("/disk-report");
    await expect
      .poll(
        () =>
          fake.requests.some((r) =>
            JSON.stringify(r.json ?? {}).includes(
              "Give a disk usage report for the servers in scope: " + SERVER_NAME,
            ),
          ),
        { timeout: 15_000 },
      )
      .toBe(true);

    // Unknown /word asks before sending as plain text.
    await composer.fill("/nope");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "Send as plain text" })).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.locator("body")).toContainText(
      "No skill named /nope — send as plain text?",
    );
    await page.getByRole("button", { name: "Send as plain text" }).click();
    await waitTurnDone(page);
    await expect
      .poll(
        () => fake.requests.some((r) => JSON.stringify(r.json ?? {}).includes("/nope")),
        { timeout: 15_000 },
      )
      .toBe(true);

    // Plan-mode skill: note next to Send, and no run_command tool offered.
    await composer.fill("/plan-check");
    await expect(page.getByTestId("skill-suggestion-plan-check")).toBeVisible({
      timeout: 10_000,
    });
    await page.keyboard.press("Enter");
    await expect(composer).toHaveValue("/plan-check ");
    await expect(page.getByTestId("skill-plan-mode")).toBeVisible({
      timeout: 10_000,
    });
    const reqMark = fake.requests.length;
    await page.getByTestId("send-button").click();
    await waitTurnDone(page);
    const planReq = fake.requests[reqMark]!;
    const tools = (planReq.json?.tools ?? []) as Array<Record<string, unknown>>;
    const names = tools.map((t) => String(t.name ?? ""));
    expect(names).not.toContain("run_command");
    expect(JSON.stringify(planReq.json ?? {})).toContain(SERVER_NAME);

    // Jump-to-latest must stay inside the transcript area, clear of the
    // skill preview row and the composer, at 1000x700 with a scrolled
    // transcript and a preview showing.
    await page.setViewportSize({ width: 1000, height: 700 });
    for (let i = 1; i <= 3; i++) {
      await composer.fill(`filler message ${i}`);
      await page.getByTestId("send-button").click();
      await waitTurnDone(page);
    }
    await composer.fill("/disk-report ");
    await expect(page.getByTestId("skill-preview")).toBeVisible({ timeout: 10_000 });
    const thread = page.getByTestId("chat-thread");
    await thread.hover();
    await page.mouse.wheel(0, -5000);
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="chat-thread"]');
      if (el) {
        el.scrollTop = 0;
        el.dispatchEvent(new Event("scroll"));
      }
    });
    await expect(page.getByTestId("jump-to-latest")).toBeVisible({ timeout: 10_000 });
    const boxes = await page.evaluate(() => {
      const rect = (sel: string) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
      };
      const intersects = (
        a: { top: number; bottom: number; left: number; right: number } | null,
        b: { top: number; bottom: number; left: number; right: number } | null,
      ) =>
        !!a &&
        !!b &&
        a.left < b.right &&
        a.right > b.left &&
        a.top < b.bottom &&
        a.bottom > b.top;
      const jump = rect('[data-testid="jump-to-latest"]');
      const preview = rect('[data-testid="skill-preview"]');
      const composerEl = rect('[data-testid="composer-input"]');
      const threadEl = rect('[data-testid="chat-thread"]');
      return {
        jump,
        preview,
        composerEl,
        threadEl,
        hitsPreview: intersects(jump, preview),
        hitsComposer: intersects(jump, composerEl),
      };
    });
    expect(boxes.jump).not.toBeNull();
    expect(boxes.hitsPreview).toBe(false);
    expect(boxes.hitsComposer).toBe(false);
    // Fully inside the transcript area.
    expect(boxes.jump!.bottom).toBeLessThanOrEqual(boxes.threadEl!.bottom + 1);
    expect(boxes.jump!.top).toBeGreaterThanOrEqual(boxes.threadEl!.top - 1);
  } finally {
    await app?.close().catch(() => undefined);
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    rmSync(userData, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});
