import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MeridianError } from "../../src/shared/ipc";
import type { MeridianEvent } from "../../src/shared/ipc";
import {
  CappedOutputBuffer,
  ScriptsService,
  buildHeredocWrapperCommand,
  buildKillCommand,
  buildStdinWrapperCommand,
  canTransitionRun,
  normalizeConcurrency,
  normalizeScriptLineEndings,
  normalizeTimeoutSeconds,
  parseShebang,
  pruneBatchHistory,
  resolveScriptInterpreter,
  resolveTargetServerIds,
  shellQuote,
  sliceBytesEnd,
  sliceBytesStart,
  validateScriptCommand,
} from "../../src/main/scripts/service";
import type { ExecResult, ExecStreamHandle } from "../../src/main/ssh/connection";
import { ConnectionManager } from "../../src/main/ssh/connection-manager";
import { SecretStore } from "../../src/main/store/secrets";
import { JsonStore } from "../../src/main/store/store";
import { createDefaultState } from "../../src/main/store/defaults";
import type {
  Group,
  PersistedState,
  ScriptBatch,
  ScriptRun,
  ServerProfile,
} from "../../src/shared/types";
import { noopLogger } from "../integration/helpers/sshd";

function makeServer(id: string, groupIds: string[] = []): ServerProfile {
  return {
    id,
    name: id,
    host: "127.0.0.1",
    port: 22,
    username: "u",
    authType: "password",
    groupIds,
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
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };
}

function makeGroup(id: string): Group {
  return {
    id,
    name: id,
    color: "#112233",
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
  };
}

function makeBatch(id: string, startedAt: string): ScriptBatch {
  return {
    id,
    name: "Ad-hoc command",
    command: "echo hi",
    serverIds: ["s1"],
    status: "completed",
    startedAt,
    runs: [
      {
        id: `${id}-run`,
        batchId: id,
        serverId: "s1",
        command: "echo hi",
        status: "succeeded",
        exitCode: 0,
        startedAt,
        outputBytes: 3,
        truncated: false,
      },
    ],
  };
}

function makeStoredRun(id: string, batchId: string): ScriptRun {
  return {
    id,
    batchId,
    serverId: "s1",
    command: "echo hi",
    status: "succeeded",
    exitCode: 0,
    startedAt: "2024-01-01T00:00:00.000Z",
    output: "hi\n",
  };
}

describe("target resolution and validation", () => {
  const servers = [
    makeServer("s1", ["g1"]),
    makeServer("s2", ["g1", "g2"]),
    makeServer("s3", ["g2"]),
  ];
  const groups = [makeGroup("g1"), makeGroup("g2")];

  it("unions servers and group members, de-duplicated in order", () => {
    expect(resolveTargetServerIds(servers, groups, ["s2"], ["g1"])).toEqual([
      "s2",
      "s1",
    ]);
    expect(resolveTargetServerIds(servers, groups, [], ["g2", "g1"])).toEqual([
      "s2",
      "s3",
      "s1",
    ]);
    expect(resolveTargetServerIds(servers, groups, ["s1", "s1"], undefined)).toEqual([
      "s1",
    ]);
  });

  it("rejects unknown servers/groups and out-of-range counts", () => {
    expect(() =>
      resolveTargetServerIds(servers, groups, ["nope"], undefined),
    ).toThrowError(expect.objectContaining({ code: "NOT_FOUND" }));
    expect(() => resolveTargetServerIds(servers, groups, [], ["nope"])).toThrowError(
      expect.objectContaining({ code: "NOT_FOUND" }),
    );
    expect(() => resolveTargetServerIds(servers, groups, [], undefined)).toThrowError(
      expect.objectContaining({ code: "VALIDATION" }),
    );
    const many = Array.from({ length: 201 }, (_, i) => makeServer(`s${i}`));
    expect(() =>
      resolveTargetServerIds(
        many,
        [],
        many.map((s) => s.id),
        undefined,
      ),
    ).toThrowError(expect.objectContaining({ code: "VALIDATION" }));
  });

  it("normalizes concurrency and timeout with defaults and ranges", () => {
    expect(normalizeConcurrency(undefined)).toBe(4);
    expect(normalizeConcurrency(1)).toBe(1);
    expect(normalizeConcurrency(16)).toBe(16);
    for (const bad of [0, 17, 1.5, Number.NaN]) {
      expect(() => normalizeConcurrency(bad)).toThrowError(
        expect.objectContaining({ code: "VALIDATION" }),
      );
    }
    expect(normalizeTimeoutSeconds(undefined)).toBe(300);
    expect(normalizeTimeoutSeconds(86_400)).toBe(86_400);
    for (const bad of [0, 86_401, 2.5]) {
      expect(() => normalizeTimeoutSeconds(bad)).toThrowError(
        expect.objectContaining({ code: "VALIDATION" }),
      );
    }
  });

  it("validates command text (non-empty, length, NUL)", () => {
    expect(validateScriptCommand("echo hi\n")).toBe("echo hi\n");
    expect(() => validateScriptCommand("")).toThrowError(
      expect.objectContaining({ code: "VALIDATION" }),
    );
    expect(() => validateScriptCommand("a\0b")).toThrowError(
      expect.objectContaining({ code: "VALIDATION" }),
    );
    expect(() => validateScriptCommand("x".repeat(100_001))).toThrowError(
      expect.objectContaining({ code: "VALIDATION" }),
    );
    expect(() => validateScriptCommand(42)).toThrowError(
      expect.objectContaining({ code: "VALIDATION" }),
    );
  });
});

