import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ServerInput } from "../../src/shared/schemas";
import { InventoryService } from "../../src/main/services/inventory";
import { KeyService } from "../../src/main/services/keys";
import { ConnectionManager } from "../../src/main/ssh/connection-manager";
import { acceptHostKey } from "../../src/main/ssh/host-keys";
import { TerminalService } from "../../src/main/terminal/service";
import { SftpService } from "../../src/main/sftp/service";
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
const IDLE_MS = 400;

let env: TestEnv;
const cleanups: Array<() => Promise<void>> = [];

beforeAll(async () => {
  await ensureSshd();
}, 30_000);

afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((fn) => fn()));
  env?.cleanup();
});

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  condition: () => boolean,
  what: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

describe("connection pool against fixture sshd (MaxSessions 10)", () => {
  it("14 concurrent streams plus exec/SFTP/terminal work; pool grows and idles back", async () => {
    env = createTestEnv();
    const connectionManager = new ConnectionManager({
      store: env.store,
      secrets: env.secrets,
      logger: noopLogger,
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
      idleMs: IDLE_MS,
    });
    const inventory = new InventoryService({
      store: env.store,
      secrets: env.secrets,
      logger: noopLogger,
      emit: () => {},
      connectionManager,
      connectTimeoutMs: CONNECT_TIMEOUT_MS,
    });
    const keys = new KeyService({
      store: env.store,
      secrets: env.secrets,
      logger: noopLogger,
      emit: () => {},
      connectionManager,
    });
    const outputBySession = new Map<string, string>();
    const terminal = new TerminalService({
      store: env.store,
      connectionManager,
      logger: noopLogger,
      emit: () => {},
      sendData: (sessionId, bytes) => {
        outputBySession.set(
          sessionId,
          (outputBySession.get(sessionId) ?? "") + Buffer.from(bytes).toString("utf8"),
        );
      },
    });
    const sftp = new SftpService({
      store: env.store,
      connectionManager,
      logger: noopLogger,
      emit: () => {},
    });
    cleanups.push(async () => {
      terminal.shutdown();
      await sftp.shutdown();
      await connectionManager.closeAll();
    });

    const imported = keys.import({
      name: "fixture",
      privateKey: readFixturePrivateKey(),
    });
    const server = inventory.createServer(baseInput({ keyId: imported.id }));
    const probe = await inventory.probeServer({
      ...baseInput({ keyId: imported.id }),
      serverId: server.id,
    });
    expect(probe.hostKey).not.toBeNull();
    env.store.update((draft) => {
      draft.knownHosts = acceptHostKey(draft, probe.hostKey!, false);
    });

    // One terminal first: it pins the first pooled connection.
    const session = await terminal.open({ serverId: server.id, cols: 80, rows: 24 });
    expect(session.status).toBe("open");
    expect(connectionManager.connectionCount(server.id)).toBe(1);

    // 14 concurrent streaming execs of `sleep 3` — more session channels
    // (plus the terminal shell) than the server's MaxSessions of 10 on one
    // connection. Every one must start.
    const runStreams = async (count: number): Promise<void> => {
      const handles = await Promise.all(
        Array.from({ length: count }, () =>
          connectionManager.execStream(server.id, "sleep 3"),
        ),
      );
      expect(handles).toHaveLength(count);
      expect(handles.every((h) => !h.closed)).toBe(true);
      await Promise.all(
        handles.map(
          (h) =>
            new Promise<void>((resolve) => {
              h.onClose(() => resolve());
            }),
        ),
      );
    };

    const fourteen = runStreams(14);
    await waitFor(
      () => connectionManager.sessionCount(server.id) >= 14,
      "14 streams open",
    );
    expect(connectionManager.connectionCount(server.id)).toBe(2);

    // While the 14 run: a buffered exec, an SFTP listing and terminal I/O
    // all succeed.
    const execResult = await connectionManager.exec(server.id, "echo pool-ok");
    expect(execResult.stdout).toContain("pool-ok");
    const listing = await sftp.list(server.id, "/");
    expect(Array.isArray(listing.entries)).toBe(true);
    await terminal.write(session.id, "echo term-pool-ok\n");
    await waitFor(
      () => (outputBySession.get(session.id) ?? "").includes("term-pool-ok"),
      "terminal output while streams run",
    );

    await fourteen;
    await sftp.shutdown();
    // Only the terminal's lease remains, on the first connection.
    expect(connectionManager.refCount(server.id)).toBe(1);
    await waitFor(
      () => connectionManager.connectionCount(server.id) === 1,
      "extra connection idle-closed",
    );

    // Close the terminal: the first connection idles away too.
    await terminal.close(session.id);
    await waitFor(
      () => connectionManager.connectionCount(server.id) === 0,
      "pool drained",
    );
    expect(connectionManager.refCount(server.id)).toBe(0);
    expect(connectionManager.sessionCount(server.id)).toBe(0);

    // 24 concurrent streams also work, on 3 connections (soft limit 8).
    const twentyFour = runStreams(24);
    await waitFor(
      () => connectionManager.sessionCount(server.id) >= 24,
      "24 streams open",
    );
    expect(connectionManager.connectionCount(server.id)).toBe(3);
    await twentyFour;
    await waitFor(
      () => connectionManager.connectionCount(server.id) === 0,
      "pool drained",
    );
    expect(connectionManager.refCount(server.id)).toBe(0);
    expect(connectionManager.sessionCount(server.id)).toBe(0);

    await connectionManager.closeAll();
    expect(connectionManager.connectionCount(server.id)).toBe(0);
  }, 90_000);
});
