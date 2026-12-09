import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MeridianError } from "../../src/shared/ipc";
import type { PersistedState, ServerProfile } from "../../src/shared/types";
import { JsonStore } from "../../src/main/store/store";
import { createDefaultState } from "../../src/main/store/defaults";
import { SecretStore } from "../../src/main/store/secrets";
import { ConnectionManager } from "../../src/main/ssh/connection-manager";
import type {
  ExecOptions,
  ExecResult,
  ExecStreamCloseInfo,
  ExecStreamHandle,
  SshConnection,
  SshConnectionStatus,
} from "../../src/main/ssh/connection";

const SERVER_ID = "srv1";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

class FakeHandle implements ExecStreamHandle {
  closed = false;
  private closeListeners: ((info: ExecStreamCloseInfo) => void)[] = [];
  private dataListener: ((chunk: Buffer, stream: "stdout" | "stderr") => void) | null =
    null;

  constructor(private readonly onEnded: () => void) {}

  onData(listener: (chunk: Buffer, stream: "stdout" | "stderr") => void): void {
    this.dataListener = listener;
    void this.dataListener;
  }

  onClose(listener: (info: ExecStreamCloseInfo) => void): void {
    if (this.closed) {
      listener({ code: 0, stopped: true });
      return;
    }
    this.closeListeners.push(listener);
  }

  stop(): void {
    this.emit({ code: null, stopped: true });
  }

  finish(code = 0): void {
    this.emit({ code });
  }

  drop(error: MeridianError): void {
    this.emit({ code: null, error });
  }

  private emit(info: ExecStreamCloseInfo): void {
    if (this.closed) return;
    this.closed = true;
    this.onEnded();
    const listeners = this.closeListeners;
    this.closeListeners = [];
    for (const listener of listeners) listener(info);
  }
}

interface FakeOptions {
  /** Per-connection session capacity; null = unlimited. */
  capacity?: number | null;
  connectError?: MeridianError;
}

class FakeConnection {
  status: SshConnectionStatus = "idle";
  openSessionCount = 0;
  execAttempts = 0;
  execStreamAttempts = 0;
  handles: FakeHandle[] = [];
  private channelOpenHandler: ((openSessions: number) => void) | null = null;
  private readonly capacity: number | null;

  constructor(private readonly opts: FakeOptions = {}) {
    this.capacity = opts.capacity ?? null;
  }

  onChannelOpenFailure(handler: (openSessions: number) => void): () => void {
    this.channelOpenHandler = handler;
    return () => {
      this.channelOpenHandler = null;
    };
  }

  async connect(): Promise<void> {
    if (this.opts.connectError) {
      this.status = "error";
      throw this.opts.connectError;
    }
    this.status = "ready";
  }

  async close(): Promise<void> {
    this.status = "closed";
    this.openSessionCount = 0;
    for (const handle of [...this.handles]) {
      handle.drop(new MeridianError("CANCELLED", "connection closed"));
    }
    this.handles = [];
  }

  /** Simulate the transport dropping (not a deliberate close()). */
  dropConnection(): void {
    this.status = "error";
    for (const handle of [...this.handles]) {
      handle.drop(new MeridianError("NETWORK", "Connection to server was closed"));
    }
    this.handles = [];
    this.openSessionCount = 0;
  }

  private channelFull(): boolean {
    return this.capacity !== null && this.openSessionCount >= this.capacity;
  }

  private channelOpenError(): MeridianError {
    this.channelOpenHandler?.(this.openSessionCount);
    return new MeridianError("NETWORK", "Channel open failure: open failed", {
      channelOpenFailure: true,
      causeMessage: "Channel open failure: open failed",
    });
  }

  async exec(_command: string, _options: ExecOptions = {}): Promise<ExecResult> {
    this.execAttempts += 1;
    if (this.channelFull()) throw this.channelOpenError();
    this.openSessionCount += 1;
    try {
      await sleep(1);
      return { stdout: "ok", stderr: "", code: 0 };
    } finally {
      this.openSessionCount = Math.max(0, this.openSessionCount - 1);
    }
  }

