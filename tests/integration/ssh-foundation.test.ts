import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ServerInput } from "../../src/shared/schemas";
import type { ServerSnapshot, Tunnel } from "../../src/shared/types";
import { MeridianError } from "../../src/shared/ipc";
import { InventoryService } from "../../src/main/services/inventory";
import { KeyService } from "../../src/main/services/keys";
import { ConnectionManager } from "../../src/main/ssh/connection-manager";
import { acceptHostKey, hostKeyRecordKey } from "../../src/main/ssh/host-keys";
import { generateKeyPair } from "../../src/main/ssh/keys";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import {
  SSHD_HOST,
  SSHD_PORT,
  SSHD_USER,
  createTestEnv,
  ensureSshd,
  fixtureAuthorizedKeysPath,
  noopLogger,
  readFixturePrivateKey,
  type TestEnv,
} from "./helpers/sshd";

const CONNECT_TIMEOUT_MS = 4000;

let env: TestEnv;
const activeManagers: ConnectionManager[] = [];

beforeAll(async () => {
  await ensureSshd();
}, 30_000);

function makeServices(e: TestEnv) {
  const connectionManager = new ConnectionManager({
    store: e.store,
    secrets: e.secrets,
    logger: noopLogger,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
    idleMs: 60_000,
  });
  activeManagers.push(connectionManager);
  const inventory = new InventoryService({
    store: e.store,
    secrets: e.secrets,
    logger: noopLogger,
    emit: () => {},
    connectionManager,
    connectTimeoutMs: CONNECT_TIMEOUT_MS,
  });
  const keys = new KeyService({
    store: e.store,
    secrets: e.secrets,
    logger: noopLogger,
    emit: () => {},
    connectionManager,
  });
  return { inventory, keys, connectionManager };
}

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

function snapshotToInput(
  snap: ServerSnapshot,
  overrides: Partial<ServerInput> = {},
): ServerInput {
  return baseInput({
    name: snap.name,
    host: snap.host,
    port: snap.port,
    username: snap.username,
    authType: snap.authType,
    keyId: snap.keyId,
    groupIds: snap.groupIds,
    tags: snap.tags,
    notes: snap.notes,
    terminalType: snap.terminalType,
    jumpServerId: snap.jumpServerId,
    proxyId: snap.proxyId,
    failover: snap.failover,
    startupScript: snap.startupScript,
    sftpDefaultDir: snap.sftpDefaultDir,
    metricsEnabled: snap.metricsEnabled,
    containersEnabled: snap.containersEnabled,
    containerRuntime: snap.containerRuntime,
    agentForwarding: snap.agentForwarding,
    keepaliveSeconds: snap.keepaliveSeconds,
    wolMac: snap.wolMac,
    defaultInterface: snap.defaultInterface,
    hiddenDisks: snap.hiddenDisks,
    ...overrides,
  });
}

afterEach(async () => {
  // Close pooled SSH sockets before deleting the temp env, even when a
  // test failed midway (otherwise sockets outlive the test and can hang
  // or bleed into the next test).
  await Promise.allSettled(activeManagers.splice(0).map((m) => m.closeAll()));
  env?.cleanup();
});

/* -------------------------------------------------------------------------- */
/* Key auth + host key trust-on-first-use + exec                               */
/* -------------------------------------------------------------------------- */

