import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PersistedState } from "../../src/shared/types";
import { JsonStore } from "../../src/main/store/store";
import { SecretStore } from "../../src/main/store/secrets";
import { createDefaultState } from "../../src/main/store/defaults";
import {
  ProxyService,
  proxyPasswordSecretRef,
  toProxySnapshot,
} from "../../src/main/services/proxies";
import { InventoryService } from "../../src/main/services/inventory";
import { deriveAuditFields } from "../../src/main/audit/descriptors";
import { IPC } from "../../src/shared/ipc";
import {
  EncryptedBackupService,
  buildBackupPayload,
  countBackupPayload,
} from "../../src/main/backup/encrypted";

const dirs: string[] = [];
let store: JsonStore<PersistedState>;
let secrets: SecretStore;
let proxies: ProxyService;
const events: unknown[] = [];

const noopLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "meridian-proxies-"));
  dirs.push(dir);
  store = new JsonStore<PersistedState>({
    filePath: join(dir, "config.json"),
    defaults: createDefaultState(),
    debounceMs: 0,
  });
  store.load();
  secrets = new SecretStore({
    dir,
    testMode: true,
    testMasterKey: randomBytes(32).toString("base64"),
  });
  secrets.init();
  events.length = 0;
  proxies = new ProxyService({
    store,
    secrets,
    emit: (event) => events.push(event),
  });
});

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ProxyService validation", () => {
  it("rejects empty and over-long names", () => {
    expect(() => proxies.save({ name: "  ", host: "127.0.0.1", port: 1080 })).toThrow(
      /1 and 64/,
    );
    expect(() =>
      proxies.save({ name: "x".repeat(65), host: "127.0.0.1", port: 1080 }),
    ).toThrow(/1 and 64/);
  });

  it("rejects bad host and port", () => {
    expect(() => proxies.save({ name: "p", host: "bad host", port: 1080 })).toThrow(
      /host/i,
    );
    expect(() => proxies.save({ name: "p", host: "127.0.0.1", port: 0 })).toThrow(
      /port/i,
    );
    expect(() => proxies.save({ name: "p", host: "127.0.0.1", port: 70000 })).toThrow(
      /port/i,
    );
  });

  it("rejects key auth for SOCKS5 proxies", () => {
    expect(() =>
      proxies.save({
        name: "p",
        host: "127.0.0.1",
        port: 1080,
        authType: "key",
        username: "alice",
      }),
    ).toThrow(/not supported for SOCKS5/i);
  });

  it("rejects a password without a username", () => {
    expect(() =>
      proxies.save({
        name: "p",
        host: "127.0.0.1",
        port: 1080,
        password: "secret",
      }),
    ).toThrow(/username is required/i);
  });

  it("enforces unique names case-insensitively", () => {
    proxies.save({ name: "Office", host: "127.0.0.1", port: 1080 });
    expect(() =>
      proxies.save({ name: "office", host: "127.0.0.1", port: 1081 }),
    ).toThrow(/already exists/);
  });

  it("throws NOT_FOUND when updating a missing profile", () => {
    expect(() =>
      proxies.save({ name: "p", host: "127.0.0.1", port: 1080 }, "missing"),
    ).toThrow(/not found/);
  });
});

describe("ProxyService password handling", () => {
  it("stores the password in the secret store; snapshots carry hasPassword only", () => {
    const saved = proxies.save({
      name: "auth",
      host: "127.0.0.1",
      port: 1080,
      username: "alice",
      password: "s3cret-value",
    });
    expect(saved.hasPassword).toBe(true);
    expect(saved).not.toHaveProperty("passwordRef");
    expect(JSON.stringify(saved)).not.toContain("s3cret-value");
    expect(JSON.stringify(saved)).not.toContain("proxypass:");
    expect(secrets.get(proxyPasswordSecretRef(saved.id))).toBe("s3cret-value");
    expect(store.data.proxyProfiles[0]?.passwordRef).toBe(
      proxyPasswordSecretRef(saved.id),
    );
  });

  it("keeps the stored password when saving without a new one", () => {
    const saved = proxies.save({
      name: "auth",
      host: "127.0.0.1",
      port: 1080,
      username: "alice",
      password: "first",
    });
    const updated = proxies.save(
      { name: "renamed", host: "127.0.0.2", port: 1081, username: "alice" },
      saved.id,
    );
    expect(updated.hasPassword).toBe(true);
    expect(secrets.get(proxyPasswordSecretRef(saved.id))).toBe("first");
  });

  it("replaces the password when a new one is sent", () => {
    const saved = proxies.save({
      name: "auth",
      host: "127.0.0.1",
      port: 1080,
      username: "alice",
      password: "first",
    });
    proxies.save(
      {
        name: "auth",
        host: "127.0.0.1",
        port: 1080,
        username: "alice",
        password: "second",
      },
      saved.id,
    );
    expect(secrets.get(proxyPasswordSecretRef(saved.id))).toBe("second");
  });

  it("clears the password on explicit clear", () => {
    const saved = proxies.save({
      name: "auth",
      host: "127.0.0.1",
      port: 1080,
      username: "alice",
      password: "first",
    });
    const updated = proxies.save(
      { name: "auth", host: "127.0.0.1", port: 1080, username: "alice" },
      saved.id,
      { clearPassword: true },
    );
    expect(updated.hasPassword).toBe(false);
    expect(secrets.get(proxyPasswordSecretRef(saved.id))).toBeNull();
  });

  it("clearing the username while keeping a password is refused", () => {
    const saved = proxies.save({
      name: "auth",
      host: "127.0.0.1",
      port: 1080,
      username: "alice",
      password: "first",
    });
    expect(() =>
      proxies.save(
        { name: "auth", host: "127.0.0.1", port: 1080, username: "" },
        saved.id,
      ),
    ).toThrow(/username is required/i);
  });

  it("emits proxies:changed with redacted snapshots", () => {
    proxies.save({
      name: "auth",
      host: "127.0.0.1",
      port: 1080,
      username: "alice",
      password: "first",
    });
    const changed = events.filter(
      (e) => (e as { type?: string }).type === "proxies:changed",
    ) as { proxies: unknown }[];
    expect(changed.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(changed)).not.toContain("first");
    expect(JSON.stringify(changed)).not.toContain("passwordRef");
  });
});

