import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MeridianEvent } from "../../src/shared/ipc";
import {
  ContainerService,
  LogChunkCoalescer,
  detectUnavailable,
  mapContainerCliError,
  truncateUtf8,
} from "../../src/main/containers/service";
import type { ExecResult, ExecStreamHandle } from "../../src/main/ssh/connection";
import { ConnectionManager } from "../../src/main/ssh/connection-manager";
import { SecretStore } from "../../src/main/store/secrets";
import { JsonStore } from "../../src/main/store/store";
import { createDefaultState } from "../../src/main/store/defaults";
import type { PersistedState } from "../../src/shared/types";
import { noopLogger } from "../integration/helpers/sshd";

interface FakeExec {
  (command: string): ExecResult;
}

function fakeManager(exec: FakeExec): ConnectionManager {
  const manager = new ConnectionManager({
    store: stubStore(),
    secrets: stubSecrets(),
    logger: noopLogger,
  });
  // Replace exec on the instance: the service only uses exec/execStream.
  (manager as unknown as { exec: unknown }).exec = async (
    _serverId: string,
    command: string,
  ): Promise<ExecResult> => exec(command);
  return manager;
}

let dir: string;
let store: JsonStore<PersistedState>;

function stubStore(): JsonStore<PersistedState> {
  return store;
}

function stubSecrets(): SecretStore {
  return new SecretStore({ dir, testMode: true, testMasterKey: "AAAA" });
}

function baseState(): PersistedState {
  const state = createDefaultState();
  state.servers.push({
    id: "server-1",
    name: "one",
    host: "127.0.0.1",
    port: 22,
    username: "u",
    authType: "password",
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
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  });
  return state;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "meridian-containers-unit-"));
  store = new JsonStore<PersistedState>({
    filePath: join(dir, "config.json"),
    defaults: baseState(),
    debounceMs: 0,
  });
  store.load();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("detectUnavailable", () => {
  it("maps exit 127 and command-not-found to not-installed", () => {
    expect(detectUnavailable(127, "", "sh: 1: docker: not found")?.reason).toBe(
      "not-installed",
    );
    expect(
      detectUnavailable(1, "", "bash: line 1: podman: command not found")?.reason,
    ).toBe("not-installed");
  });

  it("maps socket permission errors to permission-denied", () => {
    const err =
      "permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock";
    expect(detectUnavailable(1, "", err)?.reason).toBe("permission-denied");
  });

  it("maps daemon connection failures to daemon-unavailable", () => {
    for (const err of [
      "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
      "dial unix /var/run/docker.sock: connect: no such file or directory",
      "failed to connect to the docker API at unix:///var/run/docker.sock",
    ]) {
      expect(detectUnavailable(1, "", err)?.reason).toBe("daemon-unavailable");
    }
  });

  it("returns null for unrelated errors", () => {
    expect(detectUnavailable(1, "", "Error: something else broke")).toBeNull();
    expect(detectUnavailable(0, "", "")).toBeNull();
  });
});

describe("mapContainerCliError", () => {
  const result = (stderr: string, code = 1): ExecResult => ({
    stdout: "",
    stderr,
    code,
  });

  it("maps no-such-container to NOT_FOUND and conflicts to CONFLICT", () => {
    expect(
      mapContainerCliError(result("Error response from daemon: No such container: x"))
        .code,
    ).toBe("NOT_FOUND");
    expect(
      mapContainerCliError(result("Error response from daemon: No such image: x:y"))
        .code,
    ).toBe("NOT_FOUND");
    expect(
      mapContainerCliError(
        result('Conflict. The container name "/x" is already in use'),
      ).code,
    ).toBe("CONFLICT");
    expect(
      mapContainerCliError(
        result("Error response from daemon: container 123 is not running"),
      ).code,
    ).toBe("CONFLICT");
  });

  it("maps unavailable runtimes to normalized codes", () => {
    expect(mapContainerCliError(result("sh: docker: not found", 127)).code).toBe(
      "UNSUPPORTED",
    );
    expect(
      mapContainerCliError(
        result("permission denied while trying to connect to the Docker daemon socket"),
      ).code,
    ).toBe("PERMISSION_DENIED");
    expect(
      mapContainerCliError(
        result("Cannot connect to the Docker daemon at unix:///var/run/docker.sock"),
      ).code,
    ).toBe("DOCKER_UNAVAILABLE");
  });

  it("falls back to INTERNAL with the first lines of stderr (<=500 chars)", () => {
    const long = `line one\n${"x".repeat(2000)}\nthird`;
    const err = mapContainerCliError(result(long));
    expect(err.code).toBe("INTERNAL");
    expect(err.message.length).toBeLessThanOrEqual(600);
    expect(err.message).toContain("line one");
  });
});

