import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ServerInput } from "../../src/shared/schemas";
import type { MeridianEvent } from "../../src/shared/ipc";
import { MeridianError } from "../../src/shared/ipc";
import type { HostKeyInfo, TerminalSession } from "../../src/shared/types";
import { InventoryService } from "../../src/main/services/inventory";
import { KeyService } from "../../src/main/services/keys";
import { ConnectionManager } from "../../src/main/ssh/connection-manager";
import { acceptHostKey } from "../../src/main/ssh/host-keys";
import {
  TerminalService,
  MAX_TERMINAL_SESSIONS,
  TERMINAL_FLOW_HIGH_WATER_BYTES,
} from "../../src/main/terminal/service";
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

const CONNECT_TIMEOUT_MS = 4000;
const TEST_TIMEOUT_MS = 60_000;

let env: TestEnv;
const cleanups: Array<() => Promise<void> | void> = [];

beforeAll(async () => {
  await ensureSshd();
}, 30_000);

afterEach(async () => {
  const pending = cleanups.splice(0);
  for (const fn of pending.reverse()) {
    try {
      await fn();
    } catch {
      // best effort teardown
    }
  }
  env?.cleanup();
});

/* -------------------------------------------------------------------------- */
/* Harness                                                                     */
/* -------------------------------------------------------------------------- */

type ExitEvent = Extract<MeridianEvent, { type: "terminal:exit" }>;

interface Harness {
  inventory: InventoryService;
  keys: KeyService;
  connectionManager: ConnectionManager;
  terminal: TerminalService;
  events: MeridianEvent[];
  exitEvents(sessionId?: string): ExitEvent[];
  outputText(sessionId?: string): string;
  outputTextFor(sessionId: string): string;
  outputBytes(sessionId: string): number;
  waitForBytes(
    sessionId: string,
    minBytes: number,
    timeoutMs?: number,
  ): Promise<number>;
  waitForOutput(sessionId: string, needle: string, timeoutMs?: number): Promise<string>;
  waitForExit(sessionId: string, timeoutMs?: number): Promise<ExitEvent>;
}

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

