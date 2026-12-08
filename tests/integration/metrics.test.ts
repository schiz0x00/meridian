import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ServerInput } from "../../src/shared/schemas";
import type { MeridianEvent } from "../../src/shared/ipc";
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

function expectAllFinite(value: unknown): void {
  if (typeof value === "number") {
    expect(Number.isFinite(value)).toBe(true);
  } else if (Array.isArray(value)) {
    value.forEach(expectAllFinite);
  } else if (typeof value === "object" && value !== null) {
    Object.values(value).forEach(expectAllFinite);
  }
}

describe("real sshd: metrics collection service", () => {
  it("collects a sample, emits metrics:update, records history, second sample has finite rates", async () => {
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
    const events: MeridianEvent[] = [];
    const metrics = new MetricsService({
      store: env.store,
      connectionManager,
      logger: noopLogger,
      emit: (event) => events.push(event),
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

    // Learn + trust the fixture host key.
    const probe = await inventory.probeServer({
      ...baseInput({ keyId: imported.id }),
      serverId: server.id,
    });
    expect(probe.hostKey).not.toBeNull();
    env.store.update((draft) => {
      draft.knownHosts = acceptHostKey(draft, probe.hostKey!, false);
    });

    await metrics.refresh(server.id);

    const snapshots = metrics.getSnapshots();
    const snapshot = snapshots.find((s) => s.serverId === server.id);
    expect(snapshot).toBeDefined();
    expect(snapshot?.status).toBe("online");
    expect(snapshot?.lastError).toBeUndefined();
    const sample = snapshot?.lastSample;
    expect(sample).not.toBeNull();
    expect((sample?.hostname ?? "").length).toBeGreaterThan(0);
    expect(sample?.cpu.coreCount).toBeGreaterThanOrEqual(1);
    expect(sample?.cpu.usagePercent).toBeGreaterThanOrEqual(0);
    expect(sample?.cpu.usagePercent).toBeLessThanOrEqual(100);
    expect(sample?.memory.total).toBeGreaterThan(0);
    expect(sample?.disks.length ?? 0).toBeGreaterThanOrEqual(1);
    expect(sample?.processes.length ?? 0).toBeGreaterThanOrEqual(1);
    expectAllFinite(sample);

    // metrics:update emitted with a history point.
    const updates = events.filter((e) => e.type === "metrics:update");
    expect(updates.length).toBeGreaterThanOrEqual(1);
    const lastUpdate = updates[updates.length - 1];
    if (lastUpdate?.type === "metrics:update") {
      expect(lastUpdate.point).not.toBeNull();
    }

    // History recorded.
    const history = metrics.getHistory(server.id);
    expect(history.length).toBeGreaterThanOrEqual(1);
    expectAllFinite(history);

    // Monitoring state reflects the monitored server.
    expect(metrics.getMonitoringState().active).toBe(true);
    expect(metrics.getMonitoringState().serversMonitored).toBeGreaterThanOrEqual(1);

    // Second collection: rates finite and non-negative.
    await metrics.refresh(server.id);
    const second = metrics.getSnapshots().find((s) => s.serverId === server.id);
    expect(second?.status).toBe("online");
    const secondSample = second?.lastSample;
    expect(secondSample).not.toBeNull();
    for (const disk of secondSample?.disks ?? []) {
      expect(disk.readBytesPerSecond).toBeGreaterThanOrEqual(0);
      expect(disk.writeBytesPerSecond).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(disk.readBytesPerSecond)).toBe(true);
      expect(Number.isFinite(disk.writeBytesPerSecond)).toBe(true);
    }
    for (const iface of secondSample?.network.interfaces ?? []) {
      expect(iface.rxBytesPerSecond).toBeGreaterThanOrEqual(0);
      expect(iface.txBytesPerSecond).toBeGreaterThanOrEqual(0);
    }
    expectAllFinite(secondSample);
    expect(metrics.getHistory(server.id).length).toBeGreaterThanOrEqual(2);

    // Shutdown leaves no timers / pending work (test process must exit).
    await metrics.shutdown();
    await connectionManager.closeAll();
  }, 60_000);

  it("unreachable server ends in error status with lastError", async () => {
    env = createTestEnv();
    const connectionManager = new ConnectionManager({
      store: env.store,
      secrets: env.secrets,
      logger: noopLogger,
      connectTimeoutMs: 2000,
      idleMs: 60_000,
    });
    const inventory = new InventoryService({
      store: env.store,
      secrets: env.secrets,
      logger: noopLogger,
      emit: () => {},
      connectionManager,
      connectTimeoutMs: 2000,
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
    // Port 2299 is not the fixture sshd (closed).
    const dead = inventory.createServer(
      baseInput({ keyId: imported.id, name: "dead", port: SSHD_PORT + 77 }),
    );

    await metrics.refresh(dead.id);

    const snapshot = metrics.getSnapshots().find((s) => s.serverId === dead.id);
    expect(snapshot?.status).toBe("error");
    expect(snapshot?.lastError).toBeDefined();
    expect((snapshot?.lastError?.code ?? "").length).toBeGreaterThan(0);
    expect((snapshot?.lastError?.message ?? "").length).toBeGreaterThan(0);
    expect(snapshot?.lastSample).toBeNull();

    await metrics.shutdown();
    await connectionManager.closeAll();
  }, 60_000);
});
