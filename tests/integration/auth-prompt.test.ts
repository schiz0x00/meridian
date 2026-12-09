/**
 * Interactive sign-in prompts (T12b) against an in-process ssh2 Server:
 * ephemeral port, host key generated here, no files outside the harness
 * temp dir, harmless remote commands only.
 */
import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Server } from "ssh2";
import type { Server as SshServer } from "ssh2";
import { MeridianError } from "../../src/shared/ipc";
import type { MeridianEvent } from "../../src/shared/ipc";
import type { ServerInput } from "../../src/shared/schemas";
import { InventoryService } from "../../src/main/services/inventory";
import { AuthPromptBroker } from "../../src/main/ssh/auth-prompt";
import { ConnectionManager } from "../../src/main/ssh/connection-manager";
import { acceptHostKey } from "../../src/main/ssh/host-keys";
import { createTestEnv, noopLogger, type TestEnv } from "./helpers/sshd";

const PASSWORD = "correct-password";
const CODE = "123456";

interface PromptSpec {
  prompt: string;
  echo: boolean;
  expected: string;
}

/** Rounds of prompts the fake server will ask, in order. */
let rounds: PromptSpec[][] = [];

let server: SshServer;
let port = 0;

beforeAll(async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  server = new Server(
    {
      hostKeys: [
        {
          key: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
        },
      ],
    },
    (client) => {
      client.on("authentication", (ctx) => {
        ctx.on("abort", () => undefined);
        if (ctx.method === "keyboard-interactive") {
          const runRound = (index: number): void => {
            const round = rounds[index];
            if (!round) {
              ctx.accept();
              return;
            }
            ctx.prompt(
              round.map((r) => ({ prompt: r.prompt, echo: r.echo })),
              "in-process test server",
              "",
              (answers) => {
                const ok =
                  answers.length === round.length &&
                  round.every((r, i) => answers[i] === r.expected);
                if (ok) runRound(index + 1);
                else ctx.reject();
              },
            );
          };
          runRound(0);
          return;
        }
        // Direct password auth is refused so keyboard-interactive is used.
        ctx.reject(["keyboard-interactive"]);
      });
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec, _reject, info) => {
          const stream = acceptExec();
          const command = info.command;
          stream.write(command.startsWith("echo ") ? `${command.slice(5)}\n` : "ok\n");
          stream.exit(0);
          stream.end();
        });
        session.on("shell", (acceptShell) => {
          const stream = acceptShell();
          stream.exit(0);
          stream.end();
        });
      });
      client.on("error", () => undefined);
    },
  );
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  port = (server.address() as AddressInfo).port;
}, 30_000);

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

interface Harness {
  env: TestEnv;
  broker: AuthPromptBroker;
  events: MeridianEvent[];
  manager: ConnectionManager;
  serverId: string;
  promptEvents(): Extract<MeridianEvent, { type: "auth:prompt" }>[];
}

const harnesses: Harness[] = [];

afterEach(async () => {
  const batch = harnesses.splice(0);
  await Promise.allSettled(batch.map((h) => h.manager.closeAll()));
  for (const h of batch) {
    h.broker.shutdown();
    h.env.cleanup();
  }
});

function serverInput(): ServerInput {
  return {
    name: "prompt-server",
    host: "127.0.0.1",
    port,
    username: "tester",
    authType: "password",
    password: PASSWORD,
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
  };
}

/** Fresh env + broker + manager, with the server's host key trusted. */
async function makeHarness(promptTimeoutMs = 5_000): Promise<Harness> {
  const env = createTestEnv();
  const events: MeridianEvent[] = [];
  const broker = new AuthPromptBroker({
    emit: (event) => events.push(event),
    timeoutMs: promptTimeoutMs,
  });
  const manager = new ConnectionManager({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    connectTimeoutMs: 5_000,
    idleMs: 60_000,
    authPromptBroker: broker,
  });
  const inventory = new InventoryService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: () => undefined,
    connectionManager: manager,
    connectTimeoutMs: 5_000,
    authPromptBroker: broker,
  });
  const created = inventory.createServer(serverInput());

  // Trust-on-first-use: probe (host key unknown), accept, clear the events
  // the probe caused so per-test assertions start clean.
  rounds = [[{ prompt: "Password:", echo: false, expected: PASSWORD }]];
  const first = await inventory.probeServer({
    ...serverInput(),
    serverId: created.id,
  });
  expect(first.error?.code).toBe("HOST_KEY_UNKNOWN");
  expect(first.hostKey).not.toBeNull();
  env.store.update((draft) => {
    draft.knownHosts = acceptHostKey(draft, first.hostKey!, false);
  });
  events.length = 0;

  const harness: Harness = {
    env,
    broker,
    events,
    manager,
    serverId: created.id,
    promptEvents: () =>
      events.filter(
        (e): e is Extract<MeridianEvent, { type: "auth:prompt" }> =>
          e.type === "auth:prompt",
      ),
  };
  harnesses.push(harness);
  return harness;
}

