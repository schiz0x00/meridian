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

  // ------------------------------------------------------------------------
  // T10b: re-attach replay, ended tombstones, session presets
  // ------------------------------------------------------------------------

  it(
    "attach returns the bounded replay, then live data continues with no duplication or loss (200k lines)",
    async () => {
      env = createTestEnv();
      const h = makeHarness(env);
      const { serverId } = await setupServer(h);
      const session = await openOk(h, serverId);

      await h.terminal.write(session.id, "echo before-attach-marker\n");
      await h.waitForOutput(session.id, "before-attach-marker");

      await h.terminal.write(session.id, "seq 1 200000; echo seq-done-marker\n");
      // Keep acking so flow control cannot stall the burst. Wait for the
      // real final seq line (the echoed command contains "200000;" instead).
      const deadline = Date.now() + 50_000;
      while (Date.now() < deadline) {
        await h.terminal.ack(session.id, h.outputBytes(session.id));
        if (h.outputTextFor(session.id).includes("200000\r\nseq-done-marker")) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(h.outputTextFor(session.id)).toContain("200000\r\nseq-done-marker");
      const liveBytesAtAttach = h.outputBytes(session.id);

      const att = h.terminal.attach(session.id);
      expect(att.session.id).toBe(session.id);
      expect(att.replay.byteLength).toBeLessThanOrEqual(256 * 1024);
      expect(att.replayStartSeq + att.replay.byteLength).toBe(att.replayEndSeq);
      expect(att.replayEndSeq).toBeGreaterThan(liveBytesAtAttach - 256 * 1024);
      const replayText = new TextDecoder().decode(att.replay);
      // Tail of the stream, in order, ending at the completion marker.
      expect(replayText).toContain("seq-done-marker");
      const tailNumbers = ["199998", "199999", "200000"];
      let lastIdx = -1;
      for (const n of tailNumbers) {
        const idx = replayText.indexOf(n);
        expect(idx).toBeGreaterThan(lastIdx);
        lastIdx = idx;
      }

      // Live data after attach arrives via the sink; the replay snapshot
      // (taken before it was produced) must not contain it — no duplication
      // across the attach boundary, and seq ranges stay contiguous.
      expect(replayText).not.toContain("after-attach-marker");
      await h.terminal.write(session.id, "echo after-attach-marker\n");
      // Poll until the marker output has arrived and the stream settles
      // (zsh redraws the command line several times, so exact counts vary).
      const markerDeadline = Date.now() + 20_000;
      let lastBytes = -1;
      let stablePolls = 0;
      while (Date.now() < markerDeadline && stablePolls < 3) {
        await h.terminal.ack(session.id, h.outputBytes(session.id));
        await new Promise((r) => setTimeout(r, 300));
        const nowBytes = h.outputBytes(session.id);
        if (
          nowBytes === lastBytes &&
          h.outputTextFor(session.id).includes("after-attach-marker")
        ) {
          stablePolls += 1;
        } else {
          stablePolls = 0;
        }
        lastBytes = nowBytes;
      }
      await h.terminal.ack(session.id, h.outputBytes(session.id));
      const fullText = h.outputTextFor(session.id);
      expect(fullText).toContain("after-attach-marker");
      expect(fullText).toContain("200000\r\nseq-done-marker");

      // A second attach covers the marker and continues contiguously.
      const att2 = h.terminal.attach(session.id);
      expect(att2.replayEndSeq).toBeGreaterThan(att.replayEndSeq);
      expect(new TextDecoder().decode(att2.replay)).toContain("after-attach-marker");

      await h.terminal.close(session.id);
    },
    TEST_TIMEOUT_MS,
  );

  // Review round 1: flood spanning a simulated lock hold. The sink holds
  // every chunk (and therefore acks nothing, exactly like the IPC gate
  // while locked) until attach() has captured the replay, then releases.
  // Five hold durations catch timing-dependent loss/duplication.
  it("flood across a held sink: replay + live is a byte-exact suffix, nothing lost or duplicated", async () => {
    env = createTestEnv();
    const h = makeHarness(env);
    const { serverId } = await setupServer(h);

    let holding = true;
    const stashed: Uint8Array[] = [];
    const delivered: Uint8Array[] = [];
    const term = new TerminalService({
      store: env.store,
      connectionManager: h.connectionManager,
      logger: noopLogger,
      emit: () => {},
      sendData: (_sessionId, bytes) => {
        if (holding) stashed.push(Uint8Array.from(bytes));
        else delivered.push(Uint8Array.from(bytes));
      },
    });
    cleanups.push(() => term.shutdown());

    const deliveredBytes = (): number =>
      delivered.reduce((n, c) => n + c.byteLength, 0);
    const deliveredText = (): string =>
      new TextDecoder().decode(Buffer.concat(delivered.map((c) => Buffer.from(c))));

    for (const holdMs of [100, 500, 1000, 2000, 4000]) {
      holding = true;
      stashed.length = 0;
      delivered.length = 0;
      const session = await term.open({ serverId, cols: 120, rows: 40 });
      const startedAt = Date.now();
      await term.write(
        session.id,
        "seq 1 200000 | sed 's/$/ flood/'; echo flood-done-42\n",
      );

      // Hold until the duration elapses AND at least 1 MB was produced
      // (replay buffer wraps several times; flow control engages).
      let att = term.attach(session.id);
      while (Date.now() - startedAt < holdMs || att.replayEndSeq < 1_000_000) {
        await new Promise((r) => setTimeout(r, 100));
        att = term.attach(session.id);
        expect(Date.now() - startedAt).toBeLessThan(20_000);
      }
      expect(att.replayStartSeq).toBeGreaterThan(0);
      expect(att.replayEndSeq).toBeGreaterThanOrEqual(1_000_000);
      expect(att.replayStartSeq + att.replay.byteLength).toBe(att.replayEndSeq);
      expect(att.replay.byteLength).toBeLessThanOrEqual(256 * 1024);

      // Release the hold (gate flush) and ack everything as it arrives.
      holding = false;
      delivered.push(...stashed.splice(0));
      let acked = 0;
      let lastEnd = -1;
      let stablePolls = 0;
      while (Date.now() - startedAt < 15_000 && stablePolls < 3) {
        const total = deliveredBytes();
        if (total > acked) {
          await term.ack(session.id, total - acked);
          acked = total;
        }
        await new Promise((r) => setTimeout(r, 200));
        const end = term.attach(session.id).replayEndSeq;
        if (end === lastEnd && deliveredText().includes("flood-done-42")) {
          stablePolls += 1;
        } else {
          stablePolls = 0;
        }
        lastEnd = end;
      }
      expect(Date.now() - startedAt).toBeLessThan(15_000);
      const final = term.attach(session.id);
      expect(final.replayEndSeq).toBe(lastEnd);

      const full = Buffer.concat(delivered.map((c) => Buffer.from(c)));
      expect(full.byteLength).toBe(final.replayEndSeq);
      // Replay is the byte-exact slice [replayStartSeq, replayEndSeq) of
      // the full stream, and replay + live-after-replayEnd is the exact
      // suffix from replayStartSeq — no range delivered twice, none lost.
      const replaySlice = full.subarray(att.replayStartSeq, att.replayEndSeq);
      expect(Buffer.from(att.replay).equals(replaySlice)).toBe(true);
      const suffix = Buffer.concat([
        Buffer.from(att.replay),
        full.subarray(att.replayEndSeq),
      ]);
      expect(suffix.equals(full.subarray(att.replayStartSeq))).toBe(true);

      const suffixText = suffix.toString("utf8");
      expect(suffixText).toContain("flood-done-42");
      const nums = [...suffixText.matchAll(/(\d+) flood/g)].map((m) => Number(m[1]));
      expect(nums.length).toBeGreaterThan(1000);
      expect(nums[nums.length - 1]).toBe(200000);
      // The replay window can start mid-line, so the first parsed number
      // may be a truncated prefix of the real line number; contiguity is
      // asserted from the second complete line onward.
      for (let i = 2; i < nums.length; i++) {
        expect(nums[i]).toBe(nums[i - 1]! + 1);
      }
      // And the full delivered stream is contiguous 1..200000.
      const allNums = [...deliveredText().matchAll(/(\d+) flood/g)].map((m) =>
        Number(m[1]),
      );
      expect(allNums[0]).toBe(1);
      expect(allNums[allNums.length - 1]).toBe(200000);
      for (let i = 1; i < allNums.length; i++) {
        expect(allNums[i]).toBe(allNums[i - 1]! + 1);
      }

      await term.close(session.id);
    }
  }, 300_000);

  it(
    "a session that ends keeps a tombstone attachable once with its exit state",
    async () => {
      env = createTestEnv();
      const h = makeHarness(env);
      const { serverId } = await setupServer(h);
      const session = await openOk(h, serverId);

      await h.terminal.write(session.id, "echo tombstone-marker\n");
      await h.waitForOutput(session.id, "tombstone-marker");
      await h.terminal.write(session.id, "exit\n");
      const exit = await h.waitForExit(session.id);
      expect(exit.reason).toBe("closed");

      // Live-only list contract unchanged; tombstone visible via list(true).
      expect(h.terminal.list().map((s) => s.id)).not.toContain(session.id);
      const withEnded = h.terminal.list(true);
      const tomb = withEnded.find((s) => s.id === session.id);
      expect(tomb?.status).toBe("closed");
      expect(tomb?.exitReason).toBe("closed");

      const att = h.terminal.attach(session.id);
      expect(att.session.status).toBe("closed");
      expect(new TextDecoder().decode(att.replay)).toContain("tombstone-marker");

      // Attach consumes the tombstone.
      expect(() => h.terminal.attach(session.id)).toThrowError(
        expect.objectContaining({ code: "NOT_FOUND" }),
      );
      await expect(h.terminal.close(session.id)).resolves.toBeUndefined();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "session preset: hostile names are rejected before opening; tmux preset leaves a usable shell",
    async () => {
      env = createTestEnv();
      const h = makeHarness(env);
      const { serverId } = await setupServer(h);

      await expect(
        h.terminal.open({
          serverId,
          cols: 80,
          rows: 24,
          sessionMode: "tmux",
          sessionName: "x; echo pwned",
        }),
      ).rejects.toMatchObject({ code: "VALIDATION" });
      await expect(
        h.terminal.open({
          serverId,
          cols: 80,
          rows: 24,
          sessionMode: "zellij",
          sessionName: "$(reboot)",
        }),
      ).rejects.toMatchObject({ code: "VALIDATION" });
      expect(h.terminal.list()).toHaveLength(0);

      // tmux may or may not exist on the fixture host: either way the shell
      // stays usable (its own error, or a live tmux session).
      const session = await h.terminal.open({
        serverId,
        cols: 80,
        rows: 24,
        sessionMode: "tmux",
        sessionName: "meridian",
      });
      await new Promise((r) => setTimeout(r, 500));
      await h.terminal.write(session.id, "echo preset-shell-ok\n");
      await h.waitForOutput(session.id, "preset-shell-ok");
      await h.terminal.close(session.id);
    },
    TEST_TIMEOUT_MS,
  );
});
