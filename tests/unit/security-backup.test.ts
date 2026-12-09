import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MeridianError } from "../../src/shared/ipc";
import type { PersistedState } from "../../src/shared/types";
import { JsonStore } from "../../src/main/store/store";
import { SecretStore } from "../../src/main/store/secrets";
import { createDefaultState } from "../../src/main/store/defaults";
import {
  buildBackupPayload,
  AUTH_FAILED_MESSAGE,
  EncryptedBackupService,
  decryptBackupText,
  encryptBackupText,
} from "../../src/main/backup/encrypted";
import { MAX_ENCRYPTED_BACKUP_BYTES } from "../../src/shared/constants";

const PASSPHRASE = "backup-passphrase-1";
const dirs: string[] = [];

function makeEnv(): {
  dir: string;
  store: JsonStore<PersistedState>;
  secrets: SecretStore;
} {
  const dir = mkdtempSync(join(tmpdir(), "meridian-backup-"));
  dirs.push(dir);
  const store = new JsonStore<PersistedState>({
    filePath: join(dir, "config.json"),
    defaults: createDefaultState(),
    debounceMs: 0,
  });
  store.load();
  const secrets = new SecretStore({
    dir,
    testMode: true,
    testMasterKey: randomBytes(32).toString("base64"),
  });
  secrets.init();
  return { dir, store, secrets };
}

function seed(env: ReturnType<typeof makeEnv>): {
  serverId: string;
  keyId: string;
} {
  const now = new Date().toISOString();
  const keyId = "key-1";
  const serverId = "srv-1";
  env.secrets.set("srvpass:srv-1", "server-password-sentinel");
  env.secrets.set("key:key-1", "PRIVATE-KEY-SENTINEL");
  env.secrets.set("keypass:key-1", "key-passphrase-sentinel");
  env.secrets.set("prov:1", "api-key-sentinel");
  env.store.update((draft) => {
    draft.keys.push({
      id: keyId,
      name: "seed-key-name",
      algorithm: "ed25519",
      publicKey: "ssh-ed25519 AAAA",
      fingerprint: "SHA256:abc",
      comment: "",
      hasPassphrase: true,
      createdAt: now,
      updatedAt: now,
    });
    draft.servers.push({
      id: serverId,
      name: "seed-server-name",
      host: "127.0.0.1",
      port: 2222,
      username: "someone",
      authType: "key",
      keyId,
      passwordRef: "srvpass:srv-1",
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
      createdAt: now,
      updatedAt: now,
    });
    draft.snippets.push({
      id: "snip-1",
      name: "seed-snippet",
      command: "echo snippet-command-sentinel",
      description: "",
      tags: [],
      createdAt: now,
      updatedAt: now,
    });
    draft.assistant.providers.push({
      id: "prov-1",
      name: "seed-provider",
      kind: "openai",
      baseUrl: "https://example.invalid/v1",
      model: "m1",
      apiKeyRef: "prov:1",
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });
    draft.knownHosts["127.0.0.1:2222:ssh-ed25519"] = {
      host: "127.0.0.1",
      port: 2222,
      keyType: "ssh-ed25519",
      fingerprint: "SHA256:xyz",
      addedAt: now,
    };
    // Runtime data that must NOT be exported:
    draft.alerts.push({
      id: "alert-1",
      ruleId: "r1",
      serverId,
      severity: "warning",
      state: "active",
      message: "runtime-alert-should-not-export",
      value: 1,
      startedAt: now,
    });
    draft.assistant.conversations.push({
      id: "conv-1",
      title: "runtime-conversation",
      providerId: "prov-1",
      messages: [
        { id: "m1", role: "user", content: "runtime-chat-text", createdAt: now },
      ],
      createdAt: now,
      updatedAt: now,
    });
  });
  env.store.flush();
  return { serverId, keyId };
}

beforeEach(() => {
  dirs.length = 0;
});

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function flipFirstByte(b64: string): string {
  const buf = Buffer.from(b64, "base64");
  buf[0] = (buf[0] ?? 0) ^ 0xff;
  return buf.toString("base64");
}

function tamperField(
  text: string,
  mutate: (file: Record<string, unknown>) => void,
): string {
  const file = JSON.parse(text) as Record<string, unknown>;
  mutate(file);
  return JSON.stringify(file, null, 2);
}

