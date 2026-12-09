import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MeridianEvent } from "../../src/shared/ipc";
import type { PersistedState, ServerProfile } from "../../src/shared/types";
import { MetricsService } from "../../src/main/metrics/service";
import {
  COLLECTOR_COMMAND,
  STEADY_STATE_COLLECTOR_COMMAND,
} from "../../src/main/metrics/collector";
import { JsonStore } from "../../src/main/store/store";
import { createDefaultState } from "../../src/main/store/defaults";
import type { ConnectionManager } from "../../src/main/ssh/connection-manager";
import type { ExecResult } from "../../src/main/ssh/connection";

const SERVER_ID = "srv1";

function validOutput(): string {
  return [
    "@@hostname",
    "test-host",
    "@@stat1",
    "cpu  100 0 100 800 0 0 0 0 0 0",
    "cpu0 100 0 100 800 0 0 0 0 0 0",
    "@@meminfo",
    "MemTotal:       16384000 kB",
    "MemFree:         4096000 kB",
    "MemAvailable:    8192000 kB",
    "@@end",
    "",
  ].join("\n");
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await sleep(2);
  }
  throw new Error("waitFor timed out");
}

class FakeConnection {
  constructor(private readonly manager: FakeConnectionManager) {}

  async exec(command: string): Promise<ExecResult> {
    this.manager.commands.push(command);
    this.manager.execStarted += 1;
    return this.manager.execImpl(command);
  }
}

class FakeConnectionManager {
  execImpl: (command: string) => Promise<ExecResult> = async () => ({
    stdout: validOutput(),
    stderr: "",
    code: 0,
  });
  acquireDelayMs = 0;
  commands: string[] = [];
  execStarted = 0;
  released = 0;

  async acquire(): Promise<{
    connection: FakeConnection;
    release(): void;
    markChannelOpen(): void;
  }> {
    if (this.acquireDelayMs > 0) await sleep(this.acquireDelayMs);
    return {
      connection: new FakeConnection(this),
      release: (): void => {
        this.released += 1;
      },
      markChannelOpen: (): void => {
        // no-op fake
      },
    };
  }

  release(): void {
    this.released += 1;
  }
}

const cleanups: Array<() => Promise<void>> = [];

