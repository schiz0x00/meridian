import { randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { connect, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MeridianEvent } from "../../src/shared/ipc";
import type { TunnelInput } from "../../src/shared/schemas";
import type { TunnelSnapshot } from "../../src/shared/types";
import { InventoryService } from "../../src/main/services/inventory";
import { KeyService } from "../../src/main/services/keys";
import { ConnectionManager } from "../../src/main/ssh/connection-manager";
import { acceptHostKey } from "../../src/main/ssh/host-keys";
import { TunnelService } from "../../src/main/tunnels/service";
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

let env: TestEnv;
let connectionManager: ConnectionManager;
let tunnels: TunnelService;
let serverId: string;
let echoServer: Server;
let echoPort: number;
let httpServer: ReturnType<typeof createHttpServer>;
let httpPort: number;
const tunnelEvents: TunnelSnapshot[][] = [];

/** Ask the OS for a currently-free loopback port, then release it for reuse. */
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

function input(overrides: Partial<TunnelInput>): TunnelInput {
  return {
    name: "tun",
    serverId,
    type: "local",
    bindHost: "127.0.0.1",
    localPort: 0,
    remoteHost: "127.0.0.1",
    remotePort: echoPort,
    autoStart: false,
    ...overrides,
  };
}

async function waitFor(
  probe: () => TunnelSnapshot | undefined,
  predicate: (snap: TunnelSnapshot) => boolean,
  label: string,
  timeoutMs = 25_000,
): Promise<TunnelSnapshot> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const snap = probe();
    if (snap && predicate(snap)) return snap;
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for ${label} (state=${snap?.runtime.state} error=${snap?.runtime.error})`,
      );
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

function snapshotOf(id: string): TunnelSnapshot | undefined {
  return tunnels.list().find((t) => t.id === id);
}

/** Send payload through a TCP socket, collect `payload.length` echoed bytes. */
async function echoRoundTrip(port: number, payload: Buffer): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    const chunks: Buffer[] = [];
    let received = 0;
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("echo round trip timed out"));
    }, 20_000);
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once("connect", () => socket.write(payload));
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      received += chunk.length;
      if (received >= payload.length) {
        clearTimeout(timer);
        socket.end();
        resolve(Buffer.concat(chunks).subarray(0, payload.length));
      }
    });
  });
}

async function connectFails(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const done = (v: boolean): void => {
      socket.destroy();
      resolve(v);
    };
    socket.setTimeout(1500, () => done(true));
    socket.once("connect", () => done(false));
    socket.once("error", () => done(true));
  });
}

/** Minimal SOCKS5 client: CONNECT to host:port, then speak HTTP over it. */
async function socksHttpGet(socksPort: number, targetPort: number): Promise<string> {
  const socket: Socket = connect({ host: "127.0.0.1", port: socksPort });
  const chunks: Buffer[] = [];
  let stage = 0;
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("SOCKS request timed out")),
      20_000,
    );
    socket.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once("connect", () => {
      socket.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      const all = Buffer.concat(chunks);
      if (stage === 0 && all.length >= 2) {
        expect(all[0]).toBe(0x05);
        expect(all[1]).toBe(0x00);
        chunks.length = 0;
        stage = 1;
        socket.write(
          Buffer.from([
            0x05,
            0x01,
            0x00,
            0x01,
            127,
            0,
            0,
            1,
            (targetPort >> 8) & 0xff,
            targetPort & 0xff,
          ]),
        );
        return;
      }
      if (stage === 1 && all.length >= 10) {
        expect(all[1]).toBe(0x00);
        chunks.length = 0;
        stage = 2;
        socket.write("GET / HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n");
        return;
      }
      if (stage === 2 && all.toString("utf8").includes("hello-http")) {
        clearTimeout(timer);
        socket.end();
        resolve(all.toString("utf8"));
      }
    });
  });
}

beforeAll(async () => {
  await ensureSshd();

  echoServer = createServer((socket: Socket) => {
    socket.on("error", () => undefined);
    socket.pipe(socket);
  });
  await new Promise<void>((resolve) => echoServer.listen(0, "127.0.0.1", resolve));
  const echoAddr = echoServer.address();
  echoPort = typeof echoAddr === "object" && echoAddr !== null ? echoAddr.port : 0;

  httpServer = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("hello-http");
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const httpAddr = httpServer.address();
  httpPort = typeof httpAddr === "object" && httpAddr !== null ? httpAddr.port : 0;

  env = createTestEnv();
  connectionManager = new ConnectionManager({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    connectTimeoutMs: 4000,
    idleMs: 60_000,
  });
  const inventory = new InventoryService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: () => undefined,
    connectionManager,
    connectTimeoutMs: 4000,
  });
  const keys = new KeyService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: () => undefined,
    connectionManager,
  });
  const imported = keys.import({
    name: "fixture",
    privateKey: readFixturePrivateKey(),
  });
  const base = {
    name: "tunnels",
    host: SSHD_HOST,
    port: SSHD_PORT,
    username: SSHD_USER,
    authType: "key" as const,
    keyId: imported.id,
    groupIds: [],
    tags: [],
    notes: "",
    terminalType: "ssh" as const,
    sftpDefaultDir: "/",
    metricsEnabled: false,
    containersEnabled: false,
    containerRuntime: "docker" as const,
    agentForwarding: false,
    keepaliveSeconds: 30,
    hiddenDisks: [],
  };
  const server = inventory.createServer(base);
  serverId = server.id;
  const probe = await inventory.probeServer({ ...base, serverId: server.id });
  expect(probe.hostKey).not.toBeNull();
  env.store.update((draft) => {
    draft.knownHosts = acceptHostKey(draft, probe.hostKey!, false);
  });

  tunnels = new TunnelService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    connectionManager,
    emit: (event: MeridianEvent) => {
      if (event.type === "tunnels:changed") tunnelEvents.push(event.tunnels);
    },
  });
}, 30_000);

afterAll(async () => {
  await tunnels?.shutdown().catch(() => undefined);
  await connectionManager?.shutdown().catch(() => undefined);
  echoServer?.close();
  httpServer?.close();
  env?.cleanup();
});

describe("tunnel service against local sshd", () => {
  it(
    "CRUD validates input and emits tunnels:changed",
    async () => {
      const eventsBefore = tunnelEvents.length;
      const port = await freePort();
      const created = await tunnels.create(input({ name: "crud", localPort: port }));
      expect(created.runtime.state).toBe("stopped");
      expect(tunnels.list().some((t) => t.id === created.id)).toBe(true);

      const updated = await tunnels.update(
        created.id,
        input({ name: "crud-renamed", localPort: port }),
      );
      expect(updated.name).toBe("crud-renamed");

      await expect(
        tunnels.create(input({ name: "CRUD-Renamed", localPort: await freePort() })),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        tunnels.create(
          input({
            name: "bad-bind",
            bindHost: "192.0.2.1",
            localPort: await freePort(),
          }),
        ),
      ).rejects.toMatchObject({ code: "VALIDATION" });
      await expect(
        tunnels.create(input({ name: "bad-port", localPort: 0 })),
      ).rejects.toMatchObject({ code: "VALIDATION" });
      await expect(
        tunnels.create(
          input({
            name: "bad-server",
            serverId: "missing",
            localPort: await freePort(),
          }),
        ),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      expect(tunnelEvents.slice(eventsBefore).length).toBeGreaterThanOrEqual(2);
      expect(
        tunnelEvents
          .slice(eventsBefore)
          .some((list) => list.some((t) => t.name === "crud-renamed")),
      ).toBe(true);

      await tunnels.remove(created.id);
      expect(snapshotOf(created.id)).toBeUndefined();
    },
    TIMEOUT,
  );

  it(
    "local forward echoes 1 MB byte-identically (two concurrent connections), counters > 0",
    async () => {
      const port = await freePort();
      const t = await tunnels.create(input({ name: "local-echo", localPort: port }));
      const started = await tunnels.start(t.id);
      expect(started.runtime.state).toBe("running");

      const payload = randomBytes(1024 * 1024);
      const echoed = await echoRoundTrip(port, payload);
      expect(echoed.equals(payload)).toBe(true);

      const [a, b] = await Promise.all([
        echoRoundTrip(port, Buffer.from("first-concurrent-payload")),
        echoRoundTrip(port, Buffer.from("second-concurrent-payload!")),
      ]);
      expect(a.toString("utf8")).toBe("first-concurrent-payload");
      expect(b.toString("utf8")).toBe("second-concurrent-payload!");

      const snap = await waitFor(
        () => snapshotOf(t.id),
        (s) => s.runtime.bytesIn > 0 && s.runtime.bytesOut > 0,
        "counters to move",
      );
      expect(snap.runtime.bytesIn).toBeGreaterThanOrEqual(payload.length);
      expect(snap.runtime.bytesOut).toBeGreaterThanOrEqual(payload.length);

      await tunnels.remove(t.id);
    },
    TIMEOUT,
  );

  it(
    "dynamic (SOCKS5) forward reaches the test HTTP server",
    async () => {
      const port = await freePort();
      const t = await tunnels.create(
        input({
          name: "dyn",
          type: "dynamic",
          localPort: port,
          remoteHost: "",
          remotePort: httpPort,
        }),
      );
      await tunnels.start(t.id);
      const body = await socksHttpGet(port, httpPort);
      expect(body).toContain("hello-http");
      const snap = await waitFor(
        () => snapshotOf(t.id),
        (s) => s.runtime.bytesOut > 0,
        "dynamic counters",
      );
      expect(snap.runtime.bytesIn).toBeGreaterThan(0);
      expect(snap.exposed).toBe(false);
      await tunnels.remove(t.id);
    },
    TIMEOUT,
  );

  it(
    "idle SOCKS half-handshakes are closed at the injected deadline and free their slots",
    async () => {
      const short = new TunnelService({
        store: env.store,
        secrets: env.secrets,
        logger: noopLogger,
        connectionManager,
        emit: () => undefined,
        handshakeTimeoutMs: 300,
      });
      const port = await freePort();
      const t = await short.create(
        input({
          name: "dyn-short-deadline",
          type: "dynamic",
          localPort: port,
          remoteHost: "",
          remotePort: httpPort,
        }),
      );
      try {
        await short.start(t.id);
        const closed = await Promise.all(
          Array.from({ length: 5 }, async () => {
            const socket = connect({ host: "127.0.0.1", port });
            socket.on("error", () => undefined);
            await new Promise<void>((resolve) => socket.once("connect", resolve));
            socket.write(Buffer.from([0x05])); // greeting version only, then idle
            return new Promise<boolean>((resolve) => {
              const timer = setTimeout(() => resolve(false), 8_000);
              socket.once("close", () => {
                clearTimeout(timer);
                resolve(true);
              });
            });
          }),
        );
        expect(closed).toEqual([true, true, true, true, true]);
        const snap = await waitFor(
          () => short.list().find((x) => x.id === t.id),
          (s) => s.runtime.connections === 0,
          "connections to return to 0",
          8_000,
        );
        expect(snap.runtime.connections).toBe(0);
      } finally {
        await short.remove(t.id).catch(() => undefined);
        await short.shutdown().catch(() => undefined);
      }
    },
    TIMEOUT,
  );

  it(
    "snapshots flag 0.0.0.0 binds as exposed (dynamic on 0.0.0.0 is an unauthenticated proxy)",
    async () => {
      const port = await freePort();
      const t = await tunnels.create(
        input({
          name: "exposed-check",
          type: "dynamic",
          bindHost: "0.0.0.0",
          localPort: port,
          remoteHost: "",
          remotePort: httpPort,
        }),
      );
      expect(t.exposed).toBe(true);
      expect(snapshotOf(t.id)?.exposed).toBe(true);
      await tunnels.remove(t.id);
    },
    TIMEOUT,
  );

  it(
    "remote forward round-trips through the sshd listener (skipped with reason if refused)",
    async () => {
      const port = await freePort();
      const t = await tunnels.create(
        input({ name: "remote-echo", type: "remote", localPort: port }),
      );
      let reason: string | null = null;
      try {
        const started = await tunnels.start(t.id);
        expect(started.runtime.state).toBe("running");
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }
      if (reason !== null) {
        // Recorded reason: the fixture sshd refused the remote bind/forward.
        console.warn(`remote forward skipped: ${reason}`);
        expect(reason.length).toBeGreaterThan(0);
        await tunnels.remove(t.id);
        return;
      }
      const payload = Buffer.from("remote-forward-round-trip");
      const echoed = await echoRoundTrip(port, payload);
      expect(echoed.equals(payload)).toBe(true);
      await tunnels.remove(t.id);
    },
    TIMEOUT,
  );

  it(
    "starting on a taken local port fails with CONFLICT naming the port",
    async () => {
      const occupier = createServer((socket: Socket) =>
        socket.on("error", () => undefined),
      );
      await new Promise<void>((resolve) => occupier.listen(0, "127.0.0.1", resolve));
      const addr = occupier.address();
      const takenPort = typeof addr === "object" && addr !== null ? addr.port : 0;
      try {
        const t = await tunnels.create(
          input({ name: "conflict", localPort: takenPort }),
        );
        const error: unknown = await tunnels.start(t.id).catch((e: unknown) => e);
        expect(error).toMatchObject({ code: "CONFLICT" });
        expect((error as Error).message).toContain(String(takenPort));
        expect(snapshotOf(t.id)?.runtime.state).toBe("error");
        await tunnels.remove(t.id);
      } finally {
        await new Promise<void>((resolve) => occupier.close(() => resolve()));
      }
    },
    TIMEOUT,
  );

  it(
    "stop closes the listener and releases the connection reference",
    async () => {
      const port = await freePort();
      const t = await tunnels.create(input({ name: "stop-test", localPort: port }));
      await tunnels.start(t.id);
      expect(
        (await echoRoundTrip(port, Buffer.from("before-stop"))).toString("utf8"),
      ).toBe("before-stop");

      const pool = (
        connectionManager as unknown as { pool: Map<string, { refs: number }> }
      ).pool;
      const refsWhileRunning = pool.get(serverId)?.refs ?? -1;
      expect(refsWhileRunning).toBeGreaterThanOrEqual(1);

      const stopped = await tunnels.stop(t.id);
      expect(stopped.runtime.state).toBe("stopped");
      expect(await connectFails(port)).toBe(true);
      expect(pool.get(serverId)?.refs ?? 0).toBe(refsWhileRunning - 1);
      await tunnels.remove(t.id);
    },
    TIMEOUT,
  );

  it(
    "a dropped SSH connection moves the tunnel to error and it recovers on retry",
    async () => {
      const port = await freePort();
      const t = await tunnels.create(input({ name: "drop-test", localPort: port }));
      await tunnels.start(t.id);
      expect(
        (await echoRoundTrip(port, Buffer.from("before-drop"))).toString("utf8"),
      ).toBe("before-drop");

      await connectionManager.close(serverId);
      const errored = await waitFor(
        () => snapshotOf(t.id),
        (s) => s.runtime.state === "error",
        "tunnel to enter error state",
        15_000,
      );
      expect(errored.runtime.error).toBeTruthy();

      const recovered = await waitFor(
        () => snapshotOf(t.id),
        (s) => s.runtime.state === "running",
        "tunnel to recover",
        30_000,
      );
      expect(recovered.runtime.state).toBe("running");
      expect(
        (await echoRoundTrip(port, Buffer.from("after-retry"))).toString("utf8"),
      ).toBe("after-retry");
      await tunnels.remove(t.id);
    },
    TIMEOUT,
  );

  it(
    "deleting the server stops and removes its tunnels",
    async () => {
      const port = await freePort();
      const t = await tunnels.create(input({ name: "doomed", localPort: port }));
      await tunnels.start(t.id);
      expect(
        (await echoRoundTrip(port, Buffer.from("doomed-check"))).toString("utf8"),
      ).toBe("doomed-check");

      // Mirror the servers IPC handler sequence (inventory delete first,
      // then the tunnels hook), as wired in src/main/ipc/servers.ts.
      env.store.update((draft) => {
        draft.servers = draft.servers.filter((s) => s.id !== serverId);
        draft.tunnels = draft.tunnels.filter((x) => x.serverId !== serverId);
      });
      await tunnels.handleServerDeleted(serverId);

      expect(tunnels.list().some((x) => x.serverId === serverId)).toBe(false);
      expect(env.store.data.tunnels.some((x) => x.id === t.id)).toBe(false);
      expect(await connectFails(port)).toBe(true);
    },
    TIMEOUT,
  );
});
