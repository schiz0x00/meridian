import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { MeridianError } from "../shared/ipc";

export const KEY_BYTES = 32;
export const NONCE_BYTES = 12;
export const SALT_BYTES = 16;
export const VERIFIER_BYTES = 32;
export const SCRYPT_N = 2 ** 15;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;
export const SCRYPT_MAX_MEM = 64 * 1024 * 1024;
export const SECRETS_AAD = "meridian-secrets-v1";

export interface EncryptedPayload {
  v: 1;
  nonce: string;
  tag: string;
  ciphertext: string;
}

export interface PassphraseMaterial {
  key: Buffer;
  verifier: Buffer;
}

export function generateKey(): Buffer {
  return randomBytes(KEY_BYTES);
}

export function generateSalt(): Buffer {
  return randomBytes(SALT_BYTES);
}

export function encodeBase64(value: Buffer): string {
  return value.toString("base64");
}

export function decodeBase64(value: string): Buffer {
  return Buffer.from(value, "base64");
}

function assertKey(key: Buffer): void {
  if (key.length !== KEY_BYTES) {
    throw new MeridianError(
      "INTERNAL",
      `Encryption key must be ${KEY_BYTES} bytes`,
    );
  }
}

/** AES-256-GCM encrypt a UTF-8 string. */
export function encryptString(
  key: Buffer,
  plaintext: string,
  aad: string = SECRETS_AAD,
): EncryptedPayload {
  assertKey(key);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    nonce: encodeBase64(nonce),
    tag: encodeBase64(tag),
    ciphertext: encodeBase64(ciphertext),
  };
}

/** AES-256-GCM decrypt. Tampered ciphertext, tag, nonce or AAD throws. */
export function decryptString(
  key: Buffer,
  payload: EncryptedPayload,
  aad: string = SECRETS_AAD,
): string {
  assertKey(key);
  if (payload.v !== 1) {
    throw new MeridianError(
      "DECRYPT_FAILED",
      "Unsupported secret payload version",
    );
  }
  try {
    const nonce = decodeBase64(payload.nonce);
    const tag = decodeBase64(payload.tag);
    if (nonce.length !== NONCE_BYTES || tag.length !== 16) {
      throw new Error("Malformed nonce or authentication tag");
    }
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(decodeBase64(payload.ciphertext)),
      decipher.final(),
    ]);
    return plaintext.toString("utf8");
  } catch {
    throw new MeridianError("DECRYPT_FAILED", "Unable to decrypt secret data");
  }
}

export function isEncryptedPayload(value: unknown): value is EncryptedPayload {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.v === 1 &&
    typeof candidate.nonce === "string" &&
    typeof candidate.tag === "string" &&
    typeof candidate.ciphertext === "string"
  );
}

/**
 * Derive 64 scrypt bytes: the first 32 are the encryption key, the last 32 are a
 * verifier stored on disk. The verifier cannot be used to decrypt anything.
 */
export function derivePassphraseMaterial(
  passphrase: string,
  salt: Buffer,
): PassphraseMaterial {
  const derived = scryptSync(
    passphrase.normalize("NFKC"),
    salt,
    KEY_BYTES + VERIFIER_BYTES,
    {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAX_MEM,
    },
  );
  return {
    key: Buffer.from(derived.subarray(0, KEY_BYTES)),
    verifier: Buffer.from(derived.subarray(KEY_BYTES)),
  };
}

export function verifierMatches(actual: Buffer, expected: Buffer): boolean {
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}