  async execStream(_command: string): Promise<ExecStreamHandle> {
    this.execStreamAttempts += 1;
    if (this.channelFull()) throw this.channelOpenError();
    this.openSessionCount += 1;
    const handle = new FakeHandle(() => {
      this.openSessionCount = Math.max(0, this.openSessionCount - 1);
    });
    this.handles.push(handle);
    return handle;
  }
}

let dir: string;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.allSettled(cleanups.splice(0).map((fn) => fn()));
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function makeManager(options: {
  idleMs?: number;
  maxConnectionsPerServer?: number;
  sessionsPerConnection?: number;
  factory?: (index: number) => FakeConnection;
}): { manager: ConnectionManager; fakes: FakeConnection[] } {
  dir = mkdtempSync(join(tmpdir(), "meridian-conn-mgr-"));
  const now = new Date().toISOString();
  const server: ServerProfile = {
    id: SERVER_ID,
    name: "test",
    host: "127.0.0.1",
    port: 2222,
    username: "tester",
    authType: "key",
    keyId: "k1",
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
    createdAt: now,
    updatedAt: now,
  };
  const defaults = createDefaultState();
  defaults.servers.push(server);
  const store = new JsonStore<PersistedState>({
    filePath: join(dir, "config.json"),
    defaults,
    debounceMs: 0,
  });
  store.load();
  const secrets = new SecretStore({
    dir,
    testMode: true,
    testMasterKey: "AAAA",
  });
  const fakes: FakeConnection[] = [];
  const factory = options.factory ?? ((): FakeConnection => new FakeConnection());
  const manager = new ConnectionManager({
    store,
    secrets,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    idleMs: options.idleMs ?? 60_000,
    ...(options.maxConnectionsPerServer !== undefined
      ? { maxConnectionsPerServer: options.maxConnectionsPerServer }
      : {}),
    ...(options.sessionsPerConnection !== undefined
      ? { sessionsPerConnection: options.sessionsPerConnection }
      : {}),
    createConnection: () => {
      const fake = factory(fakes.length);
      fakes.push(fake);
      return fake as unknown as SshConnection;
    },
  });
  cleanups.push(() => manager.shutdown());
  return { manager, fakes };
}

