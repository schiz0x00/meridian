import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

/**
 * App-lock passcode hashing (T8c).
 *
 * The passcode is stored ONLY as an scrypt hash (N=2^15, r=8, p=1, 32-byte
 * derived key, 16-byte random salt); the parameters travel with the hash so
 * they can be raised later. The passcode itself is never logged, persisted or
 * sent back to the renderer. Verification is constant-time.
 */
export const PASSCODE_SCRYPT_N = 2 ** 15;
export const PASSCODE_SCRYPT_R = 8;
export const PASSCODE_SCRYPT_P = 1;
export const PASSCODE_KEY_BYTES = 32;
export const PASSCODE_SALT_BYTES = 16;
const PASSCODE_MAX_MEM = 128 * 1024 * 1024;

export interface StoredPasscodeHash {
  salt: string;
  hash: string;
  N: number;
  r: number;
  p: number;
  keyLen: number;
}

export function validatePasscode(passcode: unknown): string {
  if (typeof passcode !== "string" || passcode.length < 6 || passcode.length > 128) {
    throw new Error("Passcode must be between 6 and 128 characters");
  }
  return passcode;
}

export function hashPasscode(passcode: string): StoredPasscodeHash {
  const valid = validatePasscode(passcode);
  const salt = randomBytes(PASSCODE_SALT_BYTES);
  const derived = scryptSync(valid.normalize("NFKC"), salt, PASSCODE_KEY_BYTES, {
    N: PASSCODE_SCRYPT_N,
    r: PASSCODE_SCRYPT_R,
    p: PASSCODE_SCRYPT_P,
    maxmem: PASSCODE_MAX_MEM,
  });
  return {
    salt: salt.toString("base64"),
    hash: derived.toString("base64"),
    N: PASSCODE_SCRYPT_N,
    r: PASSCODE_SCRYPT_R,
    p: PASSCODE_SCRYPT_P,
    keyLen: PASSCODE_KEY_BYTES,
  };
}

/** Constant-time verification against a stored hash record. */
export function verifyPasscode(passcode: string, stored: StoredPasscodeHash): boolean {
  try {
    const salt = Buffer.from(stored.salt, "base64");
    const expected = Buffer.from(stored.hash, "base64");
    if (salt.length === 0 || expected.length === 0) return false;
    if (
      !Number.isInteger(stored.N) ||
      stored.N < 2 ||
      stored.N > 2 ** 20 ||
      (stored.N & (stored.N - 1)) !== 0 ||
      stored.r < 1 ||
      stored.r > 64 ||
      stored.p < 1 ||
      stored.p > 64 ||
      stored.keyLen < 16 ||
      stored.keyLen > 128
    ) {
      return false;
    }
    const derived = scryptSync(passcode.normalize("NFKC"), salt, stored.keyLen, {
      N: stored.N,
      r: stored.r,
      p: stored.p,
      maxmem: PASSCODE_MAX_MEM,
    });
    if (derived.length !== expected.length) return false;
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}