describe("real sshd: key auth, TOFU, exec", () => {
  it("import key → create server → probe (unknown host key) → accept → probe ok → exec", async () => {
    env = createTestEnv();
    const { inventory, keys, connectionManager } = makeServices(env);

    // Import the fixture client key into KeyService.
    const imported = keys.import({
      name: "fixture",
      privateKey: readFixturePrivateKey(),
    });
    expect(imported.fingerprint.startsWith("SHA256:")).toBe(true);
    expect(imported.publicKey.startsWith("ssh-ed25519 ")).toBe(true);
    // private key stored in secret store under key:<id>, NOT in KeyMeta
    expect(env.secrets.has(`key:${imported.id}`)).toBe(true);
    expect(JSON.stringify(imported)).not.toContain("PRIVATE KEY");

    // Create a server with key auth.
    const server = inventory.createServer(
      baseInput({ keyId: imported.id, name: "fixture" }),
    );
    expect(server.authType).toBe("key");
    expect(server.hasKey).toBe(true);
    // snapshots strip secret refs
    expect(server).not.toHaveProperty("passwordRef");
    expect(server).not.toHaveProperty("keyPassphraseRef");

    const input = snapshotToInput(server, {
      serverId: server.id,
    } as Partial<ServerInput>);
    const probeInput = { ...input, serverId: server.id };

    // 1st probe: host key unknown
    const first = await inventory.probeServer(probeInput);
    expect(first.hostKey).not.toBeNull();
    expect(first.hostKey!.host).toBe(SSHD_HOST);
    expect(first.hostKey!.port).toBe(SSHD_PORT);
    expect(first.hostKey!.fingerprint.startsWith("SHA256:")).toBe(true);
    expect(first.hostKeyTrusted).toBe(false);
    expect(first.authenticated).toBe(false);
    expect(first.error?.code).toBe("HOST_KEY_UNKNOWN");
    expect(first.hostKey!.keyType.length).toBeGreaterThan(0);

    // Accept host key.
    env.store.update((draft) => {
      draft.knownHosts = acceptHostKey(draft, first.hostKey!, false);
    });

    // 2nd probe: authenticated with hostname
    const second = await inventory.probeServer(probeInput);
    expect(second.hostKeyTrusted).toBe(true);
    expect(second.authenticated).toBe(true);
    expect(second.reachable).toBe(true);
    expect(second.error).toBeUndefined();
    expect(typeof second.hostname).toBe("string");
    expect((second.hostname ?? "").length).toBeGreaterThan(0);
    expect(typeof second.latencyMs).toBe("number");

    // exec printf MERIDIAN_OK
    const result = await connectionManager.exec(server.id, "printf MERIDIAN_OK", {
      timeoutMs: 8000,
    });
    expect(result.stdout).toBe("MERIDIAN_OK");
    expect(result.code).toBe(0);

    await connectionManager.closeAll();
  }, 30_000);
});

/* -------------------------------------------------------------------------- */
/* Host key mismatch                                                           */
/* -------------------------------------------------------------------------- */

