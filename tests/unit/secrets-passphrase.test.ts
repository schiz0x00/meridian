import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SecretStore } from "../../src/main/store/secrets";
import type { SafeStorageLike } from "../../src/main/store/secrets";
import {
  derivePassphraseMaterial,
  encryptString,
  generateSalt,
  SCRYPT_N,
  SCRYPT_P,
  SCRYPT_R,
} from "../../src/main/store/crypto";
import { MeridianError } from "../../src/shared/ipc";

const OLD = "old-correct-passphrase-1";
const NEW = "new-correct-passphrase-2";
const WRONG = "wrong-passphrase-9";

let dir: string;
let nowMs: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "meridian-secrets-passphrase-"));
  nowMs = 1_700_000_000_000;
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function passphraseStore() {
  const store = new SecretStore({
    dir,
    testMode: false,
    safeStorage: undefined,
    now: () => nowMs,
  });
  store.init();
  return store;
}

function allFileContents(): string {
  return readdirSync(dir)
    .map((name) => readFileSync(join(dir, name), "utf8"))
    .join("\n");
}

describe("SecretStore passphrase lifecycle (T12a)", () => {
  it("create: first unlock establishes the passphrase and writes key-meta", () => {
    const store = passphraseStore();
    expect(store.mode).toBe("passphrase");
    expect(store.needsUnlock()).toBe(true);
    expect(store.isInitialized()).toBe(false);

    expect(store.unlock(OLD)).toBe(true);
    expect(store.isInitialized()).toBe(true);
    expect(store.needsUnlock()).toBe(false);
    expect(readdirSync(dir)).toContain("key-meta.json");
  }, 30_000);

  it("wrong passphrase is refused, the right one unlocks and reads secrets", () => {
    const store = passphraseStore();
    store.unlock(OLD);
    store.set("sec_a", "hello-secret-value");
    store.lock();

    expect(store.tryUnlock(WRONG)).toEqual({ ok: false });
    expect(store.needsUnlock()).toBe(true);
    expect(() => store.get("sec_a")).toThrowError(MeridianError);

    expect(store.tryUnlock(OLD)).toEqual({ ok: true });
    expect(store.get("sec_a")).toBe("hello-secret-value");
  }, 60_000);

  it("lockout: 5 failures pause attempts for 30s, doubling, then reset on success", () => {
    const store = passphraseStore();
    store.unlock(OLD);
    store.lock();

    for (let i = 0; i < 4; i += 1) {
      expect(store.tryUnlock(WRONG)).toEqual({ ok: false });
    }
    const fifth = store.tryUnlock(WRONG);
    expect(fifth.ok).toBe(false);
    expect(fifth.retryAfterMs).toBeGreaterThan(29_000);
    expect(fifth.retryAfterMs).toBeLessThanOrEqual(30_000);

    // Even the correct passphrase is refused during the lockout.
    const during = store.tryUnlock(OLD);
    expect(during.ok).toBe(false);
    expect(during.retryAfterMs).toBeGreaterThan(0);
    expect(store.needsUnlock()).toBe(true);

    // Next failure after the wait doubles the delay to 60 s.
    nowMs += 30_001;
    const sixth = store.tryUnlock(WRONG);
    expect(sixth.retryAfterMs).toBeGreaterThan(59_000);
    expect(sixth.retryAfterMs).toBeLessThanOrEqual(60_000);

    // Correct passphrase after the lockout succeeds and resets the counter.
    nowMs += 60_001;
    expect(store.tryUnlock(OLD)).toEqual({ ok: true });
    store.lock();
    expect(store.tryUnlock(WRONG)).toEqual({ ok: false });
  }, 60_000);

  it("changePassphrase: wrong current changes nothing; right current re-keys", () => {
    const store = passphraseStore();
    store.unlock(OLD);
    store.set("sec_a", "hello-secret-value");

    expect(store.changePassphrase(WRONG, NEW)).toBe(false);
    // Still readable under the old passphrase in this instance.
    expect(store.get("sec_a")).toBe("hello-secret-value");

    expect(store.changePassphrase(OLD, NEW)).toBe(true);
    // Same instance keeps working (master key unchanged).
    expect(store.get("sec_a")).toBe("hello-secret-value");

    store.lock();
    expect(store.unlock(OLD)).toBe(false);
    expect(store.unlock(NEW)).toBe(true);
    expect(store.get("sec_a")).toBe("hello-secret-value");
  }, 90_000);

  it("reopening with the new passphrase reads old secrets; old passphrase fails", () => {
    const store = passphraseStore();
    store.unlock(OLD);
    store.set("sec_key", "-----BEGIN OPENSSH PRIVATE KEY-----\nxyz\n-----END-----");
    expect(store.changePassphrase(OLD, NEW)).toBe(true);

    const fresh = passphraseStore();
    expect(fresh.unlock(OLD)).toBe(false);
    expect(fresh.unlock(NEW)).toBe(true);
    expect(fresh.get("sec_key")).toContain("BEGIN OPENSSH PRIVATE KEY");
  }, 90_000);

  it("rejects a too-short new passphrase on change", () => {
    const store = passphraseStore();
    store.unlock(OLD);
    expect(() => store.changePassphrase(OLD, "short")).toThrowError(MeridianError);
    // Old passphrase still works afterwards.
    store.lock();
    expect(store.unlock(OLD)).toBe(true);
  }, 60_000);

  it("file contents never contain either passphrase or secret values", () => {
    const store = passphraseStore();
    store.unlock(OLD);
    store.set("sec_a", "super-secret-value-123");
    expect(store.changePassphrase(OLD, NEW)).toBe(true);
    store.set("sec_b", "another-secret-value-456");

    const contents = allFileContents();
    expect(contents).not.toContain(OLD);
    expect(contents).not.toContain(NEW);
    expect(contents).not.toContain("super-secret-value-123");
    expect(contents).not.toContain("another-secret-value-456");
  }, 60_000);

  it("legacy key-meta (no wrapped key) still unlocks and migrates on change", () => {
    // Hand-write a pre-T12a store: derived key encrypts secrets directly.
    const salt = generateSalt();
    const material = derivePassphraseMaterial(OLD, salt);
    writeFileSync(
      join(dir, "key-meta.json"),
      `${JSON.stringify({
        version: 1,
        salt: salt.toString("base64"),
        verifier: material.verifier.toString("base64"),
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
      })}\n`,
    );
    const payload = encryptString(
      material.key,
      JSON.stringify({ sec_a: "legacy-value" }),
    );
    writeFileSync(
      join(dir, "secrets.enc"),
      `${JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), payload })}\n`,
    );

    const store = passphraseStore();
    expect(store.isInitialized()).toBe(true);
    expect(store.unlock(OLD)).toBe(true);
    expect(store.get("sec_a")).toBe("legacy-value");

    expect(store.changePassphrase(OLD, NEW)).toBe(true);
    const fresh = passphraseStore();
    expect(fresh.unlock(NEW)).toBe(true);
    expect(fresh.get("sec_a")).toBe("legacy-value");
    expect(fresh.unlock(OLD)).toBe(false);
  }, 90_000);

  it("forcePassphrase is honoured only in test mode", () => {
    const fakeSafeStorage: SafeStorageLike = {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "kwallet",
      encryptString: (text: string) => Buffer.from(text, "utf8"),
      decryptString: (buf: Buffer) => buf.toString("utf8"),
    };

    // Test mode + force -> passphrase mode despite the usable keychain.
    const forced = new SecretStore({
      dir,
      testMode: true,
      forcePassphrase: true,
      testMasterKey: randomBytes(32).toString("base64"),
      safeStorage: fakeSafeStorage,
    });
    forced.init();
    expect(forced.mode).toBe("passphrase");
    expect(forced.needsUnlock()).toBe(true);

    // Test mode without force -> test mode (existing behaviour).
    const plain = new SecretStore({
      dir,
      testMode: true,
      testMasterKey: randomBytes(32).toString("base64"),
      safeStorage: fakeSafeStorage,
    });
    plain.init();
    expect(plain.mode).toBe("test");

    // Force without test mode -> inert; the OS keychain wins.
    const inert = new SecretStore({
      dir,
      testMode: false,
      forcePassphrase: true,
      safeStorage: fakeSafeStorage,
    });
    inert.init();
    expect(inert.mode).toBe("safeStorage");
  }, 30_000);
});
