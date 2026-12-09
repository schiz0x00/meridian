import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { IpcMainInvokeEvent } from "electron";
import type { ServerInput } from "../../src/shared/schemas";
import type { IpcResult } from "../../src/shared/ipc";
import { InventoryService } from "../../src/main/services/inventory";
import { KeyService } from "../../src/main/services/keys";
import { ConnectionManager } from "../../src/main/ssh/connection-manager";
import { acceptHostKey } from "../../src/main/ssh/host-keys";
import { EncryptedBackupService } from "../../src/main/backup/encrypted";
import { LockService } from "../../src/main/lock/lock-service";
import { AuditLog } from "../../src/main/audit/audit-log";
import {
  registerHandler,
  setActiveAuditLog,
  setActiveLockService,
  type IpcContext,
} from "../../src/main/ipc/index";
import { registerLockIpc } from "../../src/main/ipc/lock";
import type { Logger } from "../../src/main/logger";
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
 * Minimal fake `ipcMain` (no IPC test harness exists in this repo): captures
 * the handlers `registerHandler` attaches so tests can drive the real IPC
 * path — sender validation, zod parsing, central lock gate, audit hook and
 * envelope — without Electron.
 */
const hoisted = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>(),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (
      channel: string,
      fn: (event: unknown, payload: unknown) => Promise<unknown>,
    ) => {
      hoisted.handlers.set(channel, fn);
    },
  },
  BrowserWindow: class {
    static getAllWindows(): unknown[] {
      return [];
    }
  },
  Notification: class {
    static isSupported(): boolean {
      return false;
    }
    show(): void {}
  },
  app: {
    quit(): void {},
    isPackaged: false,
    getPath(): string {
      return "/tmp";
    },
  },
  dialog: {
    showOpenDialog: async () => ({ canceled: true, filePaths: [] as string[] }),
    showSaveDialog: async () => ({
      canceled: true,
      filePath: undefined as string | undefined,
    }),
  },
  shell: {
    openExternal: async () => undefined,
    showItemInFolder: () => undefined,
  },
  powerMonitor: {
    on: () => undefined,
    removeListener: () => undefined,
  },
  nativeTheme: { shouldUseDarkColors: true },
  screen: {
    getAllDisplays: () => [],
    getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
  },
  safeStorage: { isEncryptionAvailable: () => false },
}));

/* -------------------------------------------------------------------------- */

const BACKUP_PASSPHRASE = "integration-backup-passphrase";
const KEY_PASSPHRASE = "integration-key-passphrase-sentinel";
const PASSWORD_SENTINEL = "integration-password-sentinel";
const API_KEY_SENTINEL = "integration-api-key-sentinel";
const SNIPPET_SENTINEL = "echo integration-snippet-sentinel";
const suffix = randomBytes(3).toString("hex");

let env1: TestEnv;
let env2: TestEnv;
let cm1: ConnectionManager;
let cm2: ConnectionManager | undefined;
let backupFile: string;
let restoredServerId = "";
let generatedKeyName = "";