describe("encrypted backup crypto", () => {
  it("round-trips encrypt -> decrypt and uses the documented header", () => {
    const text = encryptBackupText('{"hello":"world"}', PASSPHRASE, {
      createdAt: "2026-01-01T00:00:00.000Z",
      appVersion: "0.1.0",
    });
    const file = JSON.parse(text) as Record<string, unknown>;
    expect(file.format).toBe("meridian-backup");
    expect(file.version).toBe(1);
    expect((file.kdf as Record<string, unknown>).name).toBe("scrypt");
    expect((file.kdf as Record<string, unknown>).N).toBe(2 ** 17);
    expect((file.cipher as Record<string, unknown>).name).toBe("aes-256-gcm");
    expect(decryptBackupText(text, PASSPHRASE)).toBe('{"hello":"world"}');
    // Fresh salt/nonce per backup.
    const again = encryptBackupText('{"hello":"world"}', PASSPHRASE, {
      createdAt: "2026-01-01T00:00:00.000Z",
      appVersion: "0.1.0",
    });
    expect(JSON.parse(again).ciphertext).not.toBe(file.ciphertext);
  });

  it("rejects a wrong passphrase with the exact AUTH_FAILED message", () => {
    const text = encryptBackupText("{}", PASSPHRASE, {
      createdAt: "2026-01-01T00:00:00.000Z",
      appVersion: "0.1.0",
    });
    expect(() => decryptBackupText(text, "wrong-passphrase-1")).toThrowError(
      MeridianError,
    );
    try {
      decryptBackupText(text, "wrong-passphrase-1");
    } catch (error) {
      expect(error).toMatchObject({
        code: "AUTH_FAILED",
        message: AUTH_FAILED_MESSAGE,
      });
    }
  });

  it("detects tampering in ciphertext, tag, salt, nonce and header fields", () => {
    const text = encryptBackupText('{"a":1}', PASSPHRASE, {
      createdAt: "2026-01-01T00:00:00.000Z",
      appVersion: "0.1.0",
    });
    const cases: Array<[string, string]> = [
      [
        "ciphertext",
        tamperField(text, (f) => {
          f.ciphertext = flipFirstByte(f.ciphertext as string);
        }),
      ],
      [
        "tag",
        tamperField(text, (f) => {
          f.tag = flipFirstByte(f.tag as string);
        }),
      ],
      [
        "salt",
        tamperField(text, (f) => {
          (f.kdf as Record<string, unknown>).salt = flipFirstByte(
            (f.kdf as Record<string, unknown>).salt as string,
          );
        }),
      ],
      [
        "nonce",
        tamperField(text, (f) => {
          (f.cipher as Record<string, unknown>).nonce = flipFirstByte(
            (f.cipher as Record<string, unknown>).nonce as string,
          );
        }),
      ],
      [
        "createdAt",
        tamperField(text, (f) => {
          f.createdAt = "2026-01-02T00:00:00.000Z";
        }),
      ],
      [
        "appVersion",
        tamperField(text, (f) => {
          f.appVersion = "9.9.9";
        }),
      ],
      [
        "kdf.N",
        tamperField(text, (f) => {
          (f.kdf as Record<string, unknown>).N = 2 ** 16;
        }),
      ],
    ];
    for (const [name, tampered] of cases) {
      expect(() => decryptBackupText(tampered, PASSPHRASE), name).toThrowError(
        MeridianError,
      );
      try {
        decryptBackupText(tampered, PASSPHRASE);
      } catch (error) {
        expect((error as MeridianError).code, name).toBe("AUTH_FAILED");
        expect((error as MeridianError).message, name).toBe(AUTH_FAILED_MESSAGE);
      }
    }
  });

  it("rejects a version from the future and malformed files as AUTH_FAILED", () => {
    const text = encryptBackupText("{}", PASSPHRASE, {
      createdAt: "2026-01-01T00:00:00.000Z",
      appVersion: "0.1.0",
    });
    const future = tamperField(text, (f) => {
      f.version = 2;
    });
    expect(() => decryptBackupText(future, PASSPHRASE)).toThrowError(MeridianError);
    expect(() => decryptBackupText("not json", PASSPHRASE)).toThrowError(MeridianError);
    expect(() => decryptBackupText('{"format":"other"}', PASSPHRASE)).toThrowError(
      MeridianError,
    );
  });
});

