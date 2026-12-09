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

describe("real sshd: custom metrics (T10d M7)", () => {
  it("collects echo, JSON and timed-out custom metrics in the normal sample", async () => {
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
    const server = inventory.createServer(
      baseInput({
        keyId: imported.id,
        customMetrics: [
          { label: "Answer", command: "echo 42", unit: "" },
          {
            label: "Latency",
            command: 'echo \'{"value":1.5,"unit":"ms"}\'',
            unit: "s",
          },
          { label: "Slow", command: "sleep 5", unit: "" },
        ],
      }),
    );
    expect(server.customMetrics).toHaveLength(3);

    const probe = await inventory.probeServer({
      ...baseInput({ keyId: imported.id }),
      serverId: server.id,
    });
    env.store.update((draft) => {
      draft.knownHosts = acceptHostKey(draft, probe.hostKey!, false);
    });

    await metrics.refresh(server.id);
    const snapshot = metrics.getSnapshots().find((s) => s.serverId === server.id);
    expect(snapshot?.status).toBe("online");
    const custom = snapshot?.lastSample?.custom ?? [];
    expect(custom).toHaveLength(3);
    expect(custom[0]).toMatchObject({ label: "Answer", value: 42 });
    expect(custom[1]).toMatchObject({ label: "Latency", value: 1.5, unit: "ms" });
    // sleep 5 exceeds the 2s timeout: no value, others still collected,
    // and the rest of the sample is intact.
    expect(custom[2]?.value).toBeNull();
    expect(custom[2]?.state).toBe("unknown");
    if (custom[2]?.reason !== undefined) {
      expect(custom[2].reason).toMatch(/timed out|no output/);
    }
    expect(snapshot?.lastSample?.hostname).toBeTruthy();
  }, 60_000);
});
