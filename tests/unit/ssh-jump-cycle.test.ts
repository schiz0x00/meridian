import { describe, expect, it } from "vitest";
import { SshConnection } from "../../src/main/ssh/connection";
import { MeridianError } from "../../src/shared/ipc";
import type { ServerProfile } from "../../src/shared/types";

const noopLogger = { debug() {}, info() {}, warn() {}, error() {} };

function server(id: string, jumpServerId?: string): ServerProfile {
  return {
    id,
    name: id,
    host: `${id}.invalid`,
    port: 22,
    username: "u",
    authType: "key",
    keyId: "k",
    groupIds: [],
    tags: [],
    notes: "",
    terminalType: "ssh",
    ...(jumpServerId ? { jumpServerId } : {}),
    sftpDefaultDir: "/",
    metricsEnabled: false,
    containersEnabled: false,
    containerRuntime: "docker",
    agentForwarding: false,
    keepaliveSeconds: 0,
    hiddenDisks: [],
    createdAt: "t",
    updatedAt: "t",
  };
}

function makeConnection(target: ServerProfile, servers: ServerProfile[]) {
  return new SshConnection({
    server: target,
    resolveServer: (id) => servers.find((s) => s.id === id) ?? null,
    resolveProxy: () => null,
    resolveSecret: () => null,
    knownHostsState: { knownHosts: {} },
    logger: noopLogger,
    connectTimeoutMs: 500,
  });
}

describe("jump-host cycle detection", () => {
  it("detects a direct self-cycle (A -> A)", async () => {
    const a = server("a", "a");
    const conn = makeConnection(a, [a]);
    await expect(conn.connect()).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("detects a mutual cycle (A -> B -> A)", async () => {
    const a = server("a", "b");
    const b = server("b", "a");
    const conn = makeConnection(a, [a, b]);
    try {
      await conn.connect();
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MeridianError);
      expect((error as MeridianError).code).toBe("CONFLICT");
      expect((error as MeridianError).message).toMatch(/cycle/i);
    }
  });

  it("rejects chains deeper than max depth 3", async () => {
    // a -> b -> c -> d -> e ; depth limit 3
    const e = server("e");
    const d = server("d", "e");
    const c = server("c", "d");
    const b = server("b", "c");
    const a = server("a", "b");
    const conn = makeConnection(a, [a, b, c, d, e]);
    await expect(conn.connect()).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("throws NOT_FOUND when the jump host does not exist", async () => {
    const a = server("a", "ghost");
    const conn = makeConnection(a, [a]);
    await expect(conn.connect()).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
