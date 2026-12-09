import { connect, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ServerInput } from "../../src/shared/schemas";
import { InventoryService } from "../../src/main/services/inventory";
import { KeyService } from "../../src/main/services/keys";
import { ProxyService } from "../../src/main/services/proxies";
import { ConnectionManager } from "../../src/main/ssh/connection-manager";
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

const TIMEOUT = 60_000;

/* -------------------------------------------------------------------------- */
/* Minimal SOCKS5 server on loopback (optional username/password auth)         */
/* -------------------------------------------------------------------------- */

interface SocksServer {
  port: number;
  close(): Promise<void>;
}

async function startSocks5Server(opts: {
  username?: string;
  password?: string;
}): Promise<SocksServer> {
  const needsAuth = opts.username !== undefined;
  const server: Server = createServer((socket: Socket) => {
    socket.on("error", () => undefined);
    let buffer = Buffer.alloc(0);
    let stage: "greeting" | "auth" | "request" | "pipe" = "greeting";
    let upstream: Socket | null = null;

    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      try {
        if (stage === "greeting") {
          if (buffer.length < 2) return;
          const nmethods = buffer[1]!;
          if (buffer.length < 2 + nmethods) return;
          const methods = [...buffer.subarray(2, 2 + nmethods)];
          buffer = buffer.subarray(2 + nmethods);
          if (needsAuth) {
            if (!methods.includes(0x02)) {
              socket.write(Buffer.from([0x05, 0xff]));
              socket.destroy();
              return;
            }
            socket.write(Buffer.from([0x05, 0x02]));
            stage = "auth";
          } else {
            socket.write(Buffer.from([0x05, 0x00]));
            stage = "request";
          }
        }
        if (stage === "auth") {
          if (buffer.length < 2) return;
          const ulen = buffer[1]!;
          if (buffer.length < 2 + ulen + 1) return;
          const username = buffer.toString("utf8", 2, 2 + ulen);
          const plen = buffer[2 + ulen]!;
          if (buffer.length < 2 + ulen + 1 + plen) return;
          const password = buffer.toString("utf8", 2 + ulen + 1, 2 + ulen + 1 + plen);
          buffer = buffer.subarray(2 + ulen + 1 + plen);
          const ok = username === opts.username && password === (opts.password ?? "");
          socket.write(Buffer.from([0x01, ok ? 0x00 : 0x01]));
          if (!ok) {
            socket.destroy();
            return;
          }
          stage = "request";
        }
        if (stage === "request") {
          if (buffer.length < 4) return;
          const atyp = buffer[3]!;
          let host: string;
          let offset = 4;
          if (atyp === 0x01) {
            if (buffer.length < offset + 4 + 2) return;
            host = [...buffer.subarray(offset, offset + 4)].join(".");
            offset += 4;
          } else if (atyp === 0x03) {
            if (buffer.length < offset + 1) return;
            const len = buffer[offset]!;
            if (buffer.length < offset + 1 + len + 2) return;
            host = buffer.toString("utf8", offset + 1, offset + 1 + len);
            offset += 1 + len;
          } else {
            socket.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            socket.destroy();
            return;
          }
          const port = buffer.readUInt16BE(offset);
          const rest = buffer.subarray(offset + 2);
          buffer = Buffer.alloc(0);
          stage = "pipe";
          upstream = connect({ host, port });
          upstream.once("error", () => {
            socket.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            socket.destroy();
          });
          upstream.once("connect", () => {
            socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
            if (rest.length > 0) upstream!.write(rest);
            upstream!.pipe(socket);
            socket.pipe(upstream!);
          });
        }
      } catch {
        socket.destroy();
      }
    });
    socket.once("close", () => upstream?.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/** Ask the OS for a currently-free loopback port, then release it (closed port). */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/* -------------------------------------------------------------------------- */
/* Fixture                                                                     */
/* -------------------------------------------------------------------------- */

let env: TestEnv;
let inventory: InventoryService;
let proxies: ProxyService;
let connectionManager: ConnectionManager;
let keyId: string;
let noAuthProxy: SocksServer;
let authProxy: SocksServer;
let noAuthProfileId: string;
let authProfileId: string;
let wrongAuthProfileId: string;

function serverInput(overrides: Partial<ServerInput> = {}): ServerInput {
  return {
    name: "via-proxy",
    host: SSHD_HOST,
    port: SSHD_PORT,
    username: SSHD_USER,
    authType: "key",
    keyId,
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

beforeAll(async () => {
  await ensureSshd();
  noAuthProxy = await startSocks5Server({});
  authProxy = await startSocks5Server({ username: "alice", password: "s3cret" });

  env = createTestEnv();
  connectionManager = new ConnectionManager({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    connectTimeoutMs: 8000,
    idleMs: 60_000,
  });
  inventory = new InventoryService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: () => undefined,
    connectionManager,
    connectTimeoutMs: 8000,
  });
  const keys = new KeyService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: () => undefined,
    connectionManager,
  });
  keyId = keys.import({ name: "fixture", privateKey: readFixturePrivateKey() }).id;

  proxies = new ProxyService({
    store: env.store,
    secrets: env.secrets,
    emit: () => undefined,
  });
  noAuthProfileId = proxies.save({
    name: "loopback-noauth",
    host: "127.0.0.1",
    port: noAuthProxy.port,
  }).id;
  authProfileId = proxies.save({
    name: "loopback-auth",
    host: "127.0.0.1",
    port: authProxy.port,
    username: "alice",
    password: "s3cret",
  }).id;
  wrongAuthProfileId = proxies.save({
    name: "loopback-wrong-auth",
    host: "127.0.0.1",
    port: authProxy.port,
    username: "alice",
    password: "wrong-password",
  }).id;

  // Learn + trust the sshd host key via a direct probe.
  const direct = inventory.createServer(serverInput({ name: "direct-trust" }));
  const probe = await inventory.probeServer({
    ...serverInput({ name: "direct-trust" }),
    serverId: direct.id,
  });
  expect(probe.hostKey).not.toBeNull();
  env.store.update((draft) => {
    draft.knownHosts = acceptHostKey(draft, probe.hostKey!, false);
  });
  inventory.deleteServer(direct.id);
}, 30_000);

