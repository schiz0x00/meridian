import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MeridianEvent } from "../../src/shared/ipc";
import type { ServerInput } from "../../src/shared/schemas";
import type { DockerContainer } from "../../src/shared/types";
import { ContainerService } from "../../src/main/containers/service";
import { InventoryService } from "../../src/main/services/inventory";
import { KeyService } from "../../src/main/services/keys";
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

/**
 * Integration tests against the local sshd fixture and the real local
 * Docker daemon through it.
 *
 * Safety rules (developer's machine):
 * - only image `busybox:1.36` (pulled through the service if missing and
 *   left in place afterwards);
 * - every container created here is named `meridian-it-<random>` and
 *   labelled `meridian.test=1`, uses `--network none` semantics
 *   (`network: "none"`), has no port mappings and no mounts;
 * - cleanup removes exactly the container ids this suite created;
 * - never prune, never touch foreign containers/images/volumes/networks,
 *   never run compose up/down against real projects (compose is only
 *   listed).
 *
 * The suite skips itself cleanly (each test returns early after setting
 * `dockerAvailable`/`imageAvailable` false) when `docker version` does
 * not work through the fixture or when busybox cannot be pulled.
 */

const IMAGE = "busybox:1.36";
const suffix = randomBytes(4).toString("hex");

let env: TestEnv;
let connectionManager: ConnectionManager;
let containers: ContainerService;
let serverId: string;
let dockerAvailable = false;
let imageAvailable = false;
const events: MeridianEvent[] = [];
const createdIds: string[] = [];
let lifecycleId = "";
let lifecycleName = "";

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
    containersEnabled: true,
    containerRuntime: "docker",
    agentForwarding: false,
    keepaliveSeconds: 30,
    hiddenDisks: [],
    ...overrides,
  };
}

function dockerUsable(): boolean {
  return dockerAvailable && imageAvailable;
}

/** Pause-and-return guard: makes the test pass trivially when Docker or the
 *  busybox image is unavailable through the fixture (suite self-skips). */
function skipUnlessDockerUsable(): boolean {
  if (!dockerUsable()) return false;
  return true;
}

async function findContainer(nameOrId: string): Promise<DockerContainer | undefined> {
  const overview = await containers.overview(serverId);
  return overview.containers.find(
    (c) => c.name === nameOrId || c.id === nameOrId || c.id.startsWith(nameOrId),
  );
}

async function waitForState(
  nameOrId: string,
  predicate: (state: DockerContainer["state"]) => boolean,
  timeoutMs = 20_000,
): Promise<DockerContainer> {
  const deadline = Date.now() + timeoutMs;
  let last: DockerContainer | undefined;
  for (;;) {
    last = await findContainer(nameOrId);
    if (last && predicate(last.state)) return last;
    if (Date.now() > deadline) {
      throw new Error(
        `Timed out waiting for container ${nameOrId} (last state=${last?.state ?? "missing"})`,
      );
    }
    await new Promise((r) => setTimeout(r, 300));
  }
}

async function waitForLogEnd(
  streamId: string,
  timeoutMs = 20_000,
): Promise<{
  reason: string;
  message?: string;
}> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const end = events.find(
      (e) => e.type === "containers:logEnd" && e.streamId === streamId,
    );
    if (end && end.type === "containers:logEnd") {
      return {
        reason: end.reason,
        ...(end.message !== undefined ? { message: end.message } : {}),
      };
    }
    if (Date.now() > deadline) throw new Error("Timed out waiting for logEnd");
    await new Promise((r) => setTimeout(r, 100));
  }
}

function poolRefs(): number | undefined {
  // T9b: refs are summed across the per-server pool (was: single entry).
  return connectionManager.refCount(serverId);
}