describe("truncateUtf8", () => {
  it("truncates by bytes without splitting code points", () => {
    const text = "é".repeat(10); // 2 bytes each
    expect(truncateUtf8(text, 7)).toBe("é".repeat(3));
    expect(truncateUtf8(text, 100)).toBe(text);
  });
});

describe("LogChunkCoalescer", () => {
  it("coalesces bursts into one flush and respects the interval timer", async () => {
    const chunks: string[] = [];
    const c = new LogChunkCoalescer((chunk) => chunks.push(chunk), {
      flushMs: 20,
    });
    c.push(Buffer.from("hel"));
    c.push(Buffer.from("lo "));
    c.push(Buffer.from("world"));
    expect(chunks).toEqual([]);
    await new Promise((r) => setTimeout(r, 40));
    expect(chunks).toEqual(["hello world"]);
    c.dispose();
  });

  it("is UTF-8 safe across chunk boundaries", () => {
    const chunks: string[] = [];
    const c = new LogChunkCoalescer((chunk) => chunks.push(chunk), { flushMs: 1000 });
    const bytes = Buffer.from("héllo→world", "utf8");
    // Split inside the multi-byte characters.
    c.push(bytes.subarray(0, 2));
    c.push(bytes.subarray(2, 8));
    c.push(bytes.subarray(8));
    c.flush();
    expect(chunks.join("")).toBe("héllo→world");
    c.dispose();
  });

  it("caps chunks at 64 KiB by bytes", () => {
    const chunks: string[] = [];
    const c = new LogChunkCoalescer((chunk) => chunks.push(chunk), {
      flushMs: 1000,
      maxChunkBytes: 1024,
    });
    c.push(Buffer.from("x".repeat(5000)));
    c.flush();
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, "utf8")).toBeLessThanOrEqual(1024);
    }
    expect(chunks.join("")).toBe("x".repeat(5000));
    c.dispose();
  });

  it("flushes the decoder remainder on dispose and ignores later pushes", () => {
    const chunks: string[] = [];
    const c = new LogChunkCoalescer((chunk) => chunks.push(chunk), { flushMs: 1000 });
    const bytes = Buffer.from("tail→", "utf8");
    c.push(bytes.subarray(0, bytes.length - 1));
    c.dispose();
    c.push(Buffer.from("late"));
    c.dispose();
    expect(chunks.join("")).toContain("tail");
  });
});