describe("output capping", () => {
  it("keeps small output verbatim", () => {
    const buffer = new CappedOutputBuffer(1024);
    buffer.append("hello ");
    buffer.append("world");
    expect(buffer.text).toBe("hello world");
    expect(buffer.truncated).toBe(false);
    expect(buffer.totalBytes).toBe(11);
  });

  it("caps at the limit keeping head and tail with an omitted-bytes marker", () => {
    const buffer = new CappedOutputBuffer(1024);
    const chunk = `${"A".repeat(100)}\n`;
    for (let i = 0; i < 30; i += 1) buffer.append(chunk); // 3030 bytes
    expect(buffer.totalBytes).toBe(3030);
    expect(buffer.truncated).toBe(true);
    const text = buffer.text;
    expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(1024);
    expect(text.startsWith("A".repeat(100))).toBe(true);
    expect(text.trimEnd().endsWith("A".repeat(100))).toBe(true);
    const marker = /\[\.\.\. (\d+) bytes omitted \.\.\.\]/.exec(text);
    expect(marker).not.toBeNull();
    const omitted = Number(marker![1]);
    expect(omitted).toBeGreaterThan(0);
    const retained =
      Buffer.byteLength(text, "utf8") - Buffer.byteLength(marker![0], "utf8") - 2;
    expect(omitted + retained).toBe(buffer.totalBytes);
  });

  it("derives a 64 KiB-style snapshot from the retained head/tail", () => {
    const buffer = new CappedOutputBuffer(1024 * 1024);
    buffer.append(`${"head-marker\n"}${"x".repeat(200_000)}tail-marker`);
    const snapshot = buffer.snapshotForCap(1024);
    expect(Buffer.byteLength(snapshot, "utf8")).toBeLessThanOrEqual(1024);
    expect(snapshot.startsWith("head-marker")).toBe(true);
    expect(snapshot.endsWith("tail-marker")).toBe(true);
    expect(snapshot).toMatch(/\[\.\.\. \d+ bytes omitted \.\.\.\]/);
  });

  it("never splits multi-byte code points at cap boundaries", () => {
    expect(sliceBytesStart("éééé", 3)).toBe("é");
    expect(sliceBytesEnd("éééé", 3)).toBe("é");
    const buffer = new CappedOutputBuffer(64);
    buffer.append("→".repeat(100));
    expect(buffer.text).not.toContain("�");
    expect(Buffer.byteLength(buffer.text, "utf8")).toBeLessThanOrEqual(64);
  });
});