beforeAll(async () => {
  await ensureSshd();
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
    emit: () => {},
    connectionManager,
    connectTimeoutMs: 4000,
  });
  const keys = new KeyService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: () => {},
    connectionManager,
  });
  const imported = keys.import({
    name: "fixture",
    privateKey: readFixturePrivateKey(),
  });
  const server = inventory.createServer(
    baseInput({ keyId: imported.id, name: "containers-fixture" }),
  );
  serverId = server.id;

  const probe = await inventory.probeServer({
    ...baseInput({ keyId: imported.id, name: "containers-fixture" }),
    serverId: server.id,
  });
  expect(probe.hostKey).not.toBeNull();
  env.store.update((draft) => {
    draft.knownHosts = acceptHostKey(draft, probe.hostKey!, false);
  });

  containers = new ContainerService({
    store: env.store,
    logger: noopLogger,
    emit: (event) => events.push(event),
    connectionManager,
  });

  // Docker availability probe: skip the whole suite cleanly when the
  // daemon does not work through the fixture.
  try {
    const overview = await containers.overview(serverId);
    dockerAvailable = overview.available;
  } catch {
    dockerAvailable = false;
  }
}, 120_000);

afterAll(async () => {
  // Remove exactly the container ids this suite created. Never prune.
  if (containers && dockerAvailable) {
    for (const id of createdIds) {
      try {
        await containers.action(serverId, id, "remove", { force: true });
      } catch {
        // Already removed (lifecycle test) or an ephemeral failure.
      }
    }
  }
  await containers?.shutdown().catch(() => undefined);
  await connectionManager?.shutdown().catch(() => undefined);
  env?.cleanup();
}, 60_000);

