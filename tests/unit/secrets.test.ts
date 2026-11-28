import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SecretStore } from "../../src/main/store/secrets";
import { KEY_BYTES } from "../../src/main/store/crypto";
import { MeridianError } from "../../src/shared/ipc";

let dir: string;
const masterKey = randomBytes(KEY_BYTES).toString("base64");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "meridian-secrets-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function testStore(key = masterKey) {
  const store = new SecretStore({ dir, testMode: true, testMasterKey: key });
  store.init();
  return store;
}

describe("SecretStore test mode", () => {
  it("reports test mode and is never locked", () => {
    const store = testStore();
    expect(store.mode).toBe("test");
    expect(store.needsUnlock()).toBe(false);
  });

  it("set / get / delete round-trip", () => {
    const store = testStore();
    expect(store.get("sec_a")).toBeNull();
    expect(store.has("sec_a")).toBe(false);

    store.set("sec_a", "s3cr3t");
    expect(store.has("sec_a")).toBe(true);
    expect(store.get("sec_a")).toBe("s3cr3t");

    expect(store.delete("sec_a")).toBe(true);
    expect(store.has("sec_a")).toBe(false);
    expect(store.get("sec_a")).toBeNull();
    expect(store.delete("sec_a")).toBe(false);
  });

  it("rejects empty secret references", () => {
    const store = testStore();
    expect(() => store.set("", "x")).toThrowError(MeridianError);
    expect(() => store.set("   ", "x")).toThrowError(MeridianError);
  });

  it("persists encrypted and reloads with the same key", () => {
    const store = testStore();
    store.set("sec_token", "abc123");
    store.set(
      "sec_private",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nxyz\n-----END OPENSSH PRIVATE KEY-----",
    );

    // On-disk content is not plaintext.
    const raw = readFileSync(join(dir, "secrets.enc"), "utf8");
    expect(raw).not.toContain("abc123");
    expect(raw).not.toContain("BEGIN OPENSSH");

    const reloaded = testStore();
    expect(reloaded.get("sec_token")).toBe("abc123");
    expect(reloaded.get("sec_private")).toContain("BEGIN OPENSSH PRIVATE KEY");
  });

  it("throws on wrong master key length", () => {
    expect(() => testStore(Buffer.alloc(16).toString("base64"))).toThrowError(
      MeridianError,
    );
    expect(() => testStore(Buffer.alloc(0).toString("base64"))).toThrowError(
      MeridianError,
    );
    expect(() => testStore("not-valid-base64-key")).toThrowError(MeridianError);
    // also throws if key is longer than 32 bytes
    expect(() => testStore(Buffer.alloc(64).toString("base64"))).toThrowError(
      MeridianError,
    );
  });

  it("throws on missing test master key in test mode", () => {
    const store = new SecretStore({ dir, testMode: true });
    expect(() => store.init()).toThrowError(MeridianError);
  });

  it("never writes key material to disk in test mode", () => {
    const store = testStore();
    store.set("sec_x", "value");
    // no master.key file in test mode
    const files = readdirSync(dir);
    expect(files).not.toContain("master.key");
  });
});

describe("SecretStore passphrase mode", () => {
  it("starts locked and rejects access until unlocked", () => {
    const store = new SecretStore({ dir, testMode: false, safeStorage: undefined });
    store.init();
    expect(store.mode).toBe("passphrase");
    expect(store.needsUnlock()).toBe(true);
    expect(() => store.get("sec_x")).toThrowError(MeridianError);
    expect(() => store.set("sec_x", "y")).toThrowError(MeridianError);
  }, 20_000);

  it("unlock with a passphrase, persist, reload, and reject wrong passphrase", () => {
    const store = new SecretStore({ dir, testMode: false, safeStorage: undefined });
    store.init();

    expect(store.unlock("correct horse")).toBe(true);
    expect(store.needsUnlock()).toBe(false);
    store.set("sec_a", "hello");
    expect(store.get("sec_a")).toBe("hello");

    // lock again
    store.lock();
    expect(store.needsUnlock()).toBe(true);
    expect(() => store.get("sec_a")).toThrowError(MeridianError);

    // wrong passphrase
    expect(store.unlock("wrong pass")).toBe(false);
    expect(store.needsUnlock()).toBe(true);

    // correct passphrase restores data
    expect(store.unlock("correct horse")).toBe(true);
    expect(store.get("sec_a")).toBe("hello");

    // a fresh instance unlocks with the same passphrase
    const fresh = new SecretStore({ dir, testMode: false, safeStorage: undefined });
    fresh.init();
    expect(fresh.unlock("correct horse")).toBe(true);
    expect(fresh.get("sec_a")).toBe("hello");
    expect(fresh.unlock("nope")).toBe(false);
  }, 30_000);

  it("rejects an empty passphrase", () => {
    const store = new SecretStore({ dir, testMode: false, safeStorage: undefined });
    store.init();
    expect(store.unlock("")).toBe(false);
  }, 20_000);
});