describe("state machine and history pruning", () => {
  it("allows queued→running/cancelled and running→terminal only", () => {
    expect(canTransitionRun("queued", "running")).toBe(true);
    expect(canTransitionRun("queued", "cancelled")).toBe(true);
    expect(canTransitionRun("queued", "succeeded")).toBe(false);
    expect(canTransitionRun("running", "succeeded")).toBe(true);
    expect(canTransitionRun("running", "queued")).toBe(false);
    expect(canTransitionRun("succeeded", "running")).toBe(false);
    expect(canTransitionRun("cancelled", "failed")).toBe(false);
  });

  it("prunes to the newest 200 batches and drops their runs", () => {
    const batches: ScriptBatch[] = [];
    const runs: ScriptRun[] = [];
    for (let i = 0; i < 205; i += 1) {
      const startedAt = new Date(Date.UTC(2024, 0, 1) + i * 1000).toISOString();
      batches.push(makeBatch(`b${i}`, startedAt));
      runs.push(makeStoredRun(`b${i}-run`, `b${i}`));
    }
    const pruned = pruneBatchHistory(batches, runs, 200);
    expect(pruned.batches).toHaveLength(200);
    expect(pruned.runs).toHaveLength(200);
    expect(pruned.batches[0]!.id).toBe("b204");
    expect(pruned.runs.some((r) => r.batchId === "b0")).toBe(false);
  });
});

describe("CRLF normalization", () => {
  it("converts to LF when every line ending is CRLF", () => {
    expect(normalizeScriptLineEndings("echo one\r\necho two\r\n")).toBe(
      "echo one\necho two\n",
    );
    expect(normalizeScriptLineEndings("echo one\r\necho two")).toBe(
      "echo one\necho two",
    );
  });

  it("leaves mixed, LF-only, CR-only and ending-less scripts untouched", () => {
    expect(normalizeScriptLineEndings("echo one\r\necho two\n")).toBe(
      "echo one\r\necho two\n",
    );
    expect(normalizeScriptLineEndings("echo one\necho two\n")).toBe(
      "echo one\necho two\n",
    );
    expect(normalizeScriptLineEndings("echo one\recho two\r")).toBe(
      "echo one\recho two\r",
    );
    expect(normalizeScriptLineEndings("echo one")).toBe("echo one");
    expect(normalizeScriptLineEndings("printf 'a\\r\\nb'\n")).toBe(
      "printf 'a\\r\\nb'\n",
    );
  });
});

describe("shebang parsing", () => {
  it("parses interpreter and optional single argument", () => {
    expect(parseShebang("#!/usr/bin/env bash\necho hi")).toEqual({
      interpreter: "/usr/bin/env",
      argument: "bash",
    });
    expect(parseShebang("#!/bin/bash\necho hi")).toEqual({ interpreter: "/bin/bash" });
    expect(parseShebang("#!  /usr/bin/python3  -u \nprint(1)")).toEqual({
      interpreter: "/usr/bin/python3",
      argument: "-u",
    });
    expect(parseShebang("#!/usr/bin/env -S bash -e\necho hi")).toEqual({
      interpreter: "/usr/bin/env",
      argument: "-S bash -e",
    });
    expect(parseShebang("#!")).toEqual({ interpreter: "" });
  });

  it("returns null without a shebang and defaults to sh", () => {
    expect(parseShebang("echo hi\n#!/bin/bash")).toBeNull();
    expect(parseShebang("")).toBeNull();
    expect(resolveScriptInterpreter("echo hi")).toEqual({ interpreter: "sh" });
    expect(resolveScriptInterpreter("#!/usr/bin/env bash\necho hi")).toEqual({
      interpreter: "/usr/bin/env",
      argument: "bash",
    });
  });

  it("shell-quotes interpreter values for the wrapper", () => {
    expect(shellQuote("/usr/bin/env")).toBe("'/usr/bin/env'");
    expect(shellQuote("a'b")).toBe("'a'\\''b'");
    const command = buildStdinWrapperCommand("run-5", "#!/usr/bin/env bash\necho hi");
    expect(command).toContain("'/usr/bin/env' 'bash'");
    const plain = buildStdinWrapperCommand("run-5", "echo hi");
    expect(plain).toContain("'sh' ''");
  });
});