describe("ContainerService with a stub connection manager", () => {
  function makeService(exec: FakeExec): {
    service: ContainerService;
    events: MeridianEvent[];
    commands: string[];
  } {
    const events: MeridianEvent[] = [];
    const commands: string[] = [];
    const wrapped: FakeExec = (command) => {
      commands.push(command);
      return exec(command);
    };
    const service = new ContainerService({
      store,
      logger: noopLogger,
      emit: (event) => events.push(event),
      connectionManager: fakeManager(wrapped),
    });
    return { service, events, commands };
  }

  it("overview returns available with version and sorted containers", async () => {
    const { service } = makeService((command) => {
      if (command.includes("version")) {
        return { stdout: JSON.stringify({ Version: "24.0.7" }), stderr: "", code: 0 };
      }
      return {
        stdout: [
          JSON.stringify({
            ID: "a1",
            Image: "busybox",
            Names: "/exited-one",
            State: "exited",
            Status: "Exited (0) 1h ago",
            Ports: "",
            CreatedAt: "2024-01-02 15:04:05 +0000 UTC",
          }),
          JSON.stringify({
            ID: "b2",
            Image: "busybox",
            Names: "/running-one",
            State: "running",
            Status: "Up 2m",
            Ports: "80/tcp",
            CreatedAt: "2024-01-02 15:04:05 +0000 UTC",
          }),
        ].join("\n"),
        stderr: "",
        code: 0,
      };
    });
    const overview = await service.overview("server-1");
    expect(overview.available).toBe(true);
    expect(overview.version).toBe("24.0.7");
    expect(overview.runtime).toBe("docker");
    expect(overview.containers.map((c) => c.name)).toEqual([
      "running-one",
      "exited-one",
    ]);
  });

  it("overview reports disabled without probing the runtime", async () => {
    store.update((draft) => {
      draft.servers[0]!.containersEnabled = false;
    });
    const { service, commands } = makeService(() => {
      throw new Error("must not be called");
    });
    const overview = await service.overview("server-1");
    expect(overview).toMatchObject({
      available: false,
      unavailableReason: "disabled",
      containers: [],
    });
    expect(commands).toEqual([]);
    await expect(service.stats("server-1")).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(service.overview("nope")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("overview maps not-installed / permission-denied / daemon-unavailable", async () => {
    const cases: [ExecResult, string][] = [
      [{ stdout: "", stderr: "sh: 1: docker: not found", code: 127 }, "not-installed"],
      [
        {
          stdout: "",
          stderr:
            "permission denied while trying to connect to the Docker daemon socket",
          code: 1,
        },
        "permission-denied",
      ],
      [
        {
          stdout: "",
          stderr:
            "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?",
          code: 1,
        },
        "daemon-unavailable",
      ],
    ];
    for (const [result, reason] of cases) {
      const { service } = makeService(() => result);
      const overview = await service.overview("server-1");
      expect(overview.available).toBe(false);
      expect(overview.unavailableReason).toBe(reason);
      expect(overview.message).toBeTruthy();
      // Non-overview calls reject with the normalized code.
      await expect(service.images("server-1")).rejects.toMatchObject({
        code:
          reason === "not-installed"
            ? "UNSUPPORTED"
            : reason === "permission-denied"
              ? "PERMISSION_DENIED"
              : "DOCKER_UNAVAILABLE",
      });
    }
  });

  it("actions map CLI failures and quote the container id", async () => {
    const { service, commands } = makeService(() => ({
      stdout: "",
      stderr: "Error response from daemon: No such container: missing1",
      code: 1,
    }));
    await expect(service.action("server-1", "missing1", "stop")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(commands[0]).toBe("docker stop -- 'missing1'");
    await expect(
      service.action("server-1", "; rm -rf /", "stop"),
    ).rejects.toMatchObject({ code: "VALIDATION" });
  });

  it("inspect pretty-prints JSON", async () => {
    const { service } = makeService(() => ({
      stdout: JSON.stringify([
        { Id: "abc", Config: { Labels: { "meridian.test": "1" } } },
      ]),
      stderr: "",
      code: 0,
    }));
    const text = await service.inspect("server-1", "abc");
    const parsed = JSON.parse(text) as { Config: { Labels: Record<string, string> } }[];
    expect(parsed[0]!.Config.Labels["meridian.test"]).toBe("1");
    expect(text).toContain("\n  ");
  });

  const composeLs = "docker compose ls --all --format 'json'";

  function ok(stdout = ""): ExecResult {
    return { stdout, stderr: "", code: 0 };
  }

  function listing(configFiles: string): ExecResult {
    return ok(
      JSON.stringify([{ Name: "shop", Status: "exited(2)", ConfigFiles: configFiles }]),
    );
  }

  function check(path: string): string {
    return `test -f '${path}' && test -r '${path}'`;
  }

  it("compose up checks the listed config files and passes them on", async () => {
    const { service, commands } = makeService((command) =>
      command === composeLs ? listing("/srv/my shop/a.yml,/srv/b.yml") : ok("done\n"),
    );
    await expect(service.composeAction("server-1", "shop", "up")).resolves.toEqual({
      output: "done\n",
    });
    expect(commands).toEqual([
      composeLs,
      check("/srv/my shop/a.yml"),
      check("/srv/b.yml"),
      "docker compose -p 'shop' -f '/srv/my shop/a.yml' -f '/srv/b.yml' up -d",
    ]);
  });

  it("compose up refuses a project that is no longer listed", async () => {
    const { service, commands } = makeService(() => listing("/srv/a.yml"));
    await expect(service.composeAction("server-1", "sho", "up")).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Compose project 'sho' was not found: Compose no longer lists it",
    });
    expect(commands).toEqual([composeLs]);
  });

  it("compose up refuses a project without a usable config file", async () => {
    const cases: [string, string][] = [
      ["N/A", "Compose reports no config file for project 'shop'"],
      [
        "/srv/a.yml,b.yml",
        "Compose reports no config file for project 'shop' that can be used: " +
          "'b.yml' is not an absolute path",
      ],
      [
        "-",
        "Compose reports no config file for project 'shop' that can be used: " +
          "'-' is not an absolute path",
      ],
    ];
    for (const [configFiles, message] of cases) {
      const { service, commands } = makeService(() => listing(configFiles));
      await expect(
        service.composeAction("server-1", "shop", "up"),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message });
      expect(commands).toEqual([composeLs]);
    }
  });

  it("compose up names a missing config file and starts nothing", async () => {
    const { service, commands } = makeService((command) => {
      if (command === composeLs) return listing("/srv/a.yml,/srv/gone.yml");
      return command.includes("gone") ? { stdout: "", stderr: "", code: 1 } : ok();
    });
    await expect(service.composeAction("server-1", "shop", "up")).rejects.toMatchObject(
      {
        code: "NOT_FOUND",
        message:
          "Config file '/srv/gone.yml' of compose project 'shop' was not found " +
          "on the server or can't be read by the login user",
      },
    );
    expect(commands).toEqual([composeLs, check("/srv/a.yml"), check("/srv/gone.yml")]);
  });

  it("compose up reports a file check that fails for another reason", async () => {
    const { service, commands } = makeService((command) =>
      command === composeLs
        ? listing("/srv/a.yml")
        : { stdout: "", stderr: "sh: fork: retry", code: 2 },
    );
    await expect(service.composeAction("server-1", "shop", "up")).rejects.toMatchObject(
      {
        code: "INTERNAL",
        message: "Container command failed (compose up shop): sh: fork: retry",
      },
    );
    expect(commands).toEqual([composeLs, check("/srv/a.yml")]);
  });

  it("compose up stops when the listing fails", async () => {
    const { service, commands } = makeService(() => ({
      stdout: "",
      stderr: "Cannot connect to the Docker daemon at unix:///var/run/docker.sock",
      code: 1,
    }));
    await expect(service.composeAction("server-1", "shop", "up")).rejects.toMatchObject(
      {
        code: "DOCKER_UNAVAILABLE",
      },
    );
    expect(commands).toEqual([composeLs]);
  });

  it("compose up passes on Compose's error for a malformed file", async () => {
    const { service, commands } = makeService((command) => {
      if (command === composeLs) return listing("/srv/a.yml");
      if (command.startsWith("test ")) return ok();
      return { stdout: "", stderr: "yaml: line 3: mapping values", code: 15 };
    });
    await expect(service.composeAction("server-1", "shop", "up")).rejects.toMatchObject(
      {
        message:
          "Container command failed (compose up shop): yaml: line 3: mapping values",
      },
    );
    expect(commands).toHaveLength(3);
  });

  it("compose down, stop and restart run one command each", async () => {
    for (const action of ["down", "stop", "restart"] as const) {
      const { service, commands } = makeService(() => ok());
      await service.composeAction("server-1", "shop", action);
      expect(commands).toEqual([`docker compose -p 'shop' ${action}`]);
    }
  });

  it("returns the new container id from run", async () => {
    const { service } = makeService(() => ({
      stdout: "abc123def\n",
      stderr: "",
      code: 0,
    }));
    const { containerId } = await service.run("server-1", {
      image: "busybox:1.36",
      ports: [],
      env: [],
      mounts: [],
      labels: ["meridian.test=1"],
      network: "none",
      command: "sleep 60",
    });
    expect(containerId).toBe("abc123def");
  });

  it("rejects the ninth concurrent log stream with QUOTA and ends streams once", async () => {
    const events: MeridianEvent[] = [];
    const handles: FakeStreamHandle[] = [];
    const manager = fakeManager(() => ({ stdout: "", stderr: "", code: 0 }));
    (manager as unknown as { execStream: unknown }).execStream = async (
      _serverId: string,
      _command: string,
    ): Promise<ExecStreamHandle> => {
      const handle = new FakeStreamHandle();
      handles.push(handle);
      return handle;
    };
    const service = new ContainerService({
      store,
      logger: noopLogger,
      emit: (event) => events.push(event),
      connectionManager: manager,
    });
    const streamIds: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      const { streamId } = await service.followLogs("server-1", "abc123", {});
      streamIds.push(streamId);
    }
    expect(service.activeLogStreams()).toBe(8);
    await expect(service.followLogs("server-1", "abc123", {})).rejects.toMatchObject({
      code: "QUOTA",
    });

    // stopLogs ends the remote process and emits logEnd exactly once.
    await service.stopLogs(streamIds[0]!);
    const ends = events.filter(
      (e) => e.type === "containers:logEnd" && e.streamId === streamIds[0],
    );
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ reason: "stopped" });
    await service.stopLogs(streamIds[0]!);
    expect(
      events.filter(
        (e) => e.type === "containers:logEnd" && e.streamId === streamIds[0],
      ),
    ).toHaveLength(1);

    // A dropped connection ends the stream with reason "error".
    handles[1]!.drop();
    const dropEnds = events.filter(
      (e) => e.type === "containers:logEnd" && e.streamId === streamIds[1],
    );
    expect(dropEnds).toHaveLength(1);
    expect(dropEnds[0]).toMatchObject({ reason: "error" });

    // Natural completion ends with "exited".
    handles[2]!.finish(0);
    expect(
      events.filter(
        (e) => e.type === "containers:logEnd" && e.streamId === streamIds[2],
      ),
    ).toHaveLength(1);

    await service.shutdown();
    expect(service.activeLogStreams()).toBe(0);
    await expect(service.stats("server-1")).rejects.toMatchObject({
      code: "CANCELLED",
    });
  });

  it("CRUDs templates, validates serverIds and emits template events", async () => {
    const { service, events } = makeService(() => ({
      stdout: "",
      stderr: "",
      code: 0,
    }));
    const created = await service.saveTemplate({
      name: "web",
      image: "busybox:1.36",
      command: "sleep 60",
      ports: [],
      env: [],
      mounts: [],
      labels: ["meridian.test=1"],
      serverIds: ["server-1"],
      network: "none",
    });
    expect(created.id).toBeTruthy();
    expect(service.listTemplates()).toHaveLength(1);
    expect(events.some((e) => e.type === "containers:templates")).toBe(true);

    const updated = await service.saveTemplate(
      {
        name: "web2",
        image: "busybox:1.36",
        ports: [],
        env: [],
        mounts: [],
        labels: [],
        serverIds: ["server-1"],
      },
      created.id,
    );
    expect(updated.name).toBe("web2");
    expect(updated.createdAt).toBe(created.createdAt);

    await expect(
      service.saveTemplate(
        {
          name: "x",
          image: "busybox:1.36",
          ports: [],
          env: [],
          mounts: [],
          labels: [],
          serverIds: ["missing-server"],
        },
        created.id,
      ),
    ).rejects.toMatchObject({ code: "VALIDATION" });

    await expect(
      service.saveTemplate(
        {
          name: "x",
          image: "; rm -rf /",
          ports: [],
          env: [],
          mounts: [],
          labels: [],
          serverIds: ["server-1"],
        },
        created.id,
      ),
    ).rejects.toMatchObject({ code: "VALIDATION" });

    await service.deleteTemplate(created.id);
    expect(service.listTemplates()).toHaveLength(0);
    await expect(service.deleteTemplate(created.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("system reports diskTotalKnown=false when the runtime gives no total", async () => {
    const { service } = makeService((command) => {
      if (command.includes("version")) {
        return { stdout: JSON.stringify({ Version: "24.0.7" }), stderr: "", code: 0 };
      }
      if (command.includes("info")) {
        return {
          stdout: JSON.stringify({ Containers: 3, ContainersRunning: 1, Images: 4 }),
          stderr: "",
          code: 0,
        };
      }
      if (command.includes("system df")) {
        return {
          stdout: [
            JSON.stringify({ Type: "Images", Total: 4, Size: "100MB" }),
            JSON.stringify({ Type: "Containers", Total: 3, Size: "2MB" }),
          ].join("\n"),
          stderr: "",
          code: 0,
        };
      }
      if (command.includes("network")) {
        return {
          stdout: JSON.stringify({ ID: "n1", Name: "bridge" }),
          stderr: "",
          code: 0,
        };
      }
      return { stdout: "", stderr: "", code: 0 };
    });
    const info = await service.system("server-1");
    expect(info.diskUsed).toBe(102_000_000);
    expect(info.diskTotal).toBe(102_000_000);
    expect(info.diskTotalKnown).toBe(false);
  });

  it("deployTemplate reads back the generated container name when none was given", async () => {
    const { service } = makeService((command) => {
      if (command.startsWith("docker run")) {
        return { stdout: "generatedid42\n", stderr: "", code: 0 };
      }
      if (command.startsWith("docker inspect")) {
        return {
          stdout: JSON.stringify([{ Id: "generatedid42", Name: "/generated42" }]),
          stderr: "",
          code: 0,
        };
      }
      return { stdout: "", stderr: "", code: 0 };
    });
    // A template name that is not a valid container name → no --name given.
    const template = await service.saveTemplate({
      name: "Deploy Me!",
      image: "busybox:1.36",
      command: "sleep 60",
      ports: [],
      env: [],
      mounts: [],
      labels: [],
      serverIds: ["server-1"],
    });
    const results = await service.deployTemplate(template.id, ["server-1"]);
    expect(results).toEqual([
      {
        serverId: "server-1",
        ok: true,
        containerId: "generatedid42",
        containerName: "generated42",
      },
    ]);
  });

  it("deployTemplate returns one result per server and never rejects wholesale", async () => {
    const { service } = makeService((command) => {
      if (command.startsWith("docker run")) {
        return { stdout: "newcontainerid42\n", stderr: "", code: 0 };
      }
      return { stdout: "", stderr: "", code: 0 };
    });
    const template = await service.saveTemplate({
      name: "deployme",
      image: "busybox:1.36",
      command: "sleep 60",
      ports: [],
      env: [],
      mounts: [],
      labels: [],
      serverIds: ["server-1"],
    });
    const results = await service.deployTemplate(template.id, [
      "server-1",
      "missing-server",
    ]);
    expect(results).toEqual([
      {
        serverId: "server-1",
        ok: true,
        containerId: "newcontainerid42",
        containerName: "deployme",
      },
      {
        serverId: "missing-server",
        ok: false,
        error: expect.objectContaining({ code: "NOT_FOUND" }),
      },
    ]);
    await expect(
      service.deployTemplate("missing-template", ["server-1"]),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

class FakeStreamHandle implements ExecStreamHandle {
  closed = false;
  private dataListener: ((chunk: Buffer, stream: "stdout" | "stderr") => void) | null =
    null;
  private closeListeners: ((info: { code: number | null }) => void)[] = [];

  onData(listener: (chunk: Buffer, stream: "stdout" | "stderr") => void): void {
    this.dataListener = listener;
  }

  onClose(listener: (info: { code: number | null }) => void): void {
    this.closeListeners.push(listener);
  }

  stop(): void {
    this.emitClose({ code: null });
  }

  drop(): void {
    // Emulate the connection-drop path of the real handle.
    const listeners = this.closeListeners;
    this.closeListeners = [];
    this.closed = true;
    for (const listener of listeners) {
      (listener as (info: { code: number | null; error?: Error }) => void)({
        code: null,
        error: new Error("Connection to one was closed"),
      });
    }
  }

  finish(code: number): void {
    this.emitClose({ code });
  }

  private emitClose(info: { code: number | null }): void {
    if (this.closed) return;
    this.closed = true;
    const listeners = this.closeListeners;
    this.closeListeners = [];
    for (const listener of listeners) listener(info);
  }
}
