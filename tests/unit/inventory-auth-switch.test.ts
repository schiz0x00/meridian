import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InventoryService } from "../../src/main/services/inventory";
import { SecretStore } from "../../src/main/store/secrets";
import { JsonStore } from "../../src/main/store/store";
import { createDefaultState } from "../../src/main/store/defaults";
import { KEY_BYTES } from "../../src/main/store/crypto";
import type { ServerInput } from "../../src/shared/schemas";
import type { PersistedState } from "../../src/shared/types";
import { noopLogger } from "../integration/helpers/sshd";

let dir: string;
let store: JsonStore<PersistedState>;
let secrets: SecretStore;
let inventory: InventoryService;

function input(overrides: Partial<ServerInput> = {}): ServerInput {
  return {
    name: "srv",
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
    containersEnabled: false,
    containerRuntime: "docker",
    agentForwarding: false,
    keepaliveSeconds: 30,
    hiddenDisks: [],
    password: "hunter2-secret",
    ...overrides,
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "meridian-inventory-switch-"));
  store = new JsonStore<PersistedState>({
    filePath: join(dir, "config.json"),
    defaults: createDefaultState(),
    debounceMs: 0,
  });
  store.load();
  secrets = new SecretStore({
    dir,
    testMode: true,
    testMasterKey: randomBytes(KEY_BYTES).toString("base64"),
  });
  secrets.init();
  inventory = new InventoryService({
    store,
    secrets,
    logger: noopLogger,
    emit: () => {},
  });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("updateServer auth switch (T10d M6c)", () => {
  it("deletes the stored password secret when switching password -> key", () => {
    // A key must exist for key auth validation.
    store.update((draft) => {
      draft.keys.push({
        id: "key-1",
        name: "k",
        algorithm: "ed25519",
        publicKey: "ssh-ed25519 AAAA",
        fingerprint: "SHA256:x",
        comment: "",
        hasPassphrase: false,
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
      });
    });
    const created = inventory.createServer(input());
    expect(created.hasPassword).toBe(true);
    const profile = store.data.servers.find((s) => s.id === created.id)!;
    expect(profile.passwordRef).toBeDefined();
    expect(secrets.get(profile.passwordRef!)).toBe("hunter2-secret");

    const updated = inventory.updateServer(
      created.id,
      input({ authType: "key", keyId: "key-1", password: undefined }),
    );
    expect(updated.authType).toBe("key");
    expect(updated.hasPassword).toBe(false);
    expect(secrets.get(profile.passwordRef!)).toBeNull();
    expect(secrets.has(profile.passwordRef!)).toBe(false);
    const after = store.data.servers.find((s) => s.id === created.id)!;
    expect(after.passwordRef).toBeUndefined();
  });

  it("keeps the password when only the auth stays password", () => {
    const created = inventory.createServer(input());
    const profile = store.data.servers.find((s) => s.id === created.id)!;
    inventory.updateServer(created.id, input({ name: "renamed", password: undefined }));
    expect(secrets.get(profile.passwordRef!)).toBe("hunter2-secret");
  });
});