afterAll(async () => {
  await connectionManager?.closeAll().catch(() => undefined);
  await connectionManager?.shutdown().catch(() => undefined);
  await noAuthProxy?.close().catch(() => undefined);
  await authProxy?.close().catch(() => undefined);
  env?.cleanup();
});

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

describe("proxy profiles against local sshd through loopback SOCKS5", () => {
  it(
    "proxies.test reports staged success without auth",
    async () => {
      const result = await proxies.test({
        id: noAuthProfileId,
        targetHost: SSHD_HOST,
        targetPort: SSHD_PORT,
      });
      expect(result.ok).toBe(true);
      expect(result.reachable).toBe(true);
      expect(result.authenticated).toBe(true);
      expect(result.connected).toBe(true);
      expect(result.error).toBeUndefined();
      expect(result.stages.map((s) => [s.id, s.status])).toEqual([
        ["tcp", "ok"],
        ["greeting", "ok"],
        ["connect", "ok"],
      ]);
      expect(typeof result.latencyMs).toBe("number");
    },
    TIMEOUT,
  );

  it(
    "proxies.test succeeds with correct username/password",
    async () => {
      const result = await proxies.test({
        id: authProfileId,
        targetHost: SSHD_HOST,
        targetPort: SSHD_PORT,
      });
      expect(result.ok).toBe(true);
      expect(result.stages.every((s) => s.status === "ok")).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "proxies.test gives the credentials error for a wrong proxy password",
    async () => {
      const result = await proxies.test({
        id: wrongAuthProfileId,
        targetHost: SSHD_HOST,
        targetPort: SSHD_PORT,
      });
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe("AUTH_FAILED");
      expect(result.error?.message).toContain("refused the credentials");
      const greeting = result.stages.find((s) => s.id === "greeting");
      expect(greeting?.status).toBe("failed");
      expect(result.stages.find((s) => s.id === "connect")?.status).toBe("skipped");
    },
    TIMEOUT,
  );

  it(
    "proxies.test gives the no-route error when the proxy is down",
    async () => {
      const downPort = await freePort();
      const down = proxies.save({
        name: "loopback-down",
        host: "127.0.0.1",
        port: downPort,
      });
      const result = await proxies.test({
        id: down.id,
        targetHost: SSHD_HOST,
        targetPort: SSHD_PORT,
      });
      expect(result.ok).toBe(false);
      expect(result.reachable).toBe(false);
      expect(result.error?.message).toContain("No route to proxy");
      expect(result.stages.find((s) => s.id === "tcp")?.status).toBe("failed");
      expect(result.stages.find((s) => s.id === "greeting")?.status).toBe("skipped");
    },
    TIMEOUT,
  );

  it(
    "proxies.test reports could-not-reach-target when the target port is closed",
    async () => {
      const closedPort = await freePort();
      const result = await proxies.test({
        id: noAuthProfileId,
        targetHost: SSHD_HOST,
        targetPort: closedPort,
      });
      expect(result.ok).toBe(false);
      expect(result.error?.message).toContain("Proxy could not reach target");
      expect(result.stages.find((s) => s.id === "connect")?.status).toBe("failed");
    },
    TIMEOUT,
  );

  it(
    "a server profile with proxyId connects through the proxy and runs echo ok",
    async () => {
      const server = inventory.createServer(
        serverInput({ name: "via-noauth", proxyId: noAuthProfileId }),
      );
      const probe = await inventory.probeServer({
        ...serverInput({ name: "via-noauth", proxyId: noAuthProfileId }),
        serverId: server.id,
      });
      expect(probe.authenticated).toBe(true);
      expect(probe.error).toBeUndefined();

      const exec = await connectionManager.exec(server.id, "echo ok", {
        timeoutMs: 15_000,
      });
      expect(exec.stdout).toContain("ok");
    },
    TIMEOUT,
  );

  it(
    "a server profile with an authenticated proxy connects with the right password",
    async () => {
      const server = inventory.createServer(
        serverInput({ name: "via-auth", proxyId: authProfileId }),
      );
      const probe = await inventory.probeServer({
        ...serverInput({ name: "via-auth", proxyId: authProfileId }),
        serverId: server.id,
      });
      expect(probe.authenticated).toBe(true);
      const exec = await connectionManager.exec(server.id, "echo ok", {
        timeoutMs: 15_000,
      });
      expect(exec.stdout).toContain("ok");
    },
    TIMEOUT,
  );

  it(
    "a server through a proxy with a wrong password does not authenticate",
    async () => {
      const server = inventory.createServer(
        serverInput({ name: "via-wrong", proxyId: wrongAuthProfileId }),
      );
      const probe = await inventory.probeServer({
        ...serverInput({ name: "via-wrong", proxyId: wrongAuthProfileId }),
        serverId: server.id,
      });
      expect(probe.authenticated).toBe(false);
      expect(probe.error).toBeDefined();
      expect(probe.reachable).toBe(false);
    },
    TIMEOUT,
  );

  it(
    "proxies.test defaults the target to the first server using the profile",
    async () => {
      const result = await proxies.test({ id: noAuthProfileId });
      expect(result.ok).toBe(true);
      expect(result.target).toEqual({ host: SSHD_HOST, port: SSHD_PORT });
    },
    TIMEOUT,
  );

  it(
    "deleting a proxy in use is refused with CONFLICT naming the server",
    async () => {
      const error: unknown = await Promise.resolve()
        .then(() => proxies.remove(noAuthProfileId))
        .catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "CONFLICT" });
      expect((error as Error).message).toContain("via-noauth");
    },
    TIMEOUT,
  );
});