describe("encrypted backup service", () => {
  it("exports without runtime data or plaintext secrets, restores with replace into a fresh store", async () => {
    const src = makeEnv();
    const { serverId } = seed(src);
    const svc = new EncryptedBackupService({
      store: src.store,
      secrets: src.secrets,
      version: "0.1.0",
    });
    const { text, counts } = svc.exportToText(PASSPHRASE);
    expect(counts.servers).toBe(1);
    expect(counts.keys).toBe(1);
    expect(counts.providers).toBe(1);
    expect(counts.knownHosts).toBe(1);
    expect(counts.secrets).toBe(4);
    for (const sentinel of [
      "server-password-sentinel",
      "PRIVATE-KEY-SENTINEL",
      "key-passphrase-sentinel",
      "api-key-sentinel",
      "seed-server-name",
      "snippet-command-sentinel",
      "runtime-alert-should-not-export",
      "runtime-chat-text",
    ]) {
      expect(text).not.toContain(sentinel);
    }

    const dst = makeEnv();
    const dstSvc = new EncryptedBackupService({
      store: dst.store,
      secrets: dst.secrets,
      version: "0.1.0",
    });
    const inspected = dstSvc.inspect(text, PASSPHRASE);
    expect(inspected.counts.servers).toBe(1);
    expect(dst.store.data.servers).toHaveLength(0); // inspect changes nothing
    const restored = await dstSvc.restore(inspected.token, "replace");
    expect(restored.imported.servers).toBe(1);
    expect(restored.skipped.servers).toBe(0);
    expect(dst.store.data.servers.map((s) => s.id)).toEqual([serverId]);
    expect(dst.secrets.get("srvpass:srv-1")).toBe("server-password-sentinel");
    expect(dst.secrets.get("key:key-1")).toBe("PRIVATE-KEY-SENTINEL");
    expect(dst.secrets.get("keypass:key-1")).toBe("key-passphrase-sentinel");
    expect(dst.secrets.get("prov:1")).toBe("api-key-sentinel");
    expect(Object.keys(dst.store.data.knownHosts)).toHaveLength(1);
    // Runtime exclusions stay empty in the destination.
    expect(dst.store.data.alerts).toHaveLength(0);
    expect(dst.store.data.assistant.conversations).toHaveLength(0);
  });

  it("merge keeps existing records and reports skips; replace overwrites", async () => {
    const src = makeEnv();
    seed(src);
    const srcSvc = new EncryptedBackupService({
      store: src.store,
      secrets: src.secrets,
      version: "0.1.0",
    });
    const { text } = srcSvc.exportToText(PASSPHRASE);

    const dst = makeEnv();
    seed(dst); // identical ids already present
    const dstSvc = new EncryptedBackupService({
      store: dst.store,
      secrets: dst.secrets,
      version: "0.1.0",
    });
    const first = dstSvc.inspect(text, PASSPHRASE);
    const merged = await dstSvc.restore(first.token, "merge");
    expect(merged.imported.servers).toBe(0);
    expect(merged.skipped.servers).toBe(1);
    expect(merged.imported.keys).toBe(0);
    expect(merged.skipped.keys).toBe(1);
    expect(dst.store.data.servers).toHaveLength(1);

    const second = dstSvc.inspect(text, PASSPHRASE);
    const replaced = await dstSvc.restore(second.token, "replace");
    expect(replaced.imported.servers).toBe(1);
    expect(replaced.skipped.servers).toBe(0);
    expect(dst.store.data.servers).toHaveLength(1);
  });

  it("tokens are single-use and expire after 5 minutes", async () => {
    const src = makeEnv();
    seed(src);
    const srcSvc = new EncryptedBackupService({
      store: src.store,
      secrets: src.secrets,
      version: "0.1.0",
    });
    const { text } = srcSvc.exportToText(PASSPHRASE);

    let nowMs = 1_700_000_000_000;
    const dst = makeEnv();
    const dstSvc = new EncryptedBackupService({
      store: dst.store,
      secrets: dst.secrets,
      version: "0.1.0",
      now: () => nowMs,
    });
    const inspected = dstSvc.inspect(text, PASSPHRASE);
    await dstSvc.restore(inspected.token, "replace");
    // Single use: second restore with the same token fails.
    await expect(dstSvc.restore(inspected.token, "replace")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    const again = dstSvc.inspect(text, PASSPHRASE);
    nowMs += 5 * 60 * 1000 + 1;
    await expect(dstSvc.restore(again.token, "merge")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(dstSvc.heldTokenCount).toBe(0);
  });

  it("leaves previous state and secrets intact when an apply fails midway", async () => {
    const src = makeEnv();
    seed(src);
    const srcSvc = new EncryptedBackupService({
      store: src.store,
      secrets: src.secrets,
      version: "0.1.0",
    });
    const { text } = srcSvc.exportToText(PASSPHRASE);

    const dst = makeEnv();
    dst.secrets.set("keep-me", "original-value");
    const before = structuredClone(dst.store.data);
    // Inject a failure part-way through the secret writes.
    const originalSet = dst.secrets.set.bind(dst.secrets);
    let calls = 0;
    (dst.secrets as unknown as { set: (r: string, v: string) => void }).set = (
      ref: string,
      value: string,
    ) => {
      calls += 1;
      if (calls === 2) throw new Error("injected secret write failure");
      originalSet(ref, value);
    };

    const dstSvc = new EncryptedBackupService({
      store: dst.store,
      secrets: dst.secrets,
      version: "0.1.0",
    });
    const inspected = dstSvc.inspect(text, PASSPHRASE);
    await expect(dstSvc.restore(inspected.token, "replace")).rejects.toThrow(
      "injected secret write failure",
    );
    expect(dst.store.data).toEqual(before);
    expect(dst.secrets.get("keep-me")).toBe("original-value");
    // Rolled back: the first written secret is gone again.
    expect(dst.secrets.get("srvpass:srv-1")).toBeNull();
  });

  it("rejects oversized backup text and short passphrases", () => {
    const src = makeEnv();
    const svc = new EncryptedBackupService({
      store: src.store,
      secrets: src.secrets,
      version: "0.1.0",
    });
    const big = "x".repeat(MAX_ENCRYPTED_BACKUP_BYTES + 1);
    expect(() => svc.inspect(big, PASSPHRASE)).toThrowError(MeridianError);
    try {
      svc.inspect(big, PASSPHRASE);
    } catch (error) {
      expect((error as MeridianError).code).toBe("QUOTA");
    }
    expect(() => svc.exportToText("short")).toThrowError(MeridianError);
    expect(() => svc.inspect("{}", "short")).toThrowError(MeridianError);
  });
});

describe("assistant provider secrets in encrypted backups", () => {
  it("collects API key and extra header secret refs", () => {
    const refs: Record<string, string> = {
      "ref-api": "sk-provider-key",
      "ref-header": "header-secret-value",
    };
    const secrets = {
      get: (ref: string) => refs[ref] ?? null,
    } as unknown as Parameters<typeof buildBackupPayload>[1];
    const state = structuredClone(createDefaultState());
    state.assistant.providers = [
      {
        id: "p1",
        name: "Local",
        kind: "openai-compatible",
        baseUrl: "http://localhost:11434/v1",
        model: "m",
        apiKeyRef: "ref-api",
        extraHeaderRefs: { "x-org": "ref-header" },
        enabled: true,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const payload = buildBackupPayload(state, secrets);
    expect(payload.secrets).toMatchObject({
      "ref-api": "sk-provider-key",
      "ref-header": "header-secret-value",
    });
  });
});

describe("bookmarks in encrypted backups (T10c r1)", () => {
  const NOW = new Date().toISOString();
  function seedBookmarks(env: ReturnType<typeof makeEnv>): void {
    env.store.update((draft) => {
      draft.sftpBookmarks = [
        {
          id: "bm-1",
          serverId: "srv-1",
          path: "/srv/data",
          name: "data",
          kind: "folder",
          createdAt: NOW,
        },
        {
          id: "bm-2",
          serverId: "srv-1",
          path: "/srv/data/a.txt",
          name: "a.txt",
          kind: "file",
          createdAt: NOW,
        },
        {
          id: "bm-3",
          serverId: "srv-absent",
          path: "/nowhere",
          name: "nowhere",
          kind: "folder",
          createdAt: NOW,
        },
      ];
      draft.sftpRecents = [
        { serverId: "srv-1", path: "/srv/recent", kind: "folder", openedAt: NOW },
      ];
    });
    env.store.flush();
  }
  function svcFor(env: ReturnType<typeof makeEnv>): EncryptedBackupService {
    return new EncryptedBackupService({
      store: env.store,
      secrets: env.secrets,
      version: "0.1.0",
    });
  }

  it("exports bookmarks with counts, and does not export recents", () => {
    const src = makeEnv();
    seed(src);
    seedBookmarks(src);
    const payload = buildBackupPayload(src.store.data, src.secrets);
    expect((payload.data.sftpBookmarks ?? []).map((b) => b.id)).toEqual([
      "bm-1",
      "bm-2",
      "bm-3",
    ]);
    expect((payload.data as Record<string, unknown>).sftpRecents).toBeUndefined();
    const svc = svcFor(src);
    const { counts } = svc.exportToText(PASSPHRASE);
    expect(counts.bookmarks).toBe(3);
  });

  it("replace restore keeps bookmarks for restored servers and skips absent-server ones", async () => {
    const src = makeEnv();
    seed(src);
    seedBookmarks(src);
    const { text } = svcFor(src).exportToText(PASSPHRASE);

    const dst = makeEnv();
    const dstSvc = svcFor(dst);
    const inspected = dstSvc.inspect(text, PASSPHRASE);
    expect(inspected.counts.bookmarks).toBe(3);
    const restored = await dstSvc.restore(inspected.token, "replace");
    expect(restored.imported.bookmarks).toBe(2);
    expect(restored.skipped.bookmarks).toBe(1);
    expect((dst.store.data.sftpBookmarks ?? []).map((b) => b.id)).toEqual([
      "bm-1",
      "bm-2",
    ]);
    expect(dst.store.data.sftpRecents ?? []).toEqual([]);
  });

  it("merge skips existing serverId+path and absent servers", async () => {
    const src = makeEnv();
    seed(src);
    seedBookmarks(src);
    const { text } = svcFor(src).exportToText(PASSPHRASE);

    const dst = makeEnv();
    seed(dst); // server srv-1 present
    dst.store.update((draft) => {
      draft.sftpBookmarks = [
        {
          id: "bm-existing",
          serverId: "srv-1",
          path: "/srv/data",
          name: "data",
          kind: "folder",
          createdAt: NOW,
        },
      ];
    });
    dst.store.flush();
    const dstSvc = svcFor(dst);
    const restored = await dstSvc.restore(
      dstSvc.inspect(text, PASSPHRASE).token,
      "merge",
    );
    expect(restored.imported.bookmarks).toBe(1); // bm-2 only
    expect(restored.skipped.bookmarks).toBe(2); // bm-1 dup path, bm-3 absent server
    expect((dst.store.data.sftpBookmarks ?? []).map((b) => b.id)).toEqual([
      "bm-existing",
      "bm-2",
    ]);
  });

  it("older backup files without the bookmarks field still restore", async () => {
    const dst = makeEnv();
    seed(dst);
    dst.store.update((draft) => {
      draft.sftpBookmarks = [
        {
          id: "bm-keep",
          serverId: "srv-1",
          path: "/keep",
          name: "keep",
          kind: "folder",
          createdAt: NOW,
        },
      ];
    });
    dst.store.flush();
    const oldPayload = { version: 1, data: {}, secrets: {} };
    const text = encryptBackupText(JSON.stringify(oldPayload), PASSPHRASE, {
      createdAt: NOW,
      appVersion: "0.1.0",
    });
    const dstSvc = svcFor(dst);
    const inspected = dstSvc.inspect(text, PASSPHRASE);
    expect(inspected.counts.bookmarks).toBe(0);
    const restored = await dstSvc.restore(inspected.token, "replace");
    expect(restored.imported.bookmarks ?? 0).toBe(0);
    expect((dst.store.data.sftpBookmarks ?? []).map((b) => b.id)).toEqual(["bm-keep"]);
  });
});