async function waitForPrompt(
  harness: Harness,
  atIndex = 0,
): Promise<Extract<MeridianEvent, { type: "auth:prompt" }>> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const prompts = harness.promptEvents();
    if (prompts[atIndex]) return prompts[atIndex];
    if (Date.now() > deadline) throw new Error("no auth prompt arrived");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("keyboard-interactive prompts (in-process ssh2 server)", () => {
  it("(1) a password prompt is answered from the saved password, no dialog", async () => {
    const harness = await makeHarness();
    rounds = [[{ prompt: "Password:", echo: false, expected: PASSWORD }]];
    const result = await harness.manager.exec(harness.serverId, "echo hello-auth", {
      interactive: true,
    });
    expect(result.stdout).toContain("hello-auth");
    expect(harness.promptEvents()).toEqual([]);
  });

  it("(2) a verification-code prompt is asked; the right answer logs in and echo works", async () => {
    const harness = await makeHarness();
    rounds = [
      [
        { prompt: "Password:", echo: false, expected: PASSWORD },
        { prompt: "Verification code:", echo: false, expected: CODE },
      ],
    ];
    const attempt = harness.manager.exec(harness.serverId, "echo hello-auth", {
      interactive: true,
    });
    const prompt = await waitForPrompt(harness);
    expect(prompt.serverName).toBe("prompt-server");
    expect(prompt.prompts).toEqual([{ text: "Verification code:", echo: false }]);
    harness.broker.respond(prompt.requestId, [CODE]);
    const result = await attempt;
    expect(result.stdout).toContain("hello-auth");

    // Pooled connection is reused by background (non-interactive) work.
    const again = await harness.manager.exec(harness.serverId, "echo hello-auth");
    expect(again.stdout).toContain("hello-auth");
    expect(harness.promptEvents()).toHaveLength(1);
  });

  it("(3) a wrong code fails with AUTH_FAILED", async () => {
    const harness = await makeHarness();
    rounds = [[{ prompt: "Verification code:", echo: false, expected: CODE }]];
    const attempt = harness.manager.exec(harness.serverId, "echo hi", {
      interactive: true,
    });
    const prompt = await waitForPrompt(harness);
    harness.broker.respond(prompt.requestId, ["000000"]);
    const error = await attempt.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MeridianError);
    expect((error as MeridianError).code).toBe("AUTH_FAILED");
    // The user answered, so the message must blame the rejected answer, not
    // the saved credentials.
    expect((error as MeridianError).message).toContain(
      "did not accept the answer to its sign-in question",
    );
    expect((error as MeridianError).message).not.toContain("passphrase");
  });

  it("(3b) a rejected saved password (no user prompt) keeps the generic message", async () => {
    const harness = await makeHarness();
    rounds = [[{ prompt: "Password:", echo: false, expected: "not-the-password" }]];
    const error = await harness.manager
      .exec(harness.serverId, "echo hi", { interactive: true })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MeridianError);
    expect((error as MeridianError).code).toBe("AUTH_FAILED");
    expect((error as MeridianError).message).toContain(
      "check the username, key and passphrase",
    );
    expect(harness.promptEvents()).toEqual([]);
  });

  it("(4) cancelling fails the attempt with AUTH_FAILED", async () => {
    const harness = await makeHarness();
    rounds = [[{ prompt: "Verification code:", echo: false, expected: CODE }]];
    const attempt = harness.manager.exec(harness.serverId, "echo hi", {
      interactive: true,
    });
    const prompt = await waitForPrompt(harness);
    harness.broker.cancel(prompt.requestId);
    const error = await attempt.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MeridianError);
    expect((error as MeridianError).code).toBe("AUTH_FAILED");
    expect((error as MeridianError).message).toContain("was not answered");
  });

  it("(5) no answer within the limit fails AUTH_FAILED saying so", async () => {
    const harness = await makeHarness(200);
    rounds = [[{ prompt: "Verification code:", echo: false, expected: CODE }]];
    const attempt = harness.manager.exec(harness.serverId, "echo hi", {
      interactive: true,
    });
    await waitForPrompt(harness);
    const error = await attempt.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MeridianError);
    expect((error as MeridianError).code).toBe("AUTH_FAILED");
    expect((error as MeridianError).message).toContain("was not answered");
  });

  it("(6) a non-interactive connection fails without emitting a request", async () => {
    const harness = await makeHarness();
    rounds = [[{ prompt: "Verification code:", echo: false, expected: CODE }]];
    const error = await harness.manager
      .exec(harness.serverId, "echo hi")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MeridianError);
    expect((error as MeridianError).code).toBe("AUTH_FAILED");
    expect((error as MeridianError).message).toContain("needs interactive sign-in");
    expect(harness.promptEvents()).toEqual([]);
  });

  it("(7) two rounds are asked sequentially, each with its own prompt", async () => {
    const harness = await makeHarness();
    rounds = [
      [{ prompt: "Verification code:", echo: false, expected: CODE }],
      [{ prompt: "Second code:", echo: false, expected: "654321" }],
    ];
    const attempt = harness.manager.exec(harness.serverId, "echo hello-auth", {
      interactive: true,
    });
    const first = await waitForPrompt(harness, 0);
    expect(first.prompts).toEqual([{ text: "Verification code:", echo: false }]);
    harness.broker.respond(first.requestId, [CODE]);
    const second = await waitForPrompt(harness, 1);
    expect(second.prompts).toEqual([{ text: "Second code:", echo: false }]);
    expect(second.requestId).not.toBe(first.requestId);
    harness.broker.respond(second.requestId, ["654321"]);
    const result = await attempt;
    expect(result.stdout).toContain("hello-auth");
  });
});
