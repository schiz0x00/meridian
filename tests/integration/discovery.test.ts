import { createServer } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MeridianEvent } from "../../src/shared/ipc";
import { DiscoveryService } from "../../src/main/discovery/service";
import { InventoryService } from "../../src/main/services/inventory";
import { KeyService } from "../../src/main/services/keys";
import type { DiscoveredHost } from "../../src/shared/types";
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
 * Loopback only: every scan below targets 127.0.0.0/8 addresses. No test in
 * this file (or the unit suite) ever scans a non-loopback range.
 */
const TIMEOUT = 60_000;

let env: TestEnv;
let discovery: DiscoveryService;
let serverId: string;
const doneEvents: { scanId: string; found: DiscoveredHost[]; cancelled: boolean }[] =
  [];

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

beforeAll(async () => {
  await ensureSshd();
  env = createTestEnv();
  const inventory = new InventoryService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: () => undefined,
  });
  const keys = new KeyService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: () => undefined,
  });
  const imported = keys.import({
    name: "fixture",
    privateKey: readFixturePrivateKey(),
  });
  const server = inventory.createServer({
    name: "discovery-fixture",
    host: SSHD_HOST,
    port: SSHD_PORT,
    username: SSHD_USER,
    authType: "key",
    keyId: imported.id,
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
  });
  serverId = server.id;
  discovery = new DiscoveryService({
    store: env.store,
    logger: noopLogger,
    emit: (event: MeridianEvent) => {
      if (event.type === "discovery:done") {
        doneEvents.push({
          scanId: event.scanId,
          found: event.found,
          cancelled: event.cancelled,
        });
      }
    },
  });
}, 30_000);

afterAll(async () => {
  await discovery?.shutdown().catch(() => undefined);
  env?.cleanup();
});

describe("discovery against local sshd (loopback only)", () => {
  it(
    "interfaces() lists local IPv4 addresses",
    () => {
      const ifaces = discovery.interfaces();
      expect(Array.isArray(ifaces)).toBe(true);
      for (const iface of ifaces) {
        expect(iface.address).toMatch(/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/);
        expect(iface.name.length).toBeGreaterThan(0);
      }
    },
    TIMEOUT,
  );

  it(
    "scan of 127.0.0.1/32 on the fixture port finds sshd with an SSH banner",
    async () => {
      const { scanId } = await discovery.scan({
        cidr: "127.0.0.1/32",
        port: SSHD_PORT,
      });
      const found = await discovery.whenDone(scanId);
      expect(found).toHaveLength(1);
      expect(found[0]?.host).toBe("127.0.0.1");
      expect(found[0]?.port).toBe(SSHD_PORT);
      expect(found[0]?.banner).toContain("SSH-");
      expect(found[0]?.knownServerId).toBe(serverId);
      expect(found[0]?.latencyMs).toBeGreaterThanOrEqual(0);

      const done = doneEvents.find((e) => e.scanId === scanId);
      expect(done?.cancelled).toBe(false);
      expect(done?.found).toHaveLength(1);
    },
    TIMEOUT,
  );

  it(
    "scan of a closed loopback port finds nothing",
    async () => {
      const closedPort = await freePort();
      const { scanId } = await discovery.scan({
        cidr: "127.0.0.2/32",
        port: closedPort,
      });
      const found = await discovery.whenDone(scanId);
      expect(found).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "rejects public CIDRs and oversized (/16) ranges with VALIDATION",
    async () => {
      await expect(
        discovery.scan({ cidr: "8.8.8.0/24", port: 22 }),
      ).rejects.toMatchObject({
        code: "VALIDATION",
      });
      await expect(
        discovery.scan({ cidr: "192.168.0.0/16", port: 22 }),
      ).rejects.toMatchObject({
        code: "VALIDATION",
      });
      await expect(
        discovery.scan({ cidr: "127.0.0.0/21", port: 22 }),
      ).rejects.toMatchObject({
        code: "VALIDATION",
      });
    },
    TIMEOUT,
  );

  it(
    "a second concurrent scan is rejected with CONFLICT; cancel settles the first",
    async () => {
      const { scanId } = await discovery.scan({
        cidr: "127.0.0.0/30",
        port: SSHD_PORT,
      });
      await expect(
        discovery.scan({ cidr: "127.0.0.1/32", port: SSHD_PORT }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await discovery.cancel(scanId);
      const done = doneEvents.find((e) => e.scanId === scanId);
      expect(done).toBeDefined();
    },
    TIMEOUT,
  );
});
