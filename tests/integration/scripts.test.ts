import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { MeridianEvent } from "../../src/shared/ipc";
import type { ServerInput } from "../../src/shared/schemas";
import type { ScriptBatch } from "../../src/shared/types";
import { ScriptsService } from "../../src/main/scripts/service";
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
 * Integration tests for the scripts batch runner against the local sshd
 * fixture. Three server profiles point at the same fixture sshd (plus one
 * profile on a closed port). Files are only created inside the fresh
 * mkdtemp store directory provided by createTestEnv (under the OS tmp dir).
 */

const suffix = randomBytes(4).toString("hex");

let env: TestEnv;
let workDir: string;
let connectionManager: ConnectionManager;
let scripts: ScriptsService;
let serverIds: string[] = [];
let badServerId = "";
const events: MeridianEvent[] = [];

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
    containersEnabled: false,
    containerRuntime: "docker",
    agentForwarding: false,
    keepaliveSeconds: 30,
    hiddenDisks: [],
    ...overrides,
  };
}

function poolRefs(serverId: string): number | undefined {
  const pool = (
    connectionManager as unknown as {
      pool: Map<string, { refs: number }>;
    }
  ).pool;
  return pool.get(serverId)?.refs;
}

async function expectRefsBack(): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const allZero = [...serverIds, badServerId].every((id) => {
      const refs = poolRefs(id);
      return refs === undefined || refs === 0;
    });
    if (allZero) return;
    if (Date.now() > deadline) {
      throw new Error(
        `connection references not released: ${[...serverIds, badServerId]
          .map((id) => `${id}=${poolRefs(id) ?? "none"}`)
          .join(", ")}`,
      );
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function getBatch(batchId: string): Promise<ScriptBatch> {
  const batches = await scripts.batches();
  const batch = batches.find((b) => b.id === batchId);
  if (!batch) throw new Error(`batch ${batchId} not found`);
  return batch;
}

async function waitForBatch(
  batchId: string,
  predicate: (batch: ScriptBatch) => boolean,
  timeoutMs = 30_000,
): Promise<ScriptBatch> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const batch = await getBatch(batchId);
    if (predicate(batch)) return batch;
    if (Date.now() > deadline) {
      throw new Error(
        `timed out waiting for batch ${batchId}: ${JSON.stringify(batch.runs.map((r) => r.status))}`,
      );
    }
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function remoteExec(
  command: string,
): Promise<{ stdout: string; code: number | null }> {
  const result = await connectionManager.exec(serverIds[0]!, command, {
    timeoutMs: 15_000,
    maxBytes: 1024 * 1024,
  });
  return { stdout: result.stdout, code: result.code };
}

/** Is a `sleep <marker>` process present on the fixture host? */
async function sleepProcessExists(marker: string): Promise<boolean> {
  // Bracket trick: the pgrep shell's own cmdline contains "[6]..." which the
  // pattern does not match, so only the real sleep can match.
  const pattern = `[${marker[0]}]${marker.slice(1)}`;
  const { stdout } = await remoteExec(`pgrep -f '${pattern}' || true`);
  return stdout
    .split("\n")
    .map((s) => s.trim())
    .some((s) => /^\d+$/.test(s));
}

async function waitForSleep(
  marker: string,
  expectPresent: boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if ((await sleepProcessExists(marker)) === expectPresent) return;
    if (Date.now() > deadline) {
      throw new Error(
        `sleep marker ${marker}: expected present=${expectPresent} after ${timeoutMs}ms`,
      );
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

function uniqueSleepMarker(): string {
  // sleep accepts a float; 6xxxxx keeps the process alive essentially
  // forever while the argument stays unique to this test run.
  return `6${
    randomBytes(4)
      .toString("hex")
      .replace(/[^0-9]/g, "") || "00123"
  }${suffix.replace(/[^0-9]/g, "")}`;
}

beforeAll(async () => {
  await ensureSshd();
  env = createTestEnv();
  workDir = join(env.dir, "work");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(workDir, { recursive: true });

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

  serverIds = [];
  for (let i = 0; i < 3; i += 1) {
    const server = inventory.createServer(
      baseInput({ keyId: imported.id, name: `scripts-fixture-${i}` }),
    );
    serverIds.push(server.id);
  }
  const bad = inventory.createServer(
    baseInput({ keyId: imported.id, name: "scripts-closed-port", port: 2299 }),
  );
  badServerId = bad.id;

  const probe = await inventory.probeServer({
    ...baseInput({ keyId: imported.id, name: "scripts-fixture-0" }),
    serverId: serverIds[0]!,
  });
  expect(probe.hostKey).not.toBeNull();
  env.store.update((draft) => {
    draft.knownHosts = acceptHostKey(draft, probe.hostKey!, false);
  });

  scripts = new ScriptsService({
    store: env.store,
    logger: noopLogger,
    emit: (event) => events.push(event),
    connectionManager,
  });
}, 120_000);

afterAll(async () => {
  await scripts?.shutdown().catch(() => undefined);
  await connectionManager?.shutdown().catch(() => undefined);
  env?.cleanup();
}, 60_000);

describe("scripts service against local sshd", () => {
  it("runs a multi-line script with quotes, a heredoc and set -e exactly as typed", async () => {
    const outFile = join(workDir, "typed.txt");
    const command = [
      "set -e",
      `name="a 'quoted' \\"value\\""`,
      `cat > '${outFile}' <<'MERIDIAN_TEST_EOF'`,
      "literal $name `not-expanded` \\n",
      "MERIDIAN_TEST_EOF",
      `printf 'name=%s\\n' "$name"`,
      `cat '${outFile}'`,
      "cat <<EXPANDED",
      "expanded-$name",
      "EXPANDED",
    ].join("\n");
    const batch = await scripts.run({ command, serverIds: [serverIds[0]!] });
    const finished = await waitForBatch(batch.id, (b) => b.status !== "running");
    const run = finished.runs[0]!;
    expect(run.status).toBe("succeeded");
    expect(run.exitCode).toBe(0);
    const { output, truncated } = await scripts.output(run.id);
    expect(truncated).toBe(false);
    expect(output).toContain(`name=a 'quoted' "value"`);
    expect(output).toContain("literal $name `not-expanded` \\n");
    expect(output).toContain(`expanded-a 'quoted' "value"`);
    // The heredoc really wrote the file on the fixture host.
    expect(readFileSync(outFile, "utf8")).toContain("literal $name");
    await expectRefsBack();
  }, 60_000);

  it("set -e stops at the first failing command", async () => {
    const command = [
      "set -e",
      "echo before-failure",
      "false",
      "echo should-not-print",
    ].join("\n");
    const batch = await scripts.run({ command, serverIds: [serverIds[0]!] });
    const finished = await waitForBatch(batch.id, (b) => b.status !== "running");
    const run = finished.runs[0]!;
    expect(run.status).toBe("failed");
    expect(run.exitCode).not.toBe(0);
    const { output } = await scripts.output(run.id);
    expect(output).toContain("before-failure");
    expect(output).not.toContain("should-not-print");
    await expectRefsBack();
  }, 60_000);

  it("merges stdout and stderr in arrival order", async () => {
    const command = [
      "printf 'out-one\\n'",
      "printf 'err-one\\n' >&2",
      "printf 'out-two\\n'",
      "printf 'err-two\\n' >&2",
    ].join("\n");
    const batch = await scripts.run({ command, serverIds: [serverIds[0]!] });
    const finished = await waitForBatch(batch.id, (b) => b.status !== "running");
    expect(finished.runs[0]!.status).toBe("succeeded");
    const { output } = await scripts.output(finished.runs[0]!.id);
    const lines = output.split("\n").filter((l) => l.length > 0);
    expect(lines).toEqual(["out-one", "err-one", "out-two", "err-two"]);
    await expectRefsBack();
  }, 60_000);

  it("records non-zero exit codes", async () => {
    const batch = await scripts.run({
      command: "echo about-to-fail; exit 7",
      serverIds: [serverIds[0]!],
    });
    const finished = await waitForBatch(batch.id, (b) => b.status !== "running");
    expect(finished.runs[0]).toMatchObject({ status: "failed", exitCode: 7 });
    expect(finished.runs[0]!.error).toBeUndefined();
    await expectRefsBack();
  }, 60_000);

  it("never exceeds concurrency 2 across three servers", async () => {
    const started = Date.now();
    const batch = await scripts.run({
      command: "sleep 2; echo gated-done",
      serverIds,
      concurrency: 2,
    });
    let maxRunning = 0;
    let current: ScriptBatch = batch;
    while (current.status === "running") {
      current = await getBatch(batch.id);
      const running = current.runs.filter((r) => r.status === "running").length;
      if (running > maxRunning) maxRunning = running;
      if (current.status !== "running") break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(current.status).toBe("completed");
    expect(current.runs.every((r) => r.status === "succeeded")).toBe(true);
    expect(maxRunning).toBeLessThanOrEqual(2);
    expect(maxRunning).toBe(2);
    // Two waves of ~2 s sleeps: total wall time must show the gating.
    expect(Date.now() - started).toBeGreaterThan(3200);
    await expectRefsBack();
  }, 90_000);

  it("one server on a closed port fails with error while the others succeed", async () => {
    const batch = await scripts.run({
      command: "echo reachable",
      serverIds: [serverIds[0]!, badServerId, serverIds[1]!],
    });
    const finished = await waitForBatch(batch.id, (b) => b.status !== "running");
    const byServer = new Map(finished.runs.map((r) => [r.serverId, r]));
    expect(byServer.get(serverIds[0]!)).toMatchObject({ status: "succeeded" });
    expect(byServer.get(serverIds[1]!)).toMatchObject({ status: "succeeded" });
    const bad = byServer.get(badServerId)!;
    expect(bad.status).toBe("failed");
    expect(bad.exitCode).toBeNull();
    expect(bad.error).toBeDefined();
    expect(bad.error!.code).toBeTruthy();
    await expectRefsBack();
  }, 60_000);

  it("delivers live output events before completion for a pausing script", async () => {
    const eventsBefore = events.length;
    const command = ["echo live-first", "sleep 1", "echo live-second"].join("\n");
    const batch = await scripts.run({ command, serverIds: [serverIds[0]!] });
    const finished = await waitForBatch(batch.id, (b) => b.status !== "running");
    expect(finished.runs[0]!.status).toBe("succeeded");
    const slice = events.slice(eventsBefore);
    const firstOutputAt = slice.findIndex(
      (e) =>
        e.type === "scripts:output" &&
        e.chunk.includes("live-first") &&
        e.runId === finished.runs[0]!.id,
    );
    const completedAt = slice.findIndex(
      (e) =>
        e.type === "scripts:batch" &&
        e.batch.id === batch.id &&
        e.batch.status === "completed",
    );
    expect(firstOutputAt).toBeGreaterThanOrEqual(0);
    expect(completedAt).toBeGreaterThan(firstOutputAt);
    const { output } = await scripts.output(finished.runs[0]!.id);
    expect(output).toContain("live-first");
    expect(output).toContain("live-second");
    await expectRefsBack();
  }, 60_000);

  it("caps 3 MB of output with a truncation marker", async () => {
    const line = "0123456789".repeat(10); // 100 chars + newline per line
    const command = [
      "i=0",
      "while [ $i -lt 30000 ]; do",
      `  printf '${line}\\n'`,
      "  i=$((i+1))",
      "done",
    ].join("\n");
    const batch = await scripts.run({ command, serverIds: [serverIds[0]!] });
    const finished = await waitForBatch(
      batch.id,
      (b) => b.status !== "running",
      60_000,
    );
    const run = finished.runs[0]!;
    expect(run.status).toBe("succeeded");
    expect(run.outputBytes).toBeGreaterThan(3_000_000);
    expect(run.truncated).toBe(true);
    expect(run.durationMs).toBeGreaterThan(0);
    const { output, truncated } = await scripts.output(run.id);
    expect(truncated).toBe(true);
    expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(1024 * 1024);
    expect(output.startsWith(line)).toBe(true);
    expect(output.trimEnd().endsWith(line)).toBe(true);
    expect(output).toMatch(/\[\.\.\. \d+ bytes omitted \.\.\.\]/);
    await expectRefsBack();
  }, 120_000);

  it("cancel kills the remote sleep process, not just the channel", async () => {
    const marker = uniqueSleepMarker();
    const batch = await scripts.run({
      command: `echo starting-sleep; sleep ${marker}`,
      serverIds: [serverIds[0]!],
    });
    await waitForBatch(batch.id, (b) => b.runs[0]!.status === "running");
    await waitForSleep(marker, true);
    const cancelStarted = Date.now();
    await scripts.cancel(batch.id);
    const finished = await waitForBatch(
      batch.id,
      (b) => b.status !== "running",
      10_000,
    );
    expect(Date.now() - cancelStarted).toBeLessThan(3000);
    expect(finished.status).toBe("cancelled");
    expect(finished.runs[0]!.status).toBe("cancelled");
    await waitForSleep(marker, false, 10_000);
    await expectRefsBack();
  }, 60_000);

  it("cancelling one run leaves the others running", async () => {
    const marker = uniqueSleepMarker();
    const batch = await scripts.run({
      command: `sleep ${marker}`,
      serverIds,
      concurrency: 3,
    });
    await waitForBatch(
      batch.id,
      (b) => b.runs.filter((r) => r.status === "running").length === 3,
    );
    await waitForSleep(marker, true);
    await scripts.cancel(batch.id, serverIds[1]!);
    const current = await getBatch(batch.id);
    expect(current.runs.find((r) => r.serverId === serverIds[1]!)!.status).toBe(
      "cancelled",
    );
    expect(
      current.runs
        .filter((r) => r.serverId !== serverIds[1]!)
        .every((r) => r.status === "running"),
    ).toBe(true);
    expect(current.status).toBe("running");

    await scripts.cancel(batch.id);
    const finished = await waitForBatch(
      batch.id,
      (b) => b.status !== "running",
      10_000,
    );
    expect(finished.status).toBe("cancelled");
    expect(finished.runs.every((r) => r.status === "cancelled")).toBe(true);
    await waitForSleep(marker, false, 10_000);
    await expectRefsBack();
  }, 90_000);

  it("timeout kills the remote process as well", async () => {
    const marker = uniqueSleepMarker();
    const batch = await scripts.run({
      command: `sleep ${marker}`,
      serverIds: [serverIds[0]!],
      timeoutSeconds: 2,
    });
    await waitForSleep(marker, true);
    const finished = await waitForBatch(
      batch.id,
      (b) => b.status !== "running",
      15_000,
    );
    const run = finished.runs[0]!;
    expect(run.status).toBe("failed");
    expect(run.error).toMatchObject({ code: "TIMEOUT" });
    await waitForSleep(marker, false, 10_000);
    await expectRefsBack();
  }, 60_000);

  it("runs by snippetId under the snippet name", async () => {
    const snippet = await scripts.saveSnippet({
      name: `echo-snippet-${suffix}`,
      command: "echo from-snippet-body",
      description: "integration snippet",
      tags: ["it"],
    });
    const batch = await scripts.run({
      snippetId: snippet.id,
      serverIds: [serverIds[0]!],
    });
    expect(batch.name).toBe(`echo-snippet-${suffix}`);
    const finished = await waitForBatch(batch.id, (b) => b.status !== "running");
    expect(finished.runs[0]).toMatchObject({
      status: "succeeded",
      snippetId: snippet.id,
    });
    const { output } = await scripts.output(finished.runs[0]!.id);
    expect(output).toContain("from-snippet-body");

    // Deleting the snippet keeps its past runs readable.
    await scripts.deleteSnippet(snippet.id);
    const again = await scripts.output(finished.runs[0]!.id);
    expect(again.output).toContain("from-snippet-body");
    await expectRefsBack();
  }, 60_000);

  it("persists history across a new service instance on the same store", async () => {
    const batch = await scripts.run({
      command: "echo persisted-history",
      serverIds: [serverIds[0]!],
    });
    const finished = await waitForBatch(batch.id, (b) => b.status !== "running");
    expect(finished.runs[0]!.status).toBe("succeeded");
    const runId = finished.runs[0]!.id;

    await scripts.shutdown();
    scripts = new ScriptsService({
      store: env.store,
      logger: noopLogger,
      emit: (event) => events.push(event),
      connectionManager,
    });

    const reloaded = await getBatch(batch.id);
    expect(reloaded.status).toBe("completed");
    expect(reloaded.runs[0]).toMatchObject({ status: "succeeded", exitCode: 0 });
    const { output } = await scripts.output(runId);
    expect(output).toContain("persisted-history");
    await expectRefsBack();
  }, 60_000);

  it("deleteBatch refuses running batches and clearHistory removes finished ones", async () => {
    const running = await scripts.run({
      command: `sleep ${uniqueSleepMarker()}`,
      serverIds: [serverIds[0]!],
    });
    await waitForBatch(running.id, (b) => b.runs[0]!.status === "running");
    await expect(scripts.deleteBatch(running.id)).rejects.toMatchObject({
      code: "CONFLICT",
    });

    const { removed } = await scripts.clearHistory();
    expect(removed).toBeGreaterThan(0);
    const batchesNow = await scripts.batches();
    expect(batchesNow.some((b) => b.id === running.id)).toBe(true);
    expect(batchesNow.every((b) => b.id === running.id)).toBe(true);

    await scripts.cancel(running.id);
    await waitForBatch(running.id, (b) => b.status !== "running", 10_000);
    await scripts.deleteBatch(running.id);
    expect((await scripts.batches()).some((b) => b.id === running.id)).toBe(false);
    await expectRefsBack();
  }, 90_000);

  it("temp script and pidfile are owner-only in a private dir while running, and nothing remains after", async () => {
    const marker = uniqueSleepMarker();
    const batch = await scripts.run({
      command: `sleep ${marker}`,
      serverIds: [serverIds[0]!],
    });
    const runId = batch.runs[0]!.id;
    await waitForSleep(marker, true);

    const { stdout, code } = await remoteExec(
      `D=$(ls -d "\${TMPDIR:-/tmp}"/meridian-script-${runId}.* 2>/dev/null | head -1); ` +
        `stat -c '%a %n' "$D" "$D/script.sh" "$D/pid"`,
    );
    expect(code).toBe(0);
    const modes = new Map(
      stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          const sep = l.indexOf(" ");
          return [
            l
              .slice(sep + 1)
              .split("/")
              .pop() ?? l,
            l.slice(0, sep),
          ] as const;
        }),
    );
    expect(modes.get(runId) ?? [...modes.values()][0]).toBe("700");
    expect(stdout).toContain("700 ");
    expect(stdout).toContain("600 ");
    expect(stdout).not.toContain("644");
    expect(stdout).toContain("/script.sh");
    expect(stdout).toContain("/pid");

    await scripts.cancel(batch.id);
    await waitForBatch(batch.id, (b) => b.status !== "running", 10_000);
    await waitForSleep(marker, false, 10_000);

    const after = await remoteExec(
      `ls -d "\${TMPDIR:-/tmp}"/meridian-script-${runId}.* 2>/dev/null | wc -l`,
    );
    expect(after.stdout.trim()).toBe("0");
    await expectRefsBack();
  }, 90_000);

  it("nothing is left in the temp area after a normal quick run either", async () => {
    const batch = await scripts.run({
      command: "echo tidy",
      serverIds: [serverIds[0]!],
    });
    const runId = batch.runs[0]!.id;
    await waitForBatch(batch.id, (b) => b.status !== "running");
    const after = await remoteExec(
      `ls -d "\${TMPDIR:-/tmp}"/meridian-script-${runId}.* 2>/dev/null | wc -l`,
    );
    expect(after.stdout.trim()).toBe("0");
    await expectRefsBack();
  }, 60_000);

  it("honours a bash shebang (arrays and [[ =~ ]])", async () => {
    const command = [
      "#!/usr/bin/env bash",
      "arr=(alpha beta 'gamma delta')",
      'find="gamma"',
      "if [[ ${arr[2]} =~ ^$find ]]; then echo bash-array-ok; fi",
      "echo second=${arr[1]}",
    ].join("\n");
    const batch = await scripts.run({ command, serverIds: [serverIds[0]!] });
    const finished = await waitForBatch(batch.id, (b) => b.status !== "running");
    expect(finished.runs[0]!.status).toBe("succeeded");
    const { output } = await scripts.output(finished.runs[0]!.id);
    expect(output).toContain("bash-array-ok");
    expect(output).toContain("second=beta");
    await expectRefsBack();
  }, 60_000);

  it("honours a python3 shebang when python3 is available", async () => {
    const probe = await remoteExec("command -v python3 || true");
    if (!probe.stdout.trim()) return; // skip cleanly without python3
    const command = ["#!/usr/bin/env python3", "print('python-ok')"].join("\n");
    const batch = await scripts.run({ command, serverIds: [serverIds[0]!] });
    const finished = await waitForBatch(batch.id, (b) => b.status !== "running");
    expect(finished.runs[0]!.status).toBe("succeeded");
    const { output } = await scripts.output(finished.runs[0]!.id);
    expect(output).toContain("python-ok");
    await expectRefsBack();
  }, 60_000);

  it("runs a script without a shebang under sh", async () => {
    const batch = await scripts.run({
      command: "echo sh-sum=$((20 + 22))",
      serverIds: [serverIds[0]!],
    });
    const finished = await waitForBatch(batch.id, (b) => b.status !== "running");
    expect(finished.runs[0]!.status).toBe("succeeded");
    const { output } = await scripts.output(finished.runs[0]!.id);
    expect(output).toContain("sh-sum=42");
    await expectRefsBack();
  }, 60_000);

  it("a bogus shebang interpreter fails with exit 127", async () => {
    const command = ["#!/nonexistent-meridian/interp", "echo never-printed"].join("\n");
    const batch = await scripts.run({ command, serverIds: [serverIds[0]!] });
    const finished = await waitForBatch(batch.id, (b) => b.status !== "running");
    const run = finished.runs[0]!;
    expect(run.status).toBe("failed");
    expect(run.exitCode).toBe(127);
    const { output } = await scripts.output(run.id);
    expect(output.toLowerCase()).toContain("nonexistent-meridian");
    expect(output).not.toContain("never-printed");
    await expectRefsBack();
  }, 60_000);

  it("normalizes an all-CRLF script so commands run without carriage returns", async () => {
    const command = "echo first\r\necho second\r\n";
    const batch = await scripts.run({ command, serverIds: [serverIds[0]!] });
    const finished = await waitForBatch(batch.id, (b) => b.status !== "running");
    expect(finished.runs[0]!.status).toBe("succeeded");
    const { output } = await scripts.output(finished.runs[0]!.id);
    expect(output.split("\n")).toContain("first");
    expect(output).not.toContain("first\r");
    await expectRefsBack();
  }, 60_000);
});