function makeHarness(e: TestEnv): Harness {
  const connectionManager = new ConnectionManager({
    store: e.store,
    secrets: e.secrets,
    logger: noopLogger,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    idleMs: 60_000,
  });
  cleanups.push(async () => {
    await connectionManager.closeAll();
  });

  const events: MeridianEvent[] = [];
  const chunks = new Map<string, Uint8Array[]>();

  const terminal = new TerminalService({
    store: e.store,
    connectionManager,
    logger: noopLogger,
    emit: (event) => {
      events.push(event);
    },
    sendData: (sessionId, bytes) => {
      const list = chunks.get(sessionId) ?? [];
      list.push(Uint8Array.from(bytes));
      chunks.set(sessionId, list);
    },
  });
  cleanups.push(() => {
    terminal.shutdown();
  });

  const inventory = new InventoryService({
    store: e.store,
    secrets: e.secrets,
    logger: noopLogger,
    emit: () => {},
    connectionManager,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
  });
  const keys = new KeyService({
    store: e.store,
    secrets: e.secrets,
    logger: noopLogger,
    emit: () => {},
    connectionManager,
  });

  const outputTextFor = (sessionId: string): string =>
    (chunks.get(sessionId) ?? []).map((c) => Buffer.from(c).toString("utf8")).join("");

  const outputBytes = (sessionId: string): number =>
    (chunks.get(sessionId) ?? []).reduce((sum, c) => sum + c.byteLength, 0);

  const waitForBytes = async (
    sessionId: string,
    minBytes: number,
    timeoutMs = 20_000,
  ): Promise<number> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const bytes = outputBytes(sessionId);
      if (bytes >= minBytes) return bytes;
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for ${minBytes} terminal bytes; got ${bytes}`,
        );
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  const waitForOutput = async (
    sessionId: string,
    needle: string,
    timeoutMs = 15_000,
  ): Promise<string> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const text = outputTextFor(sessionId);
      if (text.includes(needle)) return text;
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for ${JSON.stringify(needle)} in terminal output; got ${JSON.stringify(text.slice(-500))}`,
        );
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  const exitEvents = (sessionId?: string): ExitEvent[] =>
    events.filter(
      (ev): ev is ExitEvent =>
        ev.type === "terminal:exit" &&
        (sessionId === undefined || ev.sessionId === sessionId),
    );

  const waitForExit = async (
    sessionId: string,
    timeoutMs = 15_000,
  ): Promise<ExitEvent> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = exitEvents(sessionId)[0];
      if (found) return found;
      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for terminal:exit for ${sessionId}`);
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  return {
    inventory,
    keys,
    connectionManager,
    terminal,
    events,
    exitEvents,
    outputText: (sessionId?: string) => {
      if (sessionId !== undefined) return outputTextFor(sessionId);
      return [...chunks.keys()].map(outputTextFor).join("");
    },
    outputTextFor,
    outputBytes,
    waitForBytes,
    waitForOutput,
    waitForExit,
  };
}

function errorCode(error: unknown): string | undefined {
  return error instanceof MeridianError ? error.code : undefined;
}

function hostKeyFromError(error: unknown): HostKeyInfo | null {
  if (!(error instanceof MeridianError)) return null;
  const details = error.details;
  if (typeof details !== "object" || details === null) return null;
  const hostKey = (details as { hostKey?: unknown }).hostKey;
  if (typeof hostKey !== "object" || hostKey === null) return null;
  return hostKey as HostKeyInfo;
}

/** Import the fixture key and create a server, trusting the fixture host key. */
async function setupServer(
  h: Harness,
  overrides: Partial<ServerInput> = {},
): Promise<{ serverId: string; keyId: string }> {
  const imported = h.keys.import({
    name: "fixture",
    privateKey: readFixturePrivateKey(),
  });
  const server = h.inventory.createServer(
    baseInput({ keyId: imported.id, ...overrides }),
  );
  // Learn + trust the host key via one deliberately-failing acquire.
  try {
    const lease = await h.connectionManager.acquire(server.id);
    lease.release();
  } catch (error) {
    const hostKey = hostKeyFromError(error);
    if (errorCode(error) !== "HOST_KEY_UNKNOWN" || !hostKey) throw error;
    env.store.update((draft) => {
      draft.knownHosts = acceptHostKey(draft, hostKey, false);
    });
  }
  return { serverId: server.id, keyId: imported.id };
}

function pooledRefCount(cm: ConnectionManager, serverId: string): number {
  // T9b: the pool is now per-server lists of connections; refCount() sums
  // references across the pool (the previous helper read a single entry).
  return cm.refCount(serverId);
}

async function openOk(
  h: Harness,
  serverId: string,
  cols = 80,
  rows = 24,
): Promise<TerminalSession> {
  const session = await h.terminal.open({ serverId, cols, rows });
  expect(session.status).toBe("open");
  expect(session.serverId).toBe(serverId);
  expect(session.title).toBe(`${SSHD_USER}@${SSHD_HOST}`);
  return session;
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

describe("TerminalService against real sshd", () => {
  it(
    "open → write echo → output contains the computed value",
    async () => {
      env = createTestEnv();
      const h = makeHarness(env);
      const { serverId } = await setupServer(h);

      const session = await openOk(h, serverId);
      expect(h.terminal.list().map((s) => s.id)).toEqual([session.id]);
      expect(pooledRefCount(h.connectionManager, serverId)).toBe(1);

      await h.terminal.write(session.id, "echo meridian-$((6*7))\n");
      const out = await h.waitForOutput(session.id, "meridian-42");
      expect(out).toContain("meridian-42");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "resize to 100×30 is applied (stty size reports 30 100)",
    async () => {
      env = createTestEnv();
      const h = makeHarness(env);
      const { serverId } = await setupServer(h);

      const session = await openOk(h, serverId, 80, 24);
      await h.terminal.resize(session.id, 100, 30);
      const resized = h.terminal.list().find((s) => s.id === session.id);
      expect(resized?.cols).toBe(100);
      expect(resized?.rows).toBe(30);

      await h.terminal.write(session.id, "stty size\n");
      await h.waitForOutput(session.id, "30 100");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "startupScript runs once the shell opens, without any input",
    async () => {
      env = createTestEnv();
      const h = makeHarness(env);
      const { serverId } = await setupServer(h, {
        startupScript: "echo startup-ran",
      });

      const session = await openOk(h, serverId);
      await h.waitForOutput(session.id, "startup-ran");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "writing exit ends the shell: terminal:exit closed, session gone, ref released",
    async () => {
      env = createTestEnv();
      const h = makeHarness(env);
      const { serverId } = await setupServer(h);

      const session = await openOk(h, serverId);
      await h.terminal.write(session.id, "exit\n");

      const exit = await h.waitForExit(session.id);
      expect(exit.reason).toBe("closed");
      expect(exit.exitCode).toBe(0);
      expect(h.terminal.list().find((s) => s.id === session.id)).toBeUndefined();
      expect(pooledRefCount(h.connectionManager, serverId)).toBe(0);

      // Writes to the ended session are NOT_FOUND.
      await expect(h.terminal.write(session.id, "echo late\n")).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "close() ends the session, emits exit, releases the reference, and is idempotent",
    async () => {
      env = createTestEnv();
      const h = makeHarness(env);
      const { serverId } = await setupServer(h);

      const session = await openOk(h, serverId);
      expect(pooledRefCount(h.connectionManager, serverId)).toBe(1);

      await h.terminal.close(session.id);
      const exit = h.exitEvents(session.id)[0];
      expect(exit?.reason).toBe("closed");
      expect(h.terminal.list()).toHaveLength(0);
      expect(pooledRefCount(h.connectionManager, serverId)).toBe(0);

      // Idempotent: closing again resolves and does not double-emit/release.
      await h.terminal.close(session.id);
      await h.terminal.close("never-existed");
      expect(h.exitEvents(session.id)).toHaveLength(1);
      expect(pooledRefCount(h.connectionManager, serverId)).toBe(0);

      // The pooled connection is still usable afterwards (refcount hit zero,
      // idle-close scheduled but not fired; a fresh exec reconnects/reuses).
      const result = await h.connectionManager.exec(serverId, "printf REF_OK", {
        timeoutMs: 8000,
      });
      expect(result.stdout).toBe("REF_OK");
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "unknown server id rejects NOT_FOUND and leaves no session",
    async () => {
      env = createTestEnv();
      const h = makeHarness(env);
      await setupServer(h);

      const error = await h.terminal
        .open({ serverId: "no-such-server", cols: 80, rows: 24 })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MeridianError);
      expect(errorCode(error)).toBe("NOT_FOUND");
      expect(h.terminal.list()).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "unreachable server (closed port) rejects and leaves list() empty with no leaked ref",
    async () => {
      env = createTestEnv();
      const h = makeHarness(env);
      const { keyId } = await setupServer(h);
      const bad = h.inventory.createServer(
        baseInput({ keyId, name: "unreachable", port: 29999 }),
      );

      const error = await h.terminal
        .open({ serverId: bad.id, cols: 80, rows: 24 })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MeridianError);
      expect(["NETWORK", "TIMEOUT"]).toContain(errorCode(error));
      expect(h.terminal.list()).toHaveLength(0);
      expect(pooledRefCount(h.connectionManager, bad.id)).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "the 33rd concurrent session is rejected with QUOTA",
    async () => {
      env = createTestEnv();
      const h = makeHarness(env);
      const { serverId, keyId } = await setupServer(h);

      // Spread sessions over several server profiles (each its own pooled
      // connection): a single sshd connection caps concurrent channels
      // well below 32, while the service quota is global.
      const serverIds = [serverId];
      while (serverIds.length < 4) {
        const extra = h.inventory.createServer(
          baseInput({ keyId, name: `quota-${serverIds.length}` }),
        );
        serverIds.push(extra.id);
      }

      const opened: TerminalSession[] = [];
      try {
        for (let i = 0; i < MAX_TERMINAL_SESSIONS; i++) {
          const sid = serverIds[i % serverIds.length]!;
          opened.push(await h.terminal.open({ serverId: sid, cols: 80, rows: 24 }));
        }
        expect(h.terminal.list()).toHaveLength(MAX_TERMINAL_SESSIONS);

        const error = await h.terminal
          .open({ serverId: serverIds[0]!, cols: 80, rows: 24 })
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(MeridianError);
        expect(errorCode(error)).toBe("QUOTA");
        expect(h.terminal.list()).toHaveLength(MAX_TERMINAL_SESSIONS);
      } finally {
        h.terminal.shutdown();
      }
      expect(h.terminal.list()).toHaveLength(0);
      for (const sid of serverIds) {
        expect(pooledRefCount(h.connectionManager, sid)).toBe(0);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "shutdown() closes every session and releases every reference",
    async () => {
      env = createTestEnv();
      const h = makeHarness(env);
      const { serverId } = await setupServer(h);

      const a = await openOk(h, serverId);
      const b = await openOk(h, serverId);
      expect(pooledRefCount(h.connectionManager, serverId)).toBe(2);

      h.terminal.shutdown();

      expect(h.terminal.list()).toHaveLength(0);
      expect(h.exitEvents(a.id)[0]?.reason).toBe("closed");
      expect(h.exitEvents(b.id)[0]?.reason).toBe("closed");
      expect(pooledRefCount(h.connectionManager, serverId)).toBe(0);

      // Idempotent.
      h.terminal.shutdown();
      expect(h.exitEvents(a.id)).toHaveLength(1);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "flow control: yes stalls near the high-water mark without acks, resumes on ack, Ctrl-C works",
    async () => {
      env = createTestEnv();
      const h = makeHarness(env);
      const { serverId } = await setupServer(h);
      const session = await openOk(h, serverId);

      // Producer far faster than the (never-acking) consumer.
      await h.terminal.write(session.id, "yes\n");
      const atStall = await h.waitForBytes(session.id, TERMINAL_FLOW_HIGH_WATER_BYTES);
      // Delivery stops near the mark (in-flight slack allowed) ...
      expect(atStall).toBeLessThan(TERMINAL_FLOW_HIGH_WATER_BYTES + 1_000_000);
      await new Promise((r) => setTimeout(r, 500));
      const settled = h.outputBytes(session.id);
      expect(settled).toBeLessThanOrEqual(atStall + 256 * 1024);

      // ... and stays stopped while nothing is acked.
      await new Promise((r) => setTimeout(r, 300));
      expect(h.outputBytes(session.id)).toBeLessThanOrEqual(settled + 256 * 1024);

      // Ack everything delivered: below low-water, channel resumes.
      await h.terminal.ack(session.id, settled);
      const resumed = await h.waitForBytes(session.id, settled + 256 * 1024);
      expect(resumed).toBeGreaterThan(settled);

      // Let `yes` re-stall (unacked past the high-water mark again), then
      // prove write still works while paused: Ctrl-C reaches the shell and
      // kills `yes` even though inbound data is paused.
      const restalledAt = await h.waitForBytes(
        session.id,
        settled + TERMINAL_FLOW_HIGH_WATER_BYTES + 1,
      );
      await new Promise((r) => setTimeout(r, 300));
      expect(h.outputBytes(session.id)).toBeLessThanOrEqual(restalledAt + 256 * 1024);
      await h.terminal.write(session.id, "\x03");
      await new Promise((r) => setTimeout(r, 300));

      // Ack everything delivered (over-acking clamps) to resume, then the
      // shell should answer normally.
      await h.terminal.ack(session.id, h.outputBytes(session.id));
      await h.terminal.write(session.id, "echo flow-resumed-ok\n");
      // Output already buffered in `yes`'s wake drains ahead of the echo and
      // may re-pause the channel; keep acking delivered bytes until the echo
      // output itself is delivered.
      let echoed = false;
      for (let attempt = 0; attempt < 10 && !echoed; attempt++) {
        await h.terminal.ack(session.id, h.outputBytes(session.id));
        try {
          await h.waitForOutput(session.id, "flow-resumed-ok", 2000);
          echoed = true;
        } catch {
          // drain another window and retry
        }
      }
      expect(echoed).toBe(true);

      await h.terminal.close(session.id);
      const exit = h.exitEvents(session.id)[0];
      expect(exit?.reason).toBe("closed");
      expect(pooledRefCount(h.connectionManager, serverId)).toBe(0);

      // Acks after end (and for unknown sessions) resolve silently.
      await expect(h.terminal.ack(session.id, 1024)).resolves.toBeUndefined();
      await expect(h.terminal.ack("never-existed", 1024)).resolves.toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "flow control: close() and shutdown() end a paused session cleanly",
    async () => {
      env = createTestEnv();
      const h = makeHarness(env);
      const { serverId } = await setupServer(h);
      const session = await openOk(h, serverId);

      await h.terminal.write(session.id, "yes\n");
      await h.waitForBytes(session.id, TERMINAL_FLOW_HIGH_WATER_BYTES);
      await new Promise((r) => setTimeout(r, 300)); // let the pause settle

      await h.terminal.close(session.id);
      const exit = await h.waitForExit(session.id);
      expect(exit.reason).toBe("closed");
      expect(h.terminal.list()).toHaveLength(0);
      expect(pooledRefCount(h.connectionManager, serverId)).toBe(0);
      await expect(h.terminal.ack(session.id, 4096)).resolves.toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );
});
