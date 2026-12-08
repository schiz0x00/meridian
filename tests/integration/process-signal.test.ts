import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ServerInput } from "../../src/shared/schemas";
import { MeridianError } from "../../src/shared/ipc";
import { InventoryService } from "../../src/main/services/inventory";
import { KeyService } from "../../src/main/services/keys";
import { ConnectionManager } from "../../src/main/ssh/connection-manager";
import { MetricsService } from "../../src/main/metrics/service";
import { acceptHostKey } from "../../src/main/ssh/host-keys";
import {
  SSHD_PORT,
  createTestEnv,
  ensureSshd,
  noopLogger,
  readFixturePrivateKey,
  type TestEnv,
} from "./helpers/sshd";

const CONNECT_TIMEOUT_MS = 4000;

let env: TestEnv;
const cleanups: Array<() => Promise<void>> = [];
const children: ChildProcess[] = [];

beforeAll(async () => {
  await ensureSshd();
}, 30_000);

afterEach(async () => {
  // Always kill disposable children spawned by the test itself.
  for (const child of children.splice(0)) {
    try {
      if (!child.killed && child.pid !== undefined) child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  }
  await Promise.allSettled(cleanups.splice(0).map((fn) => fn()));
  env?.cleanup();
});

function baseInput(overrides: Partial<ServerInput> = {}): ServerInput {
  return {
    name: "fixture",
    host: "127.0.0.1",
    port: SSHD_PORT,
    username: process.env.MERIDIAN_SSHD_USER ?? process.env.USER ?? "makan",
    authType: "key",
    groupIds: [],
    tags: [],
    notes: "",
    terminalType: "ssh",
    sftpDefaultDir: "/",
    metricsEnabled: true,
    containersEnabled: false,
    containerRuntime: "docker",
    agentForwarding: false,
    keepaliveSeconds: 30,
    hiddenDisks: [],
    ...overrides,
  };
}

function waitForExit(child: ChildProcess, timeoutMs = 10_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("child did not exit in time")),
      timeoutMs,
    );
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function setup() {
  env = createTestEnv();
  const connectionManager = new ConnectionManager({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    idleMs: 60_000,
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
  const metrics = new MetricsService({
    store: env.store,
    connectionManager,
    logger: noopLogger,
    emit: () => {},
  });
  cleanups.push(async () => {
    await metrics.shutdown();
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
  return { metrics, server };
}

describe("real sshd: process signals", () => {
  it("TERM through the service kills only the spawned child", async () => {
    const { metrics, server } = await setup();

    const child = spawn("sleep", ["300"], { stdio: "ignore" });
    children.push(child);
    expect(child.pid).toBeGreaterThan(1);
    expect(child.exitCode).toBeNull();

    const result = await metrics.signalProcess(server.id, child.pid!, "TERM");
    expect(result).toEqual({ delivered: true });

    await waitForExit(child);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  }, 60_000);

  it("a non-existent pid gives NOT_FOUND", async () => {
    const { metrics, server } = await setup();

    // A pid far above any live process on this test machine.
    let deadPid = 4_194_000;
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        process.kill(deadPid, 0);
        deadPid -= 1;
      } catch {
        break;
      }
    }

    let thrown: unknown = null;
    try {
      await metrics.signalProcess(server.id, deadPid, "TERM");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(MeridianError);
    expect((thrown as MeridianError).code).toBe("NOT_FOUND");
  }, 60_000);
});