describe("real sshd: host key mismatch", () => {
  it("altered stored fingerprint → HOST_KEY_MISMATCH, not authenticated, never auto-accepted", async () => {
    env = createTestEnv();
    const { inventory, keys } = makeServices(env);
    const imported = keys.import({
      name: "fixture",
      privateKey: readFixturePrivateKey(),
    });
    const server = inventory.createServer(baseInput({ keyId: imported.id }));
    const probeInput = { ...snapshotToInput(server), serverId: server.id };

    // Accept the real host key first.
    const first = await inventory.probeServer(probeInput);
    expect(first.hostKey).not.toBeNull();
    env.store.update((draft) => {
      draft.knownHosts = acceptHostKey(draft, first.hostKey!, false);
    });

    // Corrupt the stored fingerprint.
    const key = hostKeyRecordKey(SSHD_HOST, SSHD_PORT, first.hostKey!.keyType);
    env.store.update((draft) => {
      const known = draft.knownHosts[key];
      if (known)
        known.fingerprint = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    });

    const mismatched = await inventory.probeServer(probeInput);
    expect(mismatched.error?.code).toBe("HOST_KEY_MISMATCH");
    expect(mismatched.authenticated).toBe(false);
    expect(mismatched.hostKeyTrusted).toBe(false);
    expect(mismatched.hostKey).not.toBeNull();

    // Stored (corrupt) fingerprint was NOT auto-replaced.
    expect(env.store.data.knownHosts[key]?.fingerprint).toBe(
      "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    );
  }, 30_000);
});

/* -------------------------------------------------------------------------- */
/* Server CRUD + secrets                                                       */
/* -------------------------------------------------------------------------- */

describe("server CRUD with encrypted credentials", () => {
  it("create with password → keep on update → clear → delete cleans up", async () => {
    env = createTestEnv();
    const { inventory } = makeServices(env);

    // password auth requires a password
    expect(() =>
      inventory.createServer(baseInput({ authType: "password", name: "pw" })),
    ).toThrow(MeridianError);

    const created = inventory.createServer(
      baseInput({ authType: "password", name: "pw", password: "s3cret-pw" }),
    );
    expect(created.authType).toBe("password");
    expect(created.hasPassword).toBe(true);
    expect(created).not.toHaveProperty("passwordRef");
    expect(created).not.toHaveProperty("keyPassphraseRef");

    const secretRef = `srvpass:${created.id}`;
    expect(env.secrets.has(secretRef)).toBe(true);
    expect(env.secrets.get(secretRef)).toBe("s3cret-pw");
    // secret value never in the persisted profile
    const raw = JSON.stringify(env.store.data.servers.find((s) => s.id === created.id));
    expect(raw).not.toContain("s3cret-pw");

    // update without password keeps it
    const updated = inventory.updateServer(created.id, snapshotToInput(created));
    expect(updated.hasPassword).toBe(true);
    expect(env.secrets.get(secretRef)).toBe("s3cret-pw");

    // clearPassword on a password-auth server must fail validation AND
    // leave the stored credential untouched (regression: secrets were
    // deleted before validation, permanently breaking the server).
    expect(() =>
      inventory.updateServer(created.id, snapshotToInput(created), {
        clearPassword: true,
      }),
    ).toThrow(MeridianError);
    expect(env.secrets.has(secretRef)).toBe(true);
    expect(env.secrets.get(secretRef)).toBe("s3cret-pw");
    expect(inventory.listServers().find((s) => s.id === created.id)?.hasPassword).toBe(
      true,
    );

    // re-create credential, then delete server
    inventory.updateServer(
      created.id,
      snapshotToInput(created, { password: "again" } as Partial<ServerInput>),
    );
    expect(env.secrets.has(secretRef)).toBe(true);

    // add a tunnel + a jump reference + group membership to verify cleanup
    env.store.update((draft) => {
      const tunnel: Tunnel = {
        id: "t1",
        name: "t",
        serverId: created.id,
        type: "local",
        bindHost: "127.0.0.1",
        localPort: 8080,
        remoteHost: "127.0.0.1",
        remotePort: 80,
        autoStart: false,
        createdAt: "t",
        updatedAt: "t",
      };
      draft.tunnels.push(tunnel);
      draft.groups.push({
        id: "g1",
        name: "g",
        color: "#000000",
        createdAt: "t",
        updatedAt: "t",
      });
    });
    // a second server referencing created as jump host
    const jumper = inventory.createServer(
      baseInput({
        authType: "key",
        name: "jumper",
        keyId: createdKey(inventory),
        jumpServerId: created.id,
      }),
    );
    // give created membership in g1
    inventory.updateServer(created.id, snapshotToInput(created, { groupIds: ["g1"] }));

    const result = inventory.deleteServer(created.id);
    expect(result.deleted).toBe(true);
    expect(env.secrets.has(secretRef)).toBe(false);
    expect(env.secrets.has(`srvkeypass:${created.id}`)).toBe(false);
    expect(
      env.store.data.tunnels.find((t) => t.serverId === created.id),
    ).toBeUndefined();
    expect(env.store.data.servers.find((s) => s.id === created.id)).toBeUndefined();
    // jump reference cleared in other servers
    const other = env.store.data.servers.find((s) => s.id === jumper.id);
    expect(other?.jumpServerId).toBeUndefined();
  }, 30_000);
});

function removeFromAuthorizedKeys(publicKey: string): void {
  const path = fixtureAuthorizedKeysPath();
  const blob = publicKey.split(/\s+/)[1];
  if (!blob) return;
  const kept = readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => !line.includes(blob));
  writeFileSync(path, kept.join("\n"));
}

function createdKey(_inventory: InventoryService): string {
  // create a key to satisfy key-auth validation for the jumper server
  const keyService = new KeyService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: () => {},
  });
  const meta = keyService.generate({ name: "jumper-key", algorithm: "ed25519" });
  return meta.id;
}

/* -------------------------------------------------------------------------- */
/* Key install                                                                 */
/* -------------------------------------------------------------------------- */