describe("remote command construction", () => {
  it("stdin wrapper saves stdin to a private mktemp dir then runs it under setsid", () => {
    const command = buildStdinWrapperCommand("run-123");
    expect(command).toContain("umask 077");
    expect(command).toContain("mktemp -d");
    expect(command).toContain("meridian-script-run-123.XXXXXX");
    expect(command).toContain("${TMPDIR:-/tmp}");
    expect(command).toContain("TMP=$D/script.sh");
    expect(command).toContain("PIDF=$D/pid");
    expect(command).toContain('rm -rf "$D"');
    expect(command).toContain("cat >");
    expect(command).toContain("setsid");
    expect(command).not.toContain("echo hi");
    expect(command).not.toContain("chmod");
  });

  it("heredoc fallback preserves the script verbatim with a unique delimiter", () => {
    const script = "echo 'a b'\ncat <<EOF\nliteral $HOME\nEOF";
    const command = buildHeredocWrapperCommand("run-9", script);
    expect(command).toContain(script);
    expect(command).toContain("<<'MERIDIAN_EOF_run_9'");
    const clash = buildHeredocWrapperCommand("run-9", "MERIDIAN_EOF_run_9\necho x");
    expect(clash).toContain("<<'MERIDIAN_EOF_run_9_X'");
  });

  it("kill command targets the recorded process group", () => {
    const command = buildKillCommand("run-7");
    expect(command).toContain("meridian-script-run-7.*");
    expect(command).toContain("/pid");
    expect(command).toContain("${TMPDIR:-/tmp}");
    expect(command).toContain("kill -TERM -$P");
    expect(command).toContain("kill -KILL -$P");
  });
});

/* -------------------------------------------------------------------------- */
/* Fake connection manager                                                     */
/* -------------------------------------------------------------------------- */

type ScriptHandler = (written: string, handle: FakeHandle) => void;

class FakeHandle implements ExecStreamHandle {
  closed = false;
  written = "";
  private dataListener: ((chunk: Buffer, stream: "stdout" | "stderr") => void) | null =
    null;
  private closeListeners: ((info: {
    code: number | null;
    stopped?: boolean;
    error?: MeridianError;
  }) => void)[] = [];

  onEnd: (written: string) => void = () => {};

  onData(listener: (chunk: Buffer, stream: "stdout" | "stderr") => void): void {
    this.dataListener = listener;
  }

  onClose(
    listener: (info: {
      code: number | null;
      stopped?: boolean;
      error?: MeridianError;
    }) => void,
  ): void {
    if (this.closed) {
      listener({ code: null, stopped: true });
      return;
    }
    this.closeListeners.push(listener);
  }

  write(chunk: string | Buffer): boolean {
    if (this.closed) return false;
    this.written += chunk.toString();
    return true;
  }

  end(): void {
    this.onEnd(this.written);
  }

  stop(): void {
    this.emitClose({ code: null, stopped: true });
  }

  emitData(text: string, stream: "stdout" | "stderr" = "stdout"): void {
    this.dataListener?.(Buffer.from(text, "utf8"), stream);
  }

  finish(code: number): void {
    this.emitClose({ code });
  }

  /** Simulate the SSH connection dropping mid-run. */
  dropConnection(): void {
    this.emitClose({
      code: null,
      error: new MeridianError("NETWORK", "Connection to server was closed"),
    });
  }

  private emitClose(info: {
    code: number | null;
    stopped?: boolean;
    error?: MeridianError;
  }): void {
    if (this.closed) return;
    this.closed = true;
    const listeners = this.closeListeners;
    this.closeListeners = [];
    for (const listener of listeners) listener(info);
  }
}

interface OpenedStream {
  serverId: string;
  command: string;
  handle: FakeHandle;
}

let dir: string;
let store: JsonStore<PersistedState>;

function stubSecrets(): SecretStore {
  return new SecretStore({ dir, testMode: true, testMasterKey: "AAAA" });
}

function fakeManager(options: {
  onScript?: ScriptHandler;
  failServers?: Set<string>;
}): {
  manager: ConnectionManager;
  opened: OpenedStream[];
  execCommands: { serverId: string; command: string }[];
} {
  const manager = new ConnectionManager({
    store,
    secrets: stubSecrets(),
    logger: noopLogger,
  });
  const opened: OpenedStream[] = [];
  const execCommands: { serverId: string; command: string }[] = [];
  const target = manager as unknown as {
    exec: unknown;
    execStream: unknown;
  };
  target.exec = async (serverId: string, command: string): Promise<ExecResult> => {
    execCommands.push({ serverId, command });
    return { stdout: "", stderr: "", code: 0 };
  };
  target.execStream = async (
    serverId: string,
    command: string,
  ): Promise<ExecStreamHandle> => {
    if (options.failServers?.has(serverId)) {
      throw new MeridianError("NETWORK", `connect failed for ${serverId}`);
    }
    const handle = new FakeHandle();
    handle.onEnd = (written) => {
      options.onScript?.(written, handle);
    };
    opened.push({ serverId, command, handle });
    return handle;
  };
  return { manager, opened, execCommands };
}

