import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ServerInput } from "../../src/shared/schemas";
import { InventoryService } from "../../src/main/services/inventory";
import { KeyService } from "../../src/main/services/keys";
import { ConnectionManager } from "../../src/main/ssh/connection-manager";
import { MetricsService } from "../../src/main/metrics/service";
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

const CONNECT_TIMEOUT_MS = 4000;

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
    metricsEnabled: true,
    containersEnabled: false,
    containerRuntime: "docker",
    agentForwarding: false,
    keepaliveSeconds: 30,
    hiddenDisks: [],
    ...overrides,
  };
}

describe("process search against fixture sshd", () => {
  it("finds an idle process by unique argument and by PID; injection query is inert", async () => {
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
    // Stop periodic collection noise; search is on-demand.
    metrics.pause();

    // A local idle child (the fixture sshd is on this host, so its `ps`
    // listing includes it). Unique fractional sleep argument.
    const marker = randomBytes(6)
      .toString("hex")
      .replace(/[^0-9]/g, "7")
      .slice(0, 9);
    const sleepArg = `6${marker.slice(0, 5)}.${marker.slice(5)}`;
    const unique = sleepArg;
    let child: ChildProcess | null = spawn("sleep", [sleepArg], {
      stdio: "ignore",
    });
    const scratch = mkdtempSync(join(tmpdir(), "meridian-proc-search-"));
    try {
      expect(child.pid).toBeGreaterThan(0);
      // Give the child a moment to be visible in ps.
      await new Promise((resolve) => setTimeout(resolve, 200));

      const byArg = await metrics.searchProcesses(server.id, unique);
      expect(byArg.some((p) => p.pid === child?.pid)).toBe(true);
      expect(byArg.some((p) => p.command.includes(unique))).toBe(true);

      const byPid = await metrics.searchProcesses(server.id, String(child.pid));
      expect(byPid.some((p) => p.pid === child?.pid)).toBe(true);

      // Shell metacharacters in the query are never placed in a remote
      // command: nothing matches and no file is created.
      const evilPath = join(scratch, "pwned");
      const byEvil = await metrics.searchProcesses(server.id, `; touch ${evilPath}`);
      expect(byEvil).toEqual([]);
      expect(existsSync(evilPath)).toBe(false);
    } finally {
      child?.kill("SIGKILL");
      child = null;
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 60_000);
});