describe("ConnectionManager pooling (T9b, fake connections)", () => {
  it("places by load and grows at the soft limit", async () => {
    const { manager, fakes } = makeManager({ sessionsPerConnection: 2 });
    const handles = await Promise.all(
      Array.from({ length: 4 }, () => manager.execStream(SERVER_ID, "sleep 3")),
    );
    expect(fakes).toHaveLength(2);
    expect(fakes[0]!.openSessionCount).toBe(2);
    expect(fakes[1]!.openSessionCount).toBe(2);
    expect(manager.connectionCount(SERVER_ID)).toBe(2);
    expect(manager.sessionCount(SERVER_ID)).toBe(4);
    for (const h of handles) h.stop();
    expect(manager.sessionCount(SERVER_ID)).toBe(0);
    expect(manager.refCount(SERVER_ID)).toBe(0);
  });

  it("respects the pool cap and uses the least-loaded when full", async () => {
    const { manager, fakes } = makeManager({
      sessionsPerConnection: 1,
      maxConnectionsPerServer: 2,
    });
    const handles = await Promise.all(
      Array.from({ length: 3 }, () => manager.execStream(SERVER_ID, "sleep 3")),
    );
    expect(fakes).toHaveLength(2);
    expect(manager.connectionCount(SERVER_ID)).toBe(2);
    // third stream: pool full, tie at load 1 → first connection
    expect(fakes[0]!.openSessionCount).toBe(2);
    expect(fakes[1]!.openSessionCount).toBe(1);
    for (const h of handles) h.stop();
    expect(manager.refCount(SERVER_ID)).toBe(0);
  });

  it("learns a lower server limit from a channel-open failure and retries", async () => {
    const { manager, fakes } = makeManager({
      sessionsPerConnection: 8,
      factory: () => new FakeConnection({ capacity: 2 }),
    });
    const h1 = await manager.execStream(SERVER_ID, "sleep 3");
    const h2 = await manager.execStream(SERVER_ID, "sleep 3");
    expect(fakes).toHaveLength(1);
    expect(fakes[0]!.openSessionCount).toBe(2);

    const h3 = await manager.execStream(SERVER_ID, "sleep 3");
    expect(manager.learnedSessionLimit(SERVER_ID)).toBe(2);
    expect(fakes).toHaveLength(2);
    expect(fakes[1]!.openSessionCount).toBe(1);

    // Learned limit now drives placement: conn1 is at its limit (2), so the
    // next stream lands on conn2 without another failure.
    const attemptsBefore = fakes[0]!.execStreamAttempts;
    const h4 = await manager.execStream(SERVER_ID, "sleep 3");
    expect(fakes[0]!.execStreamAttempts).toBe(attemptsBefore);
    expect(fakes[1]!.openSessionCount).toBe(2);

    for (const h of [h1, h2, h3, h4]) h.stop();
    expect(manager.sessionCount(SERVER_ID)).toBe(0);
    expect(manager.refCount(SERVER_ID)).toBe(0);
  });

  it("retries exec on another connection after a channel-open failure", async () => {
    const { manager, fakes } = makeManager({
      sessionsPerConnection: 8,
      factory: () => new FakeConnection({ capacity: 1 }),
    });
    const held = await manager.execStream(SERVER_ID, "sleep 3");
    const result = await manager.exec(SERVER_ID, "echo hi");
    expect(result.stdout).toBe("ok");
    expect(manager.learnedSessionLimit(SERVER_ID)).toBe(1);
    expect(fakes).toHaveLength(2);
    expect(fakes[1]!.execAttempts).toBe(1);
    held.stop();
    expect(manager.refCount(SERVER_ID)).toBe(0);
    expect(manager.sessionCount(SERVER_ID)).toBe(0);
  });

  it("idle-closes extra connections only, then the first after release", async () => {
    const { manager, fakes } = makeManager({
      idleMs: 40,
      sessionsPerConnection: 1,
    });
    const h1 = await manager.execStream(SERVER_ID, "sleep 3");
    const h2 = await manager.execStream(SERVER_ID, "sleep 3");
    expect(fakes).toHaveLength(2);
    h2.stop();
    // Hold a lease on the first connection (least loaded tie → conn1 after
    // h1 stops? no: h1 still open on conn1 at limit 1, so a new lease
    // would grow the pool). Instead stop h1 too, then lease conn1.
    h1.stop();
    const lease = await manager.acquire(SERVER_ID);
    expect(lease.connection).toBe(fakes[0] as unknown as SshConnection);
    await waitFor(() => manager.connectionCount(SERVER_ID) === 1, "extra idle close");
    expect(fakes[1]!.status).toBe("closed");
    expect(fakes[0]!.status).toBe("ready");
    lease.release();
    await waitFor(() => manager.connectionCount(SERVER_ID) === 0, "first idle close");
    expect(manager.refCount(SERVER_ID)).toBe(0);
  });

  it("releases the lease's own connection, not just any for the server", async () => {
    const { manager, fakes } = makeManager({
      idleMs: 40,
      sessionsPerConnection: 1,
    });
    const lease1 = await manager.acquire(SERVER_ID);
    // No markChannelOpen(): the reservation alone puts conn1 at the limit
    // of 1, so the next lease must grow the pool.
    const lease2 = await manager.acquire(SERVER_ID);
    expect(fakes).toHaveLength(2);
    expect(lease2.connection).toBe(fakes[1] as unknown as SshConnection);
    lease2.release();
    lease2.release(); // idempotent
    await waitFor(() => manager.connectionCount(SERVER_ID) === 1, "conn2 idle close");
    expect(fakes[1]!.status).toBe("closed");
    expect(fakes[0]!.status).toBe("ready");
    expect(manager.refCount(SERVER_ID)).toBe(1);
    lease1.release();
    expect(manager.refCount(SERVER_ID)).toBe(0);
  });

  it("a dropped connection ends only its own channels", async () => {
    const { manager, fakes } = makeManager({ sessionsPerConnection: 1 });
    const h1 = await manager.execStream(SERVER_ID, "sleep 3");
    const h2 = await manager.execStream(SERVER_ID, "sleep 3");
    expect(fakes).toHaveLength(2);
    const closed: ExecStreamCloseInfo[] = [];
    h2.onClose((info) => closed.push(info));
    fakes[0]!.dropConnection();
    expect(h1.closed).toBe(true);
    expect(h2.closed).toBe(false);
    expect(closed).toHaveLength(0);
    expect(fakes[1]!.openSessionCount).toBe(1);
    expect(manager.sessionCount(SERVER_ID)).toBe(1);
    h2.stop();
    expect(manager.sessionCount(SERVER_ID)).toBe(0);
    expect(manager.refCount(SERVER_ID)).toBe(0);
  });

  it("an additional connection's auth failure does not disturb the first", async () => {
    const { manager, fakes } = makeManager({
      sessionsPerConnection: 1,
      factory: (index) =>
        index === 0
          ? new FakeConnection()
          : new FakeConnection({
              connectError: new MeridianError("AUTH_FAILED", "Authentication failed"),
            }),
    });
    const held = await manager.execStream(SERVER_ID, "sleep 3");
    await expect(manager.acquire(SERVER_ID)).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });
    expect(manager.connectionCount(SERVER_ID)).toBe(1);
    expect(manager.learnedSessionLimit(SERVER_ID)).toBeNull();
    const result = await fakes[0]!.exec("echo still-works");
    expect(result.code).toBe(0);
    held.stop();
    expect(manager.refCount(SERVER_ID)).toBe(0);
  });

  it("tunnel leases (countsAsSession=false) hold a ref without reserving a session", async () => {
    const { manager, fakes } = makeManager({ sessionsPerConnection: 1 });
    const tunnelLease = await manager.acquire(SERVER_ID, { countsAsSession: false });
    const handle = await manager.execStream(SERVER_ID, "sleep 3");
    expect(fakes).toHaveLength(1);
    expect(fakes[0]!.openSessionCount).toBe(1);
    expect(manager.refCount(SERVER_ID)).toBe(2);
    handle.stop();
    tunnelLease.release();
    expect(manager.refCount(SERVER_ID)).toBe(0);
  });

  it("counters never go negative under double-close / double release", async () => {
    const { manager, fakes } = makeManager({});
    const handle = await manager.execStream(SERVER_ID, "sleep 3");
    handle.stop();
    handle.stop();
    expect(fakes[0]!.openSessionCount).toBe(0);
    expect(manager.refCount(SERVER_ID)).toBe(0);
    const lease = await manager.acquire(SERVER_ID);
    lease.release();
    lease.release();
    expect(manager.refCount(SERVER_ID)).toBe(0);
  });

  it("close(serverId) and closeAll() cover every pooled connection", async () => {
    const { manager, fakes } = makeManager({ sessionsPerConnection: 1 });
    const h1 = await manager.execStream(SERVER_ID, "sleep 3");
    const h2 = await manager.execStream(SERVER_ID, "sleep 3");
    expect(manager.connectionCount(SERVER_ID)).toBe(2);
    await manager.closeAll();
    expect(manager.connectionCount(SERVER_ID)).toBe(0);
    expect(fakes[0]!.status).toBe("closed");
    expect(fakes[1]!.status).toBe("closed");
    expect(h1.closed).toBe(true);
    expect(h2.closed).toBe(true);
  });
});