describe("ProxyService delete", () => {
  it("deletes an unused profile and its secret", () => {
    const saved = proxies.save({
      name: "auth",
      host: "127.0.0.1",
      port: 1080,
      username: "alice",
      password: "first",
    });
    proxies.remove(saved.id);
    expect(proxies.list()).toEqual([]);
    expect(secrets.get(proxyPasswordSecretRef(saved.id))).toBeNull();
  });

  it("refuses to delete a profile in use, naming the servers", () => {
    const proxy = proxies.save({ name: "office", host: "127.0.0.1", port: 1080 });
    const inventory = new InventoryService({
      store,
      secrets,
      logger: noopLogger,
      emit: () => undefined,
    });
    const server = inventory.createServer({
      name: "Via proxy",
      host: "127.0.0.1",
      port: 2222,
      username: "tester",
      authType: "password",
      password: "server-secret",
      groupIds: [],
      tags: [],
      notes: "",
      terminalType: "ssh",
      proxyId: proxy.id,
      sftpDefaultDir: "/",
      metricsEnabled: false,
      containersEnabled: false,
      containerRuntime: "docker",
      agentForwarding: false,
      keepaliveSeconds: 30,
      hiddenDisks: [],
    });
    expect(server.proxyId).toBe(proxy.id);

    let thrown: unknown;
    try {
      proxies.remove(proxy.id);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: "CONFLICT" });
    expect((thrown as Error).message).toContain("Via proxy");
    expect((thrown as Error).message).toContain("Clear the proxy");
    // details carry the using servers for programmatic callers
    expect(
      (thrown as { details?: { servers?: { name: string }[] } }).details?.servers,
    ).toEqual([{ id: server.id, name: "Via proxy" }]);
    expect(proxies.list().map((p) => p.id)).toEqual([proxy.id]);
  });
});

describe("toProxySnapshot", () => {
  it("never exposes the secret reference", () => {
    const snapshot = toProxySnapshot({
      id: "p1",
      name: "n",
      host: "127.0.0.1",
      port: 1080,
      authType: "password",
      username: "alice",
      passwordRef: "proxypass:p1",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(snapshot.hasPassword).toBe(true);
    expect(snapshot).not.toHaveProperty("passwordRef");
  });
});

describe("proxy audit descriptors", () => {
  it("never include the proxy password", () => {
    const fields = deriveAuditFields(
      IPC.proxiesSave,
      {
        input: {
          name: "office",
          host: "127.0.0.1",
          port: 1080,
          username: "alice",
          password: "sentinel-password-value",
        },
      },
      {},
    );
    expect(fields?.action).toBe("proxy.save");
    expect(JSON.stringify(fields)).toContain("office");
    expect(JSON.stringify(fields)).not.toContain("sentinel-password-value");
  });
});

describe("encrypted backup includes proxies", () => {
  it("builds a payload with proxy profiles and their password secrets", () => {
    const saved = proxies.save({
      name: "auth",
      host: "127.0.0.1",
      port: 1080,
      username: "alice",
      password: "backup-secret",
    });
    const payload = buildBackupPayload(store.data, secrets);
    expect(payload.data.proxyProfiles).toHaveLength(1);
    expect(payload.data.proxyProfiles?.[0]).toMatchObject({
      id: saved.id,
      name: "auth",
    });
    expect(payload.secrets[proxyPasswordSecretRef(saved.id)]).toBe("backup-secret");
    expect(countBackupPayload(payload).proxyProfiles).toBe(1);
  });

  it("restores proxy profiles and password secrets from an encrypted backup", async () => {
    const saved = proxies.save({
      name: "auth",
      host: "127.0.0.1",
      port: 1080,
      username: "alice",
      password: "backup-secret",
    });
    const service = new EncryptedBackupService({
      store,
      secrets,
      version: "0.1.0",
    });
    const { text, counts } = service.exportToText("backup-passphrase-1");
    expect(counts.proxyProfiles).toBe(1);

    // Fresh destination env.
    const dir2 = mkdtempSync(join(tmpdir(), "meridian-proxies-restore-"));
    dirs.push(dir2);
    const store2 = new JsonStore<PersistedState>({
      filePath: join(dir2, "config.json"),
      defaults: createDefaultState(),
      debounceMs: 0,
    });
    store2.load();
    const secrets2 = new SecretStore({
      dir: dir2,
      testMode: true,
      testMasterKey: randomBytes(32).toString("base64"),
    });
    secrets2.init();
    const restoreService = new EncryptedBackupService({
      store: store2,
      secrets: secrets2,
      version: "0.1.0",
    });
    const inspected = restoreService.inspect(text, "backup-passphrase-1");
    expect(inspected.counts.proxyProfiles).toBe(1);
    const result = await restoreService.restore(inspected.token, "replace");
    expect(result.imported.proxyProfiles).toBe(1);
    expect(store2.data.proxyProfiles).toHaveLength(1);
    expect(store2.data.proxyProfiles[0]?.id).toBe(saved.id);
    expect(secrets2.get(proxyPasswordSecretRef(saved.id))).toBe("backup-secret");
  });
});
