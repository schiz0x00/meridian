import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  KEY_BYTES,
  NONCE_BYTES,
  SCRYPT_N,
  SCRYPT_P,
  SCRYPT_R,
  SECRETS_AAD,
  decryptString,
  derivePassphraseMaterial,
  encryptString,
  generateKey,
  generateSalt,
  isEncryptedPayload,
  verifierMatches,
  type EncryptedPayload,
} from "../../src/main/store/crypto";
import { MeridianError } from "../../src/shared/ipc";

function key(): Buffer {
  return randomBytes(KEY_BYTES);
}

describe("crypto", () => {
  it("round-trips a UTF-8 string", () => {
    const k = key();
    const plaintext = "hello Meridian — 🔐 secrets";
    const payload = encryptString(k, plaintext);
    expect(decryptString(k, payload)).toBe(plaintext);
  });

  it("produces a well-formed payload with a fresh nonce each time", () => {
    const k = key();
    const a = encryptString(k, "same");
    const b = encryptString(k, "same");
    expect(isEncryptedPayload(a)).toBe(true);
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(Buffer.from(a.nonce, "base64").length).toBe(NONCE_BYTES);
  });

  it("rejects tampered ciphertext", () => {
    const k = key();
    const payload = encryptString(k, "important");
    const tampered: EncryptedPayload = {
      ...payload,
      ciphertext: mutateBase64(payload.ciphertext),
    };
    expect(() => decryptString(k, tampered)).toThrowError(MeridianError);
    expect(throwsDecryptFailed(() => decryptString(k, tampered))).toBe(true);
  });

  it("rejects tampered authentication tag", () => {
    const k = key();
    const payload = encryptString(k, "important");
    const tampered: EncryptedPayload = { ...payload, tag: mutateBase64(payload.tag) };
    expect(throwsDecryptFailed(() => decryptString(k, tampered))).toBe(true);
  });

  it("rejects tampered nonce", () => {
    const k = key();
    const payload = encryptString(k, "important");
    const tampered: EncryptedPayload = {
      ...payload,
      nonce: mutateBase64(payload.nonce),
    };
    expect(throwsDecryptFailed(() => decryptString(k, tampered))).toBe(true);
  });

  it("rejects a wrong key", () => {
    const payload = encryptString(key(), "important");
    expect(throwsDecryptFailed(() => decryptString(key(), payload))).toBe(true);
  });

  it("rejects tampered AAD", () => {
    const k = key();
    const payload = encryptString(k, "important", SECRETS_AAD);
    expect(() => decryptString(k, payload, "other-aad")).toThrowError(MeridianError);
    // correct AAD still works
    expect(decryptString(k, payload, SECRETS_AAD)).toBe("important");
  });

  it("rejects malformed nonce / tag lengths", () => {
    const k = key();
    const payload = encryptString(k, "x");
    const badNonce: EncryptedPayload = {
      ...payload,
      nonce: Buffer.from("short").toString("base64"),
    };
    expect(throwsDecryptFailed(() => decryptString(k, badNonce))).toBe(true);
    const badTag: EncryptedPayload = {
      ...payload,
      tag: Buffer.from("short").toString("base64"),
    };
    expect(throwsDecryptFailed(() => decryptString(k, badTag))).toBe(true);
  });

  it("validates key length on encrypt and decrypt", () => {
    const payload = encryptString(key(), "x");
    expect(() => encryptString(Buffer.alloc(16), "x")).toThrowError(MeridianError);
    expect(() => encryptString(Buffer.alloc(0), "x")).toThrowError(MeridianError);
    expect(() => decryptString(Buffer.alloc(16), payload)).toThrowError(MeridianError);
    expect(() => encryptString(Buffer.alloc(KEY_BYTES + 1), "x")).toThrowError(
      MeridianError,
    );
  });

  it("generateKey returns 32 random bytes", () => {
    const a = generateKey();
    const b = generateKey();
    expect(a.length).toBe(KEY_BYTES);
    expect(Buffer.compare(a, b)).not.toBe(0);
  });

  it("derives a passphrase verifier distinct from the key, with stable params", () => {
    const salt = generateSalt();
    const m1 = derivePassphraseMaterial("hunter2", salt);
    const m2 = derivePassphraseMaterial("hunter2", salt);
    const m3 = derivePassphraseMaterial("hunter3", salt);

    expect(m1.key.length).toBe(KEY_BYTES);
    expect(m1.verifier.length).toBe(KEY_BYTES);
    expect(Buffer.compare(m1.key, m1.verifier)).not.toBe(0);
    expect(m1.key.equals(m2.key)).toBe(true);
    expect(m1.verifier.equals(m2.verifier)).toBe(true);
    expect(verifierMatches(m1.verifier, m2.verifier)).toBe(true);
    expect(verifierMatches(m1.verifier, m3.verifier)).toBe(false);
    expect(SCRYPT_N).toBe(2 ** 15);
    expect(SCRYPT_R).toBe(8);
    expect(SCRYPT_P).toBe(1);
  });

  it("different salts derive different keys for the same passphrase", () => {
    const a = derivePassphraseMaterial("pw", generateSalt());
    const b = derivePassphraseMaterial("pw", generateSalt());
    expect(a.key.equals(b.key)).toBe(false);
  });
});

function throwsDecryptFailed(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch (error) {
    return error instanceof MeridianError && error.code === "DECRYPT_FAILED";
  }
}

function mutateBase64(value: string): string {
  const bytes = Buffer.from(value, "base64");
  if (bytes.length === 0) return Buffer.from([1]).toString("base64");
  const copy = Buffer.from(bytes);
  copy[0] = (copy[0]! ^ 0xff) & 0xff;
  return copy.toString("base64");
}