function tick(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error("waitFor timed out");
    await tick(10);
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "meridian-scripts-unit-"));
  const state = createDefaultState();
  state.servers.push(
    makeServer("s1", ["g1"]),
    makeServer("s2", ["g1"]),
    makeServer("s3"),
  );
  state.groups.push(makeGroup("g1"));
  store = new JsonStore<PersistedState>({
    filePath: join(dir, "config.json"),
    defaults: state,
    debounceMs: 0,
  });
  store.load();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("ScriptsService with a fake connection manager", () => {
  it("CRUDs snippets with unique-name conflicts and emits snippet events", async () => {
    const events: MeridianEvent[] = [];
    const { manager } = fakeManager({});
    const service = new ScriptsService({
      store,
      logger: noopLogger,
      emit: (e) => events.push(e),
      connectionManager: manager,
    });
    const created = await service.saveSnippet({
      name: "hello",
      command: "echo hello",
      description: "says hello",
      tags: ["demo"],
    });
    expect(created.id).toBeTruthy();
    expect(service.listSnippets()).toHaveLength(1);
    await expect(
      service.saveSnippet({
        name: "hello",
        command: "echo other",
        description: "",
        tags: [],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const updated = await service.saveSnippet(
      { name: "hello2", command: "echo hi2", description: "", tags: [] },
      created.id,
    );
    expect(updated.name).toBe("hello2");
    expect(updated.createdAt).toBe(created.createdAt);

    await expect(
      service.saveSnippet(
        { name: "x", command: "echo x", description: "", tags: [] },
        "missing-id",
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(events.some((e) => e.type === "scripts:snippets")).toBe(true);

    await service.deleteSnippet(created.id);
    expect(service.listSnippets()).toHaveLength(0);
    await expect(service.deleteSnippet(created.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await service.shutdown();
  });

  it("validates run input (command and/or existing snippetId) and targets", async () => {
    const { manager } = fakeManager({});
    const service = new ScriptsService({
      store,
      logger: noopLogger,
      emit: () => {},
      connectionManager: manager,
    });
    // T10d M5: command + snippetId is allowed, but the label snippet must exist.
    await expect(
      service.run({ command: "echo x", snippetId: "nope", serverIds: ["s1"] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.run({ serverIds: ["s1"] })).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(
      service.run({ command: "echo x", serverIds: ["missing"] }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      service.run({ command: "echo x", serverIds: ["s1"], concurrency: 99 }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await service.shutdown();
  });

  it("T10d M5: command + snippetId labels the batch with the snippet, executes the command", async () => {
    const finished: ScriptBatch[] = [];
    const { manager, opened } = fakeManager({
      onScript: (written, handle) => {
        expect(written).toContain("echo substituted-value");
        handle.emitData("substituted-value\n");
        handle.finish(0);
      },
    });
    const service = new ScriptsService({
      store,
      logger: noopLogger,
      emit: () => {},
      connectionManager: manager,
      onBatchFinished: (b) => finished.push(b),
    });
    const snippet = await service.saveSnippet({
      name: "greet",
      command: "echo {{name}}",
      description: "",
      tags: [],
    });
    const batch = await service.run({
      command: "echo substituted-value",
      snippetId: snippet.id,
      serverIds: ["s1"],
    });
    expect(batch.name).toBe("greet");
    expect(batch.snippetId).toBe(snippet.id);
    expect(batch.command).toBe("echo substituted-value");
    expect(batch.runs[0]?.snippetId).toBe(snippet.id);
    await waitFor(() => finished.some((b) => b.id === batch.id));
    expect(opened.length).toBeGreaterThan(0);
    expect(finished.some((b) => b.id === batch.id)).toBe(true);
    await service.shutdown();
  });

  it("runs a snippet via stdin, records exit codes, and fails connections per-server", async () => {
    const { manager, opened } = fakeManager({
      failServers: new Set(["s3"]),
      onScript: (written, handle) => {
        expect(written).toContain("echo from-snippet");
        handle.emitData("from-snippet\n");
        handle.finish(0);
      },
    });
    const events: MeridianEvent[] = [];
    const service = new ScriptsService({
      store,
      logger: noopLogger,
      emit: (e) => events.push(e),
      connectionManager: manager,
    });
    const snippet = await service.saveSnippet({
      name: "snip",
      command: "echo from-snippet",
      description: "",
      tags: [],
    });
    const batch = await service.run({
      snippetId: snippet.id,
      serverIds: ["s1", "s3"],
      concurrency: 2,
    });
    expect(batch.name).toBe("snip");
    expect(batch.snippetId).toBe(snippet.id);

    await waitFor(() =>
      events.some(
        (e) =>
          e.type === "scripts:batch" &&
          e.batch.id === batch.id &&
          e.batch.status === "completed",
      ),
    );
    const finished = (await service.batches()).find((b) => b.id === batch.id)!;
    expect(finished.status).toBe("completed");
    expect(finished.runs[0]).toMatchObject({
      serverId: "s1",
      status: "succeeded",
      exitCode: 0,
    });
    expect(finished.runs[1]).toMatchObject({
      serverId: "s3",
      status: "failed",
      exitCode: null,
    });
    expect(finished.runs[1]!.error).toMatchObject({ code: "NETWORK" });
    expect(opened[0]!.command).toContain("cat >");

    const output = await service.output(finished.runs[0]!.id);
    expect(output).toEqual({ output: "from-snippet\n", truncated: false });
    await service.shutdown();
  });

  it("respects concurrency, streams live output, and maps non-zero exits", async () => {
    const { manager, opened } = fakeManager({
      onScript: (written, handle) => {
        void written;
        handle.emitData("tick\n");
        // Stay running until the test finishes the handle.
      },
    });
    const events: MeridianEvent[] = [];
    const service = new ScriptsService({
      store,
      logger: noopLogger,
      emit: (e) => events.push(e),
      connectionManager: manager,
    });
    const batch = await service.run({
      command: "echo tick; sleep 5",
      serverIds: ["s1", "s2", "s3"],
      concurrency: 2,
    });
    await tick(80);
    expect(opened).toHaveLength(2);
    // Live output arrives while the runs are still running.
    await waitFor(() =>
      events.some((e) => e.type === "scripts:output" && e.chunk.includes("tick")),
    );
    expect(opened[0]!.handle.written).toContain("sleep 5");

    opened[0]!.handle.finish(7);
    await tick(80);
    expect(opened).toHaveLength(3);

    // Cancel a queued/finished mix: s2 still running -> cancelled via kill.
    const p = service.cancel(batch.id, "s2");
    opened[1]!.handle.finish(0);
    opened[2]!.handle.finish(0);
    await p;

    const finished = (await service.batches()).find((b) => b.id === batch.id)!;
    expect(finished.runs.find((r) => r.serverId === "s1")).toMatchObject({
      status: "failed",
      exitCode: 7,
    });
    expect(finished.runs.find((r) => r.serverId === "s2")!.status).toBe("cancelled");
    expect(finished.runs.find((r) => r.serverId === "s3")).toMatchObject({
      status: "succeeded",
    });
    await service.shutdown();
  });

  it("cancelling a queued run marks it cancelled and leaves the rest running", async () => {
    const { manager, opened } = fakeManager({
      onScript: (_written, handle) => {
        handle.emitData("start\n");
      },
    });
    const service = new ScriptsService({
      store,
      logger: noopLogger,
      emit: () => {},
      connectionManager: manager,
    });
    const batch = await service.run({
      command: "sleep 10",
      serverIds: ["s1", "s2"],
      concurrency: 1,
    });
    await tick(60);
    expect(opened).toHaveLength(1);
    await service.cancel(batch.id, "s2");
    let current = (await service.batches()).find((b) => b.id === batch.id)!;
    expect(current.runs.find((r) => r.serverId === "s2")!.status).toBe("cancelled");
    expect(current.runs.find((r) => r.serverId === "s1")!.status).toBe("running");
    expect(current.status).toBe("running");

    opened[0]!.handle.finish(0);
    await tick(60);
    current = (await service.batches()).find((b) => b.id === batch.id)!;
    expect(current.status).toBe("completed");
    await service.shutdown();
  });

  it("whole-batch cancel kills via a second exec and deleteBatch guards running", async () => {
    const { manager, execCommands } = fakeManager({
      onScript: (_written, handle) => {
        handle.emitData("working\n");
      },
    });
    const service = new ScriptsService({
      store,
      logger: noopLogger,
      emit: () => {},
      connectionManager: manager,
    });
    const batch = await service.run({ command: "sleep 30", serverIds: ["s1"] });
    await tick(60);
    await expect(service.deleteBatch(batch.id)).rejects.toMatchObject({
      code: "CONFLICT",
    });

    const runId = batch.runs[0]!.id;
    await service.cancel(batch.id);
    expect(
      execCommands.some(
        (c) =>
          c.command.includes(`meridian-script-${runId}.*`) &&
          c.command.includes("/pid"),
      ),
    ).toBe(true);
    // FakeHandle.stop() (called after the kill exec) closes the stream; the
    // service records the cancellation, not the stopped exit code.
    await waitFor(() => {
      const b = (
        service as unknown as { batchesById: Map<string, { finished: boolean }> }
      ).batchesById.get(batch.id);
      return b?.finished === true;
    });
    const finished = (await service.batches()).find((b) => b.id === batch.id)!;
    expect(finished.status).toBe("cancelled");
    expect(finished.runs[0]).toMatchObject({ status: "cancelled" });

    await service.deleteBatch(batch.id);
    expect((await service.batches()).some((b) => b.id === batch.id)).toBe(false);
    await expect(service.output(runId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await service.shutdown();
  });

  it("recovers running batches from the store as cancelled on construction", async () => {
    const runningBatch = makeBatch("old-batch", "2024-05-01T00:00:00.000Z");
    runningBatch.status = "running";
    runningBatch.runs[0]!.status = "running";
    const storedRun = makeStoredRun("old-batch-run", "old-batch");
    storedRun.status = "running";
    storedRun.output = "partial";
    store.update((draft) => {
      draft.scriptBatches = [runningBatch];
      draft.scriptRuns = [storedRun];
    });
    const { manager } = fakeManager({});
    const service = new ScriptsService({
      store,
      logger: noopLogger,
      emit: () => {},
      connectionManager: manager,
    });
    const batches = await service.batches();
    expect(batches[0]).toMatchObject({ id: "old-batch", status: "cancelled" });
    expect(batches[0]!.runs[0]).toMatchObject({ status: "cancelled" });
    expect(batches[0]!.finishedAt).toBeTruthy();
    await expect(service.output("old-batch-run")).resolves.toMatchObject({
      output: "partial",
    });
    await service.shutdown();
  });

  it("connection loss mid-run fails with a may-still-be-running error", async () => {
    const { manager, opened } = fakeManager({
      onScript: (_written, handle) => {
        handle.emitData("before-drop\n");
      },
    });
    const service = new ScriptsService({
      store,
      logger: noopLogger,
      emit: () => {},
      connectionManager: manager,
    });
    const batch = await service.run({ command: "sleep 60", serverIds: ["s1"] });
    await tick(60);
    expect(opened).toHaveLength(1);
    opened[0]!.handle.dropConnection();
    await waitFor(() => {
      const entry = (
        service as unknown as {
          batchesById: Map<string, { finished: boolean }>;
        }
      ).batchesById.get(batch.id);
      return entry?.finished === true;
    });
    const finished = (await service.batches()).find((b) => b.id === batch.id)!;
    const run = finished.runs[0]!;
    expect(run.status).toBe("failed");
    expect(run.exitCode).toBeNull();
    expect(run.error).toMatchObject({ code: "NETWORK" });
    expect(run.error!.message).toContain("may still be running on the server");
    await service.shutdown();
  });

  it("clearHistory removes finished batches only", async () => {
    const { manager } = fakeManager({
      onScript: (_written, handle) => {
        handle.emitData("done\n");
        handle.finish(0);
      },
    });
    const service = new ScriptsService({
      store,
      logger: noopLogger,
      emit: () => {},
      connectionManager: manager,
    });
    await service.run({ command: "echo done", serverIds: ["s1", "s2"] });
    await waitFor(() =>
      (store.data.scriptBatches ?? []).some((b) => b.status === "completed"),
    );
    const result = await service.clearHistory();
    expect(result.removed).toBe(1);
    expect(await service.batches()).toEqual([]);
    expect(store.data.scriptRuns).toEqual([]);
    await service.shutdown();
  });
});