describe("key install onto real sshd", () => {
  it("generate key → install → second server connects with generated key", async () => {
    env = createTestEnv();
    const { inventory, keys, connectionManager } = makeServices(env);

    const imported = keys.import({
      name: "fixture",
      privateKey: readFixturePrivateKey(),
    });
    const server1 = inventory.createServer(
      baseInput({ keyId: imported.id, name: "s1" }),
    );

    // accept host key
    const probe = await inventory.probeServer({
      ...snapshotToInput(server1),
      serverId: server1.id,
    });
    expect(probe.hostKey).not.toBeNull();
    env.store.update((draft) => {
      draft.knownHosts = acceptHostKey(draft, probe.hostKey!, false);
    });

    // generate a NEW key
    const generated = keys.generate({
      name: "generated",
      algorithm: "ed25519",
      comment: "meridian-test",
    });
    expect(generated.hasPassphrase).toBe(false);

    // install it onto server1 using server1's (imported-key) connection
    const installResult = await keys.install(generated.id, server1.id);
    expect(installResult.installed).toBe(true);
    expect(installResult.path.length).toBeGreaterThan(0);

    // second install reports alreadyPresent
    const again = await keys.install(generated.id, server1.id);
    expect(again.alreadyPresent).toBe(true);
    expect(again.installed).toBe(true);

    // create second server using the generated key
    const server2 = inventory.createServer(
      baseInput({ keyId: generated.id, name: "s2" }),
    );
    const result = await connectionManager.exec(server2.id, "printf SECOND_OK", {
      timeoutMs: 8000,
    });
    expect(result.stdout).toBe("SECOND_OK");
    // Don't leave the throwaway key in the developer's real authorized_keys.
    removeFromAuthorizedKeys(generated.publicKey);

    await connectionManager.closeAll();
  }, 30_000);
});

/* -------------------------------------------------------------------------- */
/* Transport edge cases                                                        */
/* -------------------------------------------------------------------------- */