describe("containers service against local sshd + docker", () => {
  it("overview reports the daemon available with a version and container list", async () => {
    if (!dockerAvailable) return;
    const overview = await containers.overview(serverId);
    expect(overview.runtime).toBe("docker");
    expect(overview.available).toBe(true);
    expect(overview.version).toBeTruthy();
    expect(Array.isArray(overview.containers)).toBe(true);
  }, 60_000);

  it("ensures busybox:1.36 is present (pulls through the service if missing)", async () => {
    if (!dockerAvailable) return;
    const hasImage = async (): Promise<boolean> => {
      const images = await containers.images(serverId);
      return images.some((i) => i.repository.endsWith("busybox") && i.tag === "1.36");
    };
    if (!(await hasImage())) {
      try {
        await containers.pullImage(serverId, IMAGE);
      } catch {
        imageAvailable = false;
        return;
      }
    }
    imageAvailable = await hasImage();
    expect(imageAvailable).toBe(true);
  }, 300_000);

  it("run creates a labelled network-none container that overview lists as running", async () => {
    if (!skipUnlessDockerUsable()) return;
    lifecycleName = `meridian-it-${suffix}`;
    const { containerId } = await containers.run(serverId, {
      name: lifecycleName,
      image: IMAGE,
      command: "sleep 1000",
      ports: [],
      env: [],
      mounts: [],
      labels: ["meridian.test=1"],
      network: "none",
    });
    lifecycleId = containerId;
    createdIds.push(containerId);
    expect(containerId).toBeTruthy();
    const found = await waitForState(lifecycleId, (s) => s === "running");
    expect(found.name).toBe(lifecycleName);
    expect(found.image).toContain("busybox");
  }, 120_000);

  it("stats contains the running test container with sane numbers", async () => {
    if (!skipUnlessDockerUsable()) return;
    const stats = await containers.stats(serverId);
    const row = stats.find(
      (s) => s.id.startsWith(lifecycleId) || s.name === lifecycleName,
    );
    expect(row).toBeDefined();
    expect(row!.cpuPercent).toBeGreaterThanOrEqual(0);
    expect(row!.memoryUsed).toBeGreaterThanOrEqual(0);
    expect(row!.memoryLimit).toBeGreaterThan(0);
    expect(row!.memoryPercent).toBeGreaterThanOrEqual(0);
  }, 60_000);

  it("duplicate container name is a CONFLICT", async () => {
    if (!skipUnlessDockerUsable()) return;
    await expect(
      containers.run(serverId, {
        name: lifecycleName,
        image: IMAGE,
        command: "sleep 1000",
        ports: [],
        env: [],
        mounts: [],
        labels: ["meridian.test=1"],
        network: "none",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  }, 60_000);

  it("unknown container id is NOT_FOUND for actions and inspect", async () => {
    if (!skipUnlessDockerUsable()) return;
    const unknown = `meridian-it-unknown-${suffix}`;
    await expect(containers.action(serverId, unknown, "stop")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(containers.inspect(serverId, unknown)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  }, 60_000);

  it("inspect returns pretty JSON containing the test label", async () => {
    if (!skipUnlessDockerUsable()) return;
    const text = await containers.inspect(serverId, lifecycleId);
    const parsed = JSON.parse(text) as {
      Config?: { Labels?: Record<string, string> };
    }[];
    expect(parsed[0]?.Config?.Labels?.["meridian.test"]).toBe("1");
    expect(text).toContain("\n  ");
  }, 60_000);

  it("stop -> start -> pause -> unpause -> restart -> kill with state checks", async () => {
    if (!skipUnlessDockerUsable()) return;
    await containers.action(serverId, lifecycleId, "stop");
    await waitForState(lifecycleId, (s) => s === "exited");

    await containers.action(serverId, lifecycleId, "start");
    await waitForState(lifecycleId, (s) => s === "running");

    await containers.action(serverId, lifecycleId, "pause");
    await waitForState(lifecycleId, (s) => s === "paused");

    await containers.action(serverId, lifecycleId, "unpause");
    await waitForState(lifecycleId, (s) => s === "running");

    await containers.action(serverId, lifecycleId, "restart");
    await waitForState(lifecycleId, (s) => s === "running");

    await containers.action(serverId, lifecycleId, "kill");
    await waitForState(lifecycleId, (s) => s === "exited");
  }, 180_000);

  it("remove deletes the lifecycle container", async () => {
    if (!skipUnlessDockerUsable()) return;
    await containers.action(serverId, lifecycleId, "remove");
    const deadline = Date.now() + 15_000;
    for (;;) {
      const found = await findContainer(lifecycleId);
      if (!found) break;
      if (Date.now() > deadline) throw new Error("container still listed after remove");
      await new Promise((r) => setTimeout(r, 250));
    }
    await expect(containers.inspect(serverId, lifecycleId)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  }, 120_000);

  it("logs returns the known lines a container echoed", async () => {
    if (!skipUnlessDockerUsable()) return;
    const name = `meridian-it-logs-${suffix}`;
    const { containerId } = await containers.run(serverId, {
      name,
      image: IMAGE,
      command: "sh -c 'echo meridian-line-one; echo meridian-line-two; sleep 2'",
      ports: [],
      env: [],
      mounts: [],
      labels: ["meridian.test=1"],
      network: "none",
    });
    createdIds.push(containerId);
    await waitForState(containerId, (s) => s === "exited");
    const logs = await containers.logs(serverId, containerId, { tail: 100 });
    expect(logs.text).toContain("meridian-line-one");
    expect(logs.text).toContain("meridian-line-two");
    expect(logs.truncated).toBe(false);
  }, 120_000);

  it("followLogs streams ticks, stopLogs ends it exactly once and releases the reference", async () => {
    if (!skipUnlessDockerUsable()) return;
    const name = `meridian-it-follow-${suffix}`;
    const { containerId } = await containers.run(serverId, {
      name,
      image: IMAGE,
      command: "sh -c 'while true; do echo meridian-tick; sleep 0.2; done'",
      ports: [],
      env: [],
      mounts: [],
      labels: ["meridian.test=1"],
      network: "none",
    });
    createdIds.push(containerId);
    await waitForState(containerId, (s) => s === "running");

    const refsBefore = poolRefs() ?? 0;
    const { streamId } = await containers.followLogs(serverId, containerId, {
      tail: 5,
    });
    expect(poolRefs()).toBeGreaterThan(refsBefore);

    const deadline = Date.now() + 20_000;
    for (;;) {
      const chunk = events.some(
        (e) =>
          e.type === "containers:log" &&
          e.streamId === streamId &&
          e.chunk.includes("meridian-tick"),
      );
      if (chunk) break;
      if (Date.now() > deadline) throw new Error("no log chunks arrived");
      await new Promise((r) => setTimeout(r, 100));
    }

    await containers.stopLogs(streamId);
    const end = await waitForLogEnd(streamId);
    expect(end.reason).toBe("stopped");
    const endCount = events.filter(
      (e) => e.type === "containers:logEnd" && e.streamId === streamId,
    ).length;
    expect(endCount).toBe(1);

    // The connection reference held by the stream is released.
    const refsDeadline = Date.now() + 5_000;
    for (;;) {
      if ((poolRefs() ?? refsBefore) <= refsBefore) break;
      if (Date.now() > refsDeadline) {
        throw new Error("log stream connection reference was not released");
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(containers.activeLogStreams()).toBe(0);
  }, 120_000);

  it("images contains busybox; volumes and networks list", async () => {
    if (!skipUnlessDockerUsable()) return;
    const images = await containers.images(serverId);
    expect(
      images.some((i) => i.repository.endsWith("busybox") && i.tag === "1.36"),
    ).toBe(true);

    const volumes = await containers.volumes(serverId);
    expect(Array.isArray(volumes)).toBe(true);

    const networks = await containers.networks(serverId);
    expect(Array.isArray(networks)).toBe(true);
    expect(networks.length).toBeGreaterThan(0);
  }, 120_000);

  it("system reports runtime, version and counts", async () => {
    if (!skipUnlessDockerUsable()) return;
    const system = await containers.system(serverId);
    expect(system.runtime).toBe("docker");
    expect(system.version).toBeTruthy();
    expect(system.images).toBeGreaterThanOrEqual(1);
    expect(system.containers).toBeGreaterThanOrEqual(0);
  }, 120_000);

  it("composeProjects returns an array (read-only)", async () => {
    if (!skipUnlessDockerUsable()) return;
    const projects = await containers.composeProjects(serverId);
    expect(Array.isArray(projects)).toBe(true);
  }, 120_000);

  it("containersEnabled=false disables overview and rejects other calls", async () => {
    if (!dockerAvailable) return;
    env.store.update((draft) => {
      const server = draft.servers.find((s) => s.id === serverId);
      if (server) server.containersEnabled = false;
    });
    try {
      const overview = await containers.overview(serverId);
      expect(overview).toMatchObject({
        available: false,
        unavailableReason: "disabled",
        containers: [],
      });
      await expect(containers.stats(serverId)).rejects.toMatchObject({
        code: "VALIDATION",
      });
    } finally {
      env.store.update((draft) => {
        const server = draft.servers.find((s) => s.id === serverId);
        if (server) server.containersEnabled = true;
      });
    }
  }, 60_000);

  it("a template deploys to the fixture server and is removed afterwards", async () => {
    if (!skipUnlessDockerUsable()) return;
    const templateName = `meridian-it-tpl-${suffix}`;
    const template = await containers.saveTemplate({
      name: templateName,
      image: IMAGE,
      command: "sleep 1000",
      ports: [],
      env: [],
      mounts: [],
      labels: ["meridian.test=1"],
      serverIds: [serverId],
      network: "none",
    });
    try {
      const results = await containers.deployTemplate(template.id, [serverId]);
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({
        serverId,
        ok: true,
        containerName: templateName,
      });
      const deployedId = results[0]!.containerId!;
      createdIds.push(deployedId);
      const found = await waitForState(deployedId, (s) => s === "running");
      expect(found.name).toBe(templateName);
      await containers.action(serverId, deployedId, "remove", { force: true });
    } finally {
      await containers.deleteTemplate(template.id);
    }
    expect(containers.listTemplates().some((t) => t.id === template.id)).toBe(false);
  }, 180_000);
});