function baseInput(overrides: Partial<ServerInput> = {}): ServerInput {
  return {
    name: "security-fixture",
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

function findServerNameSentinel(): string {
  return `security-server-${suffix}`;
}

beforeAll(async () => {
  await ensureSshd();
  env1 = createTestEnv();
  cm1 = new ConnectionManager({
    store: env1.store,
    secrets: env1.secrets,
    logger: noopLogger,
    connectTimeoutMs: 4000,
    idleMs: 60_000,
  });
  const inventory = new InventoryService({
    store: env1.store,
    secrets: env1.secrets,
    logger: noopLogger,
    emit: () => {},
    connectionManager: cm1,
    connectTimeoutMs: 4000,
  });
  const keys = new KeyService({
    store: env1.store,
    secrets: env1.secrets,
    logger: noopLogger,
    emit: () => {},
    connectionManager: cm1,
  });

  // Bootstrap: imported fixture key -> server -> accept host key -> install
  // a passphrase-protected generated key (the "imported key with passphrase"
  // of the brief, generated because ssh2 cannot re-encrypt the fixture key).
  const imported = keys.import({
    name: `fixture-import-${suffix}`,
    privateKey: readFixturePrivateKey(),
  });
  const fixtureServer = inventory.createServer(
    baseInput({ keyId: imported.id, name: `security-bootstrap-${suffix}` }),
  );
  const probe = await inventory.probeServer({
    ...baseInput({ keyId: imported.id, name: "security-bootstrap" }),
    serverId: fixtureServer.id,
  });
  expect(probe.hostKey).not.toBeNull();
  env1.store.update((draft) => {
    draft.knownHosts = acceptHostKey(draft, probe.hostKey!, false);
  });

  generatedKeyName = `passphrase-key-${suffix}`;
  const generated = keys.generate({
    name: generatedKeyName,
    algorithm: "ed25519",
    passphrase: KEY_PASSPHRASE,
  });
  const install = await keys.install(generated.id, fixtureServer.id);
  expect(install.installed).toBe(true);

  // The server that will be restored and driven end-to-end.
  const mainName = findServerNameSentinel();
  const mainServer = inventory.createServer(
    baseInput({ keyId: generated.id, name: mainName }),
  );
  restoredServerId = mainServer.id;

  // A password-auth server (sentinel secret must never appear in the file).
  inventory.createServer(
    baseInput({
      authType: "password",
      keyId: undefined,
      name: `security-password-${suffix}`,
      password: PASSWORD_SENTINEL,
    }),
  );

  const now = new Date().toISOString();
  env1.secrets.set("prov-sec-sentinel", API_KEY_SENTINEL);
  env1.store.update((draft) => {
    draft.tunnels.push({
      id: randomUUID(),
      name: `security-tunnel-${suffix}`,
      serverId: restoredServerId,
      type: "local",
      bindHost: "127.0.0.1",
      localPort: 18080,
      remoteHost: "127.0.0.1",
      remotePort: 22,
      autoStart: false,
      createdAt: now,
      updatedAt: now,
    });
    draft.snippets.push({
      id: randomUUID(),
      name: `security-snippet-${suffix}`,
      command: SNIPPET_SENTINEL,
      description: "",
      tags: [],
      createdAt: now,
      updatedAt: now,
    });
    draft.alertRules.push({
      id: randomUUID(),
      name: `security-rule-${suffix}`,
      metric: "cpu",
      operator: "gt",
      threshold: 90,
      durationSeconds: 0,
      scope: "all",
      severity: "warning",
      cooldownSeconds: 0,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });
    draft.assistant.providers.push({
      id: randomUUID(),
      name: `security-provider-${suffix}`,
      kind: "openai",
      baseUrl: "https://example.invalid/v1",
      model: "test-model",
      apiKeyRef: "prov-sec-sentinel",
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });
  });
  env1.store.flush();

  // Export encrypted and write the file inside the temp dir with mode 0600.
  const service1 = new EncryptedBackupService({
    store: env1.store,
    secrets: env1.secrets,
    version: "0.1.0",
  });
  const { text, counts } = service1.exportToText(BACKUP_PASSPHRASE);
  expect(counts.servers).toBe(3); // bootstrap + restored + password servers
  expect(counts.keys).toBe(2);
  expect(counts.tunnels).toBe(1);
  expect(counts.snippets).toBe(1);
  expect(counts.alertRules).toBe(1);
  expect(counts.providers).toBe(1);
  backupFile = join(env1.dir, "backup.mbak");
  writeFileSync(backupFile, text, { mode: 0o600 });
}, 180_000);

afterAll(async () => {
  await cm2?.shutdown().catch(() => undefined);
  await cm1?.shutdown().catch(() => undefined);
  setActiveLockService(null);
  setActiveAuditLog(null);
  env2?.cleanup();
  env1?.cleanup();
}, 60_000);

describe("encrypted backup against local sshd", () => {
  it("the file contains no secret values or names in plaintext and has mode 0600", () => {
    const bytes = readFileSync(backupFile);
    const text = bytes.toString("utf8");
    for (const sentinel of [
      PASSWORD_SENTINEL,
      KEY_PASSPHRASE,
      API_KEY_SENTINEL,
      SNIPPET_SENTINEL,
      findServerNameSentinel(),
      generatedKeyName,
      "PRIVATE KEY",
    ]) {
      expect(text).not.toContain(sentinel);
    }
    // The fixture private key body must also be encrypted away.
    const fixtureKey = readFixturePrivateKey();
    const bodyLine = fixtureKey
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 40 && !l.startsWith("-----"));
    if (bodyLine) expect(text).not.toContain(bodyLine.slice(0, 40));
    expect(statSync(backupFile).mode & 0o777).toBe(0o600);
  });

  it("wrong passphrase is AUTH_FAILED with the shared message", () => {
    const service = new EncryptedBackupService({
      store: env1.store,
      secrets: env1.secrets,
      version: "0.1.0",
    });
    const text = readFileSync(backupFile, "utf8");
    expect(() => service.inspect(text, "not-the-passphrase")).toThrowError(
      expect.objectContaining({
        code: "AUTH_FAILED",
        message: "Wrong passphrase or damaged backup file",
      }),
    );
  });

  it("restores with replace into a fresh store/secret store (different master key) and execs over SSH", async () => {
    env2 = createTestEnv(); // different random master key than env1
    const service2 = new EncryptedBackupService({
      store: env2.store,
      secrets: env2.secrets,
      version: "0.1.0",
    });
    const text = readFileSync(backupFile, "utf8");
    const inspected = service2.inspect(text, BACKUP_PASSPHRASE);
    expect(inspected.counts?.servers).toBe(3);
    const restored = await service2.restore(inspected.token!, "replace");
    expect(restored.imported.servers).toBe(3);
    expect(restored.imported.keys).toBe(2);

    cm2 = new ConnectionManager({
      store: env2.store,
      secrets: env2.secrets,
      logger: noopLogger,
      connectTimeoutMs: 4000,
      idleMs: 60_000,
    });
    // Real exec against the fixture sshd using the restored passphrase key.
    // (Known-hosts came with the backup, so no re-accept is needed.)
    const result = await cm2.exec(restoredServerId, "echo restored-backup-ok", {
      timeoutMs: 15_000,
      maxBytes: 64 * 1024,
    });
    expect(result.stdout).toContain("restored-backup-ok");
    expect(result.code).toBe(0);
  }, 60_000);

  it("merge into the original store reports everything skipped", async () => {
    const service1 = new EncryptedBackupService({
      store: env1.store,
      secrets: env1.secrets,
      version: "0.1.0",
    });
    const text = readFileSync(backupFile, "utf8");
    const inspected = service1.inspect(text, BACKUP_PASSPHRASE);
    const merged = await service1.restore(inspected.token!, "merge");
    expect(merged.imported.servers).toBe(0);
    expect(merged.skipped.servers).toBe(3);
    expect(merged.imported.keys).toBe(0);
    expect(merged.skipped.keys).toBe(2);
    expect(env1.store.data.servers).toHaveLength(3);
  }, 60_000);
});

describe("app lock through the real IPC path (fake ipcMain)", () => {
  function fakeEvent(): IpcMainInvokeEvent {
    return {
      senderFrame: { url: "file:///index.html" },
    } as unknown as IpcMainInvokeEvent;
  }

  async function call<T>(channel: string, payload: unknown): Promise<IpcResult<T>> {
    const handler = hoisted.handlers.get(channel);
    if (!handler) throw new Error(`no handler registered for ${channel}`);
    return (await handler(fakeEvent(), payload)) as IpcResult<T>;
  }

  it("rejects non-allow-listed channels with LOCKED while locked and works after unlock", async () => {
    const lockEnv = createTestEnv();
    try {
      const lockFile = join(lockEnv.dir, "lock.json");
      const getSettings = () => lockEnv.store.data.settings.security;
      const lock = new LockService({
        filePath: lockFile,
        getSecuritySettings: getSettings,
      });
      lock.setPasscode({ next: "ipc-lock-pass-1" });

      // Simulate an app restart: a fresh instance loads locked.
      const restarted = new LockService({
        filePath: lockFile,
        getSecuritySettings: getSettings,
      });
      expect(restarted.isLocked()).toBe(true);

      const ctx: IpcContext = {
        store: lockEnv.store,
        secrets: lockEnv.secrets,
        logger: noopLogger as unknown as Logger,
        paths: {
          userData: lockEnv.dir,
          logsDir: lockEnv.dir,
          backupsDir: lockEnv.dir,
          storeFile: join(lockEnv.dir, "config.json"),
          windowStateFile: join(lockEnv.dir, "window-state.json"),
          secretsFile: join(lockEnv.dir, "secrets.enc"),
          masterKeyFile: join(lockEnv.dir, "master.key"),
          keyMetaFile: join(lockEnv.dir, "key-meta.json"),
          logFile: join(lockEnv.dir, "app.log"),
          lockFile,
          auditLogFile: join(lockEnv.dir, "audit.log"),
        },
        version: "0.1.0",
        lockService: restarted,
        auditLog: new AuditLog({ filePath: join(lockEnv.dir, "audit.log") }),
      };
      setActiveLockService(restarted);
      setActiveAuditLog(ctx.auditLog!);

      // A normal channel and an audited channel, plus the lock channels.
      registerHandler("servers:list", z.void(), () => ["srv-a"], {});
      registerHandler(
        "servers:create",
        z.object({ name: z.string() }),
        ({ name }) => ({ name }),
        {},
      );
      registerLockIpc(ctx);

      const lockedList = await call("servers:list", undefined);
      expect(lockedList).toMatchObject({
        ok: false,
        error: { code: "LOCKED" },
      });
      const lockedCreate = await call("servers:create", { name: "x" });
      expect(lockedCreate.ok).toBe(false);
      if (!lockedCreate.ok) expect(lockedCreate.error.code).toBe("LOCKED");

      // Lock status is allow-listed and reveals no passcode material.
      const status = await call("lock:status", undefined);
      expect(status).toMatchObject({
        ok: true,
        data: { enabled: true, locked: true },
      });

      // Wrong unlock fails softly; correct unlock opens the gate.
      const wrong = await call("lock:unlock", { passcode: "wrong-pass-1" });
      expect(wrong).toMatchObject({ ok: true, data: { ok: false } });
      const right = await call("lock:unlock", { passcode: "ipc-lock-pass-1" });
      expect(right).toMatchObject({ ok: true, data: { ok: true } });
      expect(restarted.isLocked()).toBe(false);

      const afterUnlock = await call("servers:list", undefined);
      expect(afterUnlock).toMatchObject({ ok: true, data: ["srv-a"] });

      // The successful servers:create call was audited centrally.
      const created = await call("servers:create", { name: "audited-server" });
      expect(created.ok).toBe(true);
      const auditText = readFileSync(join(lockEnv.dir, "audit.log"), "utf8");
      expect(auditText).toContain("server.create");
      expect(auditText).toContain("audited-server");
      expect(auditText).not.toContain("ipc-lock-pass-1");
      expect(auditText).not.toContain("wrong-pass-1");

      restarted.dispose();
    } finally {
      setActiveLockService(null);
      setActiveAuditLog(null);
      lockEnv.cleanup();
    }
  }, 60_000);
});