function makeService(options: { intervalSeconds?: number } = {}): {
  service: MetricsService;
  fake: FakeConnectionManager;
  events: MeridianEvent[];
} {
  const dir = mkdtempSync(join(tmpdir(), "meridian-metrics-svc-"));
  const store = new JsonStore<PersistedState>({
    filePath: join(dir, "config.json"),
    defaults: createDefaultState(),
    debounceMs: 0,
  });
  store.load();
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
  store.update((draft) => {
    draft.servers.push(server);
    draft.settings.monitoring.intervalSeconds = options.intervalSeconds ?? 300;
  });

  const fake = new FakeConnectionManager();
  const events: MeridianEvent[] = [];
  const service = new MetricsService({
    store,
    connectionManager: fake as unknown as ConnectionManager,
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    emit: (event) => events.push(event),
  });
  cleanups.push(async () => {
    await service.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  return { service, fake, events };
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.allSettled(cleanups.splice(0).map((fn) => fn()));
});

describe("MetricsService review fixes", () => {
  it("invalid collector output fails as UNSUPPORTED with error status (fix 1)", async () => {
    const { service, fake, events } = makeService();
    fake.execImpl = async () => ({ stdout: "", stderr: "", code: 0 });

    await service.refresh(SERVER_ID);

    const snapshot = service.getSnapshots().find((s) => s.serverId === SERVER_ID);
    expect(snapshot?.status).toBe("error");
    expect(snapshot?.lastSample).toBeNull();
    expect(snapshot?.lastError?.code).toBe("UNSUPPORTED");
    expect(snapshot?.lastError?.message).toContain("not supported");
    const updates = events.filter((e) => e.type === "metrics:update");
    expect(updates.length).toBeGreaterThanOrEqual(1);
  });

  it("does not flicker to connecting after first sample; steady-state command used (fixes 2, 6)", async () => {
    const { service, fake, events } = makeService();

    // First collection blocks in exec: status should be connecting once.
    const firstExec = deferred<ExecResult>();
    fake.execImpl = () => firstExec.promise;
    const firstRefresh = service.refresh(SERVER_ID);
    await waitFor(() => fake.execStarted >= 1);
    const duringFirst = service.getSnapshots().find((s) => s.serverId === SERVER_ID);
    expect(duringFirst?.status).toBe("connecting");
    expect(duringFirst?.health.state).toBe("connecting");
    firstExec.resolve({ stdout: validOutput(), stderr: "", code: 0 });
    await firstRefresh;
    expect(service.getSnapshots().find((s) => s.serverId === SERVER_ID)?.status).toBe(
      "online",
    );
    expect(fake.commands[0]).toBe(COLLECTOR_COMMAND);

    // Second collection: status stays online the whole time.
    const eventsBefore = events.length;
    const secondExec = deferred<ExecResult>();
    fake.execImpl = () => secondExec.promise;
    const secondRefresh = service.refresh(SERVER_ID);
    await waitFor(() => fake.execStarted >= 2);
    const duringSecond = service.getSnapshots().find((s) => s.serverId === SERVER_ID);
    expect(duringSecond?.status).toBe("online");
    expect(duringSecond?.health.state).not.toBe("connecting");
    secondExec.resolve({ stdout: validOutput(), stderr: "", code: 0 });
    await secondRefresh;

    // No connecting update was emitted for the second collection.
    const secondUpdates = events
      .slice(eventsBefore)
      .filter((e) => e.type === "metrics:update");
    expect(
      secondUpdates.some(
        (e) => e.type === "metrics:update" && e.runtime.status === "connecting",
      ),
    ).toBe(false);
    expect(fake.commands[1]).toBe(STEADY_STATE_COLLECTOR_COMMAND);
  });

  it("latencyMs measures exec only, not acquire time (fix 7)", async () => {
    const { service, fake } = makeService();
    fake.acquireDelayMs = 400;
    fake.execImpl = async () => {
      await sleep(10);
      return { stdout: validOutput(), stderr: "", code: 0 };
    };

    await service.refresh(SERVER_ID);

    const snapshot = service.getSnapshots().find((s) => s.serverId === SERVER_ID);
    expect(snapshot?.status).toBe("online");
    expect(snapshot?.latencyMs).not.toBeNull();
    // Exec itself sleeps ~10 ms; the 400 ms acquire delay must be excluded.
    expect(snapshot?.latencyMs ?? Infinity).toBeLessThan(250);
  });

  it("shutdown is bounded at ~3s and late results are ignored (fix 4)", async () => {
    const { service, fake, events } = makeService();
    const hungExec = deferred<ExecResult>();
    fake.execImpl = () => hungExec.promise;

    const refreshPromise = service.refresh(SERVER_ID);
    await waitFor(() => fake.execStarted >= 1);

    const startedAt = Date.now();
    await service.shutdown();
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(2500);
    expect(elapsed).toBeLessThan(8000);

    const eventsAfterShutdown = events.length;
    // Late exec completion must not throw, emit, or record anything.
    hungExec.resolve({ stdout: validOutput(), stderr: "", code: 0 });
    await expect(refreshPromise).resolves.toBeUndefined();
    await sleep(20);
    expect(events.length).toBe(eventsAfterShutdown);
    expect(fake.released).toBeGreaterThanOrEqual(1);
    expect(service.getSnapshots()).toEqual([]);
  }, 15_000);

  it("paused servers do not go offline; resume grants a grace window (fix 3)", async () => {
    vi.useFakeTimers();
    const { service } = makeService({ intervalSeconds: 30 });

    await service.refresh(SERVER_ID);
    expect(service.getSnapshots().find((s) => s.serverId === SERVER_ID)?.status).toBe(
      "online",
    );

    service.pause();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(service.getSnapshots().find((s) => s.serverId === SERVER_ID)?.status).toBe(
      "online",
    );

    service.resume();
    await vi.advanceTimersByTimeAsync(5_000);
    // Before the post-resume collection completes, still online (the
    // 90 s staleness window restarts at resume time).
    expect(service.getSnapshots().find((s) => s.serverId === SERVER_ID)?.status).toBe(
      "online",
    );

    // The scheduled post-resume collection still happens.
    await vi.advanceTimersByTimeAsync(40_000);
    expect(service.getSnapshots().find((s) => s.serverId === SERVER_ID)?.status).toBe(
      "online",
    );
    expect(service.getHistory(SERVER_ID).length).toBeGreaterThanOrEqual(2);

    await service.shutdown();
  }, 15_000);
});