describe("transport edge cases", () => {
  it("direct connection works; wrong port → NETWORK/TIMEOUT; wrong key → AUTH_FAILED", async () => {
    env = createTestEnv();
    const { inventory, keys } = makeServices(env);
    const imported = keys.import({
      name: "fixture",
      privateKey: readFixturePrivateKey(),
    });

    // accept host key for the good port
    const good = inventory.createServer(
      baseInput({ keyId: imported.id, name: "good" }),
    );
    const probe = await inventory.probeServer({
      ...snapshotToInput(good),
      serverId: good.id,
    });
    expect(probe.hostKey).not.toBeNull();
    env.store.update((draft) => {
      draft.knownHosts = acceptHostKey(draft, probe.hostKey!, false);
    });

    // direct
    const ok = await inventory.probeServer({
      ...snapshotToInput(good),
      serverId: good.id,
    });
    expect(ok.authenticated).toBe(true);

    // wrong port → NETWORK or TIMEOUT, not authenticated
    const wrongPort = await inventory.probeServer({
      ...snapshotToInput(good),
      port: SSHD_PORT + 1,
      serverId: good.id,
    });
    expect(wrongPort.authenticated).toBe(false);
    expect(wrongPort.reachable).toBe(false);
    expect(["NETWORK", "TIMEOUT"]).toContain(wrongPort.error?.code);

    // wrong key → AUTH_FAILED
    const stranger = generateKeyPair("ed25519", "stranger");
    const strangerKey = keys.import({
      name: "stranger",
      privateKey: stranger.privateKey,
    });
    const wrongKey = await inventory.probeServer({
      ...snapshotToInput(good),
      keyId: strangerKey.id,
      serverId: good.id,
    });
    expect(wrongKey.authenticated).toBe(false);
    expect(wrongKey.error?.code).toBe("AUTH_FAILED");
  }, 30_000);

  it("shell/sftp/forwardOut wrappers resolve; forwardOut error rejects (no hang)", async () => {
    env = createTestEnv();
    const { inventory, keys, connectionManager } = makeServices(env);
    const imported = keys.import({
      name: "fixture",
      privateKey: readFixturePrivateKey(),
    });
    const server = inventory.createServer(
      baseInput({ keyId: imported.id, name: "wrap" }),
    );
    const probe = await inventory.probeServer({
      ...snapshotToInput(server),
      serverId: server.id,
    });
    env.store.update((draft) => {
      draft.knownHosts = acceptHostKey(draft, probe.hostKey!, false);
    });

    const lease = await connectionManager.acquire(server.id);
    const conn = lease.connection;
    try {
      const sftp = await conn.openSftp();
      lease.markChannelOpen();
      const entries = await new Promise<unknown>((resolve, reject) =>
        sftp.readdir("/", (err, list) => (err ? reject(err) : resolve(list))),
      );
      expect(Array.isArray(entries)).toBe(true);
      sftp.end();

      const stream = await conn.openShell({ cols: 80, rows: 24 });
      lease.markChannelOpen();
      const got = new Promise<string>((resolve) => {
        let buf = "";
        stream.on("data", (d: Buffer) => {
          buf += d.toString();
          if (buf.includes("WRAP_OK")) resolve(buf);
        });
      });
      stream.write("printf WRAP_OK\n");
      const out = await Promise.race([
        got,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error("shell timeout")), 8000),
        ),
      ]);
      expect(out).toContain("WRAP_OK");
      stream.end();

      // Regression: an error callback must reject, not hang forever
      // (settled was set before rejectOnce, making it a no-op).
      await expect(conn.forwardOut(SSHD_HOST, 1)).rejects.toBeInstanceOf(MeridianError);
    } finally {
      lease.release();
    }
  }, 30_000);

  it("new-server probe with encrypted imported key authenticates via keypass fallback", async () => {
    env = createTestEnv();
    const { inventory, keys } = makeServices(env);

    // Encrypted key whose passphrase lives ONLY in KeyService
    // (`keypass:<id>`), never as a server-level srvkeypass ref. Probe must
    // not invent an empty srvkeypass ref that blocks the fallback.
    const pair = generateKeyPair("ed25519", "probe-enc", "probe-pass");
    const imported = keys.import({
      name: "enc",
      privateKey: pair.privateKey,
      passphrase: "probe-pass",
    });
    expect(imported.hasPassphrase).toBe(true);
    const akPath = fixtureAuthorizedKeysPath();
    if (!readFileSync(akPath, "utf8").includes(pair.publicKey.split(/\s+/)[1]!)) {
      const existing = readFileSync(akPath, "utf8");
      const sep = existing.length === 0 || existing.endsWith("\n") ? "" : "\n";
      appendFileSync(akPath, `${sep}${pair.publicKey}\n`);
    }

    // Learn + accept host key first (via any probe), then probe as a
    // brand-new server (no serverId, nothing persisted).
    const learn = await inventory.probeServer(
      baseInput({ keyId: imported.id, name: "learn" }),
    );
    expect(learn.hostKey).not.toBeNull();
    env.store.update((draft) => {
      draft.knownHosts = acceptHostKey(draft, learn.hostKey!, false);
    });
    const probed = await inventory.probeServer(
      baseInput({ keyId: imported.id, name: "fresh" }),
    );
    expect(probed.authenticated).toBe(true);
    expect(probed.hostKeyTrusted).toBe(true);
    expect(env.store.data.servers).toHaveLength(0); // probe persists nothing
    removeFromAuthorizedKeys(pair.publicKey);
  }, 30_000);

  it("connection manager remains usable after closeAll (backup-import path)", async () => {
    env = createTestEnv();
    const { inventory, keys, connectionManager } = makeServices(env);
    const imported = keys.import({
      name: "fixture",
      privateKey: readFixturePrivateKey(),
    });
    const server = inventory.createServer(
      baseInput({ keyId: imported.id, name: "reuse" }),
    );
    const probe = await inventory.probeServer({
      ...snapshotToInput(server),
      serverId: server.id,
    });
    env.store.update((draft) => {
      draft.knownHosts = acceptHostKey(draft, probe.hostKey!, false);
    });
    const first = await connectionManager.exec(server.id, "printf ONE");
    expect(first.stdout).toBe("ONE");
    await connectionManager.closeAll();
    // Regression: closeAll used for backup import must not permanently
    // close the manager (acquire rejected with CANCELLED afterwards).
    const second = await connectionManager.exec(server.id, "printf TWO");
    expect(second.stdout).toBe("TWO");
  }, 30_000);
});
