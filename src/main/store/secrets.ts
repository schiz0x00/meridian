import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  KEY_META_FILE_NAME,
  MASTER_KEY_FILE_NAME,
  SECRETS_FILE_NAME,
} from "../../shared/constants";
import { MeridianError } from "../../shared/ipc";
import type { Logger } from "../logger";
import { atomicWriteFileSync } from "./atomic";
import {
  decodeBase64,
  decryptString,
  derivePassphraseMaterial,
  encryptString,
  generateKey,
  generateSalt,
  isEncryptedPayload,
  SCRYPT_N,
  SCRYPT_P,
  SCRYPT_R,
  verifierMatches,
  type EncryptedPayload,
} from "./crypto";

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?(): string;
}

export type SecretStoreMode = "test" | "safeStorage" | "passphrase";

export interface SecretStoreOptions {
  dir: string;
  testMode: boolean;
  testMasterKey?: string;
  safeStorage?: SafeStorageLike;
  logger?: Pick<Logger, "info" | "warn" | "error">;
  /**
   * T12a test hook: force passphrase mode even in test mode / with a usable
   * OS keychain. Honoured ONLY together with `testMode` (the caller derives
   * it from `MERIDIAN_FORCE_PASSPHRASE_MODE=1` + `isTestMode()`, which is
   * never true in packaged builds), so production behaviour is untouched.
   */
  forcePassphrase?: boolean;
  /** Epoch-ms clock for the unlock rate limiter; defaults to Date.now. */
  now?: () => number;
}

/** T12a: unlock rate-limit policy, mirroring the app-lock passcode policy. */
export const SECRETS_UNLOCK_MAX_FAILURES = 5;
export const SECRETS_UNLOCK_BASE_BACKOFF_MS = 30_000;
export const SECRETS_UNLOCK_MAX_BACKOFF_MS = 15 * 60 * 1000;
export const SECRETS_PASSPHRASE_MIN_LENGTH = 8;

export interface SecretsUnlockAttempt {
  ok: boolean;
  retryAfterMs?: number;
}

interface SecretsFile {
  version: 1;
  updatedAt: string;
  payload: EncryptedPayload;
}

interface KeyMetaFile {
  version: 1;
  salt: string;
  verifier: string;
  N: number;
  r: number;
  p: number;
  /**
   * T12a: the (random) master key that actually encrypts `secrets.enc`,
   * wrapped (AES-256-GCM) under the passphrase-derived key. Present on
   * every store created/changed by current code; absent on legacy stores
   * where the derived key itself encrypts the secrets (still readable).
   * Because changing the passphrase only rewrites this one file, the
   * change is a single atomic rename — see changePassphrase().
   */
  wrappedKey?: EncryptedPayload;
}

export function createSecretRef(): string {
  return `sec_${randomUUID()}`;
}

function isStringMap(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((entry) => typeof entry === "string");
}

/**
 * AES-256-GCM encrypted map of `secretRef -> value`.
 *
 * Master key resolution:
 * - test mode: base64 key from the environment, never written to disk.
 * - OS keychain: a random 32-byte key encrypted by Electron safeStorage.
 * - passphrase: scrypt-derived key, with a salt + verifier on disk.
 */
export class SecretStore {
  private readonly dir: string;
  private readonly testMode: boolean;
  private readonly testMasterKey?: string;
  private readonly safeStorage?: SafeStorageLike;
  private readonly logger?: Pick<Logger, "info" | "warn" | "error">;
  private readonly forcePassphrase: boolean;
  private readonly nowFn: () => number;
  private readonly secretsFile: string;
  private readonly masterKeyFile: string;
  private readonly keyMetaFile: string;

  private key: Buffer | null = null;
  private values: Record<string, string> = {};
  private modeValue: SecretStoreMode = "passphrase";
  private locked = true;
  private backend?: string;
  /* T12a unlock rate limiter (in-memory only, by design: restarting the
     app resets it — unlike the app-lock counter which persists in
     lock.json). */
  private unlockFailures = 0;
  private unlockNextRetryAt = 0;

  constructor(options: SecretStoreOptions) {
    this.dir = options.dir;
    this.testMode = options.testMode;
    this.testMasterKey = options.testMasterKey;
    this.safeStorage = options.safeStorage;
    this.logger = options.logger;
    // Defence in depth: the force-passphrase hook is inert outside test mode.
    this.forcePassphrase = options.forcePassphrase === true && options.testMode;
    this.nowFn = options.now ?? Date.now;
    this.secretsFile = join(this.dir, SECRETS_FILE_NAME);
    this.masterKeyFile = join(this.dir, MASTER_KEY_FILE_NAME);
    this.keyMetaFile = join(this.dir, KEY_META_FILE_NAME);
  }

  get mode(): SecretStoreMode {
    return this.modeValue;
  }

  get storageBackend(): string | undefined {
    return this.backend;
  }

  init(): void {
    if (this.testMode && !this.forcePassphrase) {
      this.initTestMode();
      return;
    }

    const safeStorage = this.safeStorage;
    const backend = safeStorage?.getSelectedStorageBackend?.();
    this.backend = backend;
    const available =
      !this.forcePassphrase &&
      Boolean(safeStorage?.isEncryptionAvailable()) &&
      backend !== "basic_text";

    if (available && safeStorage) {
      this.modeValue = "safeStorage";
      this.loadOrCreateSafeStorageKey(safeStorage);
      this.locked = false;
      this.loadSecrets();
      return;
    }

    this.modeValue = "passphrase";
    this.locked = true;
    this.key = null;
    this.values = {};
    this.logger?.info("Secret store requires a passphrase", {
      backend: backend ?? "unavailable",
    });
  }

  needsUnlock(): boolean {
    return this.modeValue === "passphrase" && this.locked;
  }

  /** True when a passphrase has already been established (key-meta exists). */
  isInitialized(): boolean {
    return existsSync(this.keyMetaFile);
  }

  /** Remaining unlock lockout in ms (0 when an attempt is allowed now). */
  unlockRetryAfterMs(): number {
    const remaining = this.unlockNextRetryAt - this.nowFn();
    return remaining > 0 ? Math.ceil(remaining) : 0;
  }

  /**
   * Unlock the passphrase-protected store. On first use this establishes the
   * passphrase and writes the salt + verifier. Returns false for a wrong
   * passphrase and never throws for an authentication failure.
   */
  unlock(passphrase: string): boolean {
    if (this.modeValue !== "passphrase") {
      this.locked = false;
      return true;
    }
    return this.attemptUnlock(passphrase);
  }

  /**
   * Rate-limited unlock used by the IPC boundary (T12a): same policy as the
   * app-lock passcode — after 5 failures the next attempt is refused until
   * a delay passes (30 s, doubling per further failure, capped at 15 min);
   * a success resets the counter. The counter is in-memory only, so a
   * restart resets it (deliberately unlike the persisted app-lock counter).
   * A wrong passphrase is `{ok:false}`, never an exception; during a
   * lockout even the correct passphrase is refused with `retryAfterMs`.
   */
  tryUnlock(passphrase: string): SecretsUnlockAttempt {
    if (this.modeValue !== "passphrase") return { ok: true };
    const retryAfterMs = this.unlockRetryAfterMs();
    if (retryAfterMs > 0) return { ok: false, retryAfterMs };
    if (this.attemptUnlock(passphrase)) {
      this.unlockFailures = 0;
      this.unlockNextRetryAt = 0;
      return { ok: true };
    }
    this.unlockFailures += 1;
    if (this.unlockFailures >= SECRETS_UNLOCK_MAX_FAILURES) {
      const steps = this.unlockFailures - SECRETS_UNLOCK_MAX_FAILURES;
      const delay = Math.min(
        SECRETS_UNLOCK_BASE_BACKOFF_MS * 2 ** steps,
        SECRETS_UNLOCK_MAX_BACKOFF_MS,
      );
      this.unlockNextRetryAt = this.nowFn() + delay;
      return { ok: false, retryAfterMs: delay };
    }
    return { ok: false };
  }

  /**
   * Change the passphrase, re-encrypting atomically (T12a M3).
   *
   * The secrets file is encrypted under a random master key; the passphrase
   * only wraps that master key inside the single key-meta file. A change
   * therefore rewrites exactly one file with one atomic rename: a crash
   * before the rename leaves the old passphrase readable, a crash after it
   * leaves the new passphrase readable — never neither, and `secrets.enc`
   * is never touched. (Legacy stores without a wrapped key are migrated:
   * their derived key becomes the wrapped master key.)
   *
   * Returns false when `current` is wrong (no state change). Throws
   * VALIDATION for a too-short `next` and FORBIDDEN outside passphrase mode.
   * Neither passphrase is ever logged.
   */
  changePassphrase(current: string, next: string): boolean {
    this.assertUnlocked();
    if (this.modeValue !== "passphrase") {
      throw new MeridianError(
        "FORBIDDEN",
        "Passphrase change requires passphrase mode",
      );
    }
    if (next.length < SECRETS_PASSPHRASE_MIN_LENGTH) {
      throw new MeridianError(
        "VALIDATION",
        `Passphrase must be at least ${SECRETS_PASSPHRASE_MIN_LENGTH} characters`,
      );
    }
    if (current.length === 0) return false;
    const meta = this.readKeyMeta();
    if (!meta) return false;
    const salt = decodeBase64(meta.salt);
    const expected = decodeBase64(meta.verifier);
    const currentMaterial = derivePassphraseMaterial(current, salt);
    if (!verifierMatches(currentMaterial.verifier, expected)) return false;
    const masterKey = this.masterKeyFor(currentMaterial, meta);
    if (!masterKey) return false;

    const nextSalt = generateSalt();
    const nextMaterial = derivePassphraseMaterial(next, nextSalt);
    const nextMeta: KeyMetaFile = {
      version: 1,
      salt: nextSalt.toString("base64"),
      verifier: nextMaterial.verifier.toString("base64"),
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      wrappedKey: encryptString(nextMaterial.key, masterKey.toString("base64")),
    };
    // Single atomic rename = the commit point (see doc comment above).
    atomicWriteFileSync(
      this.keyMetaFile,
      `${JSON.stringify(nextMeta, null, 2)}\n`,
      0o600,
    );
    this.logger?.info("Secret store passphrase changed");
    return true;
  }

  /** Resolve the master key from derived material + meta (null on failure). */
  private masterKeyFor(
    material: ReturnType<typeof derivePassphraseMaterial>,
    meta: KeyMetaFile,
  ): Buffer | null {
    if (!meta.wrappedKey) return material.key;
    try {
      const master = decodeBase64(decryptString(material.key, meta.wrappedKey));
      return master.length === 32 ? master : null;
    } catch {
      return null;
    }
  }

  private attemptUnlock(passphrase: string): boolean {
    if (passphrase.length === 0) return false;

    if (!existsSync(this.keyMetaFile)) {
      const salt = generateSalt();
      const material = derivePassphraseMaterial(passphrase, salt);
      const masterKey = generateKey();
      const meta: KeyMetaFile = {
        version: 1,
        salt: salt.toString("base64"),
        verifier: material.verifier.toString("base64"),
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
        wrappedKey: encryptString(material.key, masterKey.toString("base64")),
      };
      atomicWriteFileSync(
        this.keyMetaFile,
        `${JSON.stringify(meta, null, 2)}\n`,
        0o600,
      );
      this.key = masterKey;
      this.locked = false;
      this.values = {};
      this.loadSecrets();
      this.logger?.info("Secret store passphrase established");
      return true;
    }

    const meta = this.readKeyMeta();
    if (!meta) return false;
    const salt = decodeBase64(meta.salt);
    const expected = decodeBase64(meta.verifier);
    const material = derivePassphraseMaterial(passphrase, salt);
    if (!verifierMatches(material.verifier, expected)) return false;
    const masterKey = this.masterKeyFor(material, meta);
    if (!masterKey) return false;

    this.key = masterKey;
    this.locked = false;
    this.values = {};
    this.loadSecrets();
    return true;
  }

  lock(): void {
    if (this.modeValue !== "passphrase") return;
    this.key = null;
    this.values = {};
    this.locked = true;
  }

  has(ref: string): boolean {
    this.assertUnlocked();
    return Object.prototype.hasOwnProperty.call(this.values, ref);
  }

  get(ref: string): string | null {
    this.assertUnlocked();
    return this.values[ref] ?? null;
  }

  set(ref: string, value: string): void {
    this.assertUnlocked();
    if (ref.trim().length === 0) {
      throw new MeridianError("VALIDATION", "Secret reference must not be empty");
    }
    this.values[ref] = value;
    this.persist();
  }

  delete(ref: string): boolean {
    this.assertUnlocked();
    if (!Object.prototype.hasOwnProperty.call(this.values, ref)) return false;
    delete this.values[ref];
    this.persist();
    return true;
  }

  /** Rotate the master key. Passphrase mode cannot rotate without a new passphrase flow. */
  rekey(): void {
    this.assertUnlocked();
    if (this.modeValue === "passphrase") {
      throw new MeridianError(
        "UNSUPPORTED",
        "Passphrase key rotation requires re-entering the passphrase",
      );
    }
    if (this.modeValue === "test") {
      // The test key is supplied by the environment; only re-encrypt with a fresh nonce.
      this.persist();
      return;
    }
    if (!this.safeStorage) {
      throw new MeridianError("UNSUPPORTED", "OS keychain is unavailable");
    }
    const nextKey = generateKey();
    const wrapped = this.safeStorage.encryptString(nextKey.toString("base64"));
    atomicWriteFileSync(this.masterKeyFile, wrapped, 0o600);
    this.key = nextKey;
    this.persist();
    this.logger?.info("Secret store master key rotated");
  }

  flush(): void {
    // Every mutation is persisted atomically and synchronously.
  }

  private initTestMode(): void {
    this.modeValue = "test";
    this.locked = false;
    if (!this.testMasterKey) {
      throw new MeridianError(
        "INTERNAL",
        "MERIDIAN_TEST_MASTER_KEY is required when MERIDIAN_TEST_MODE=1",
      );
    }
    const key = decodeBase64(this.testMasterKey);
    if (key.length !== 32) {
      throw new MeridianError(
        "INTERNAL",
        "MERIDIAN_TEST_MASTER_KEY must be a base64-encoded 32-byte key",
      );
    }
    this.key = key;
    this.loadSecrets();
  }

  private loadOrCreateSafeStorageKey(safeStorage: SafeStorageLike): void {
    if (existsSync(this.masterKeyFile)) {
      const wrapped = readFileSync(this.masterKeyFile);
      try {
        const decoded = decodeBase64(safeStorage.decryptString(wrapped));
        if (decoded.length !== 32) throw new Error("Wrong key length");
        this.key = decoded;
        return;
      } catch {
        throw new MeridianError(
          "DECRYPT_FAILED",
          "Unable to unlock the stored master key",
        );
      }
    }

    const key = generateKey();
    const wrapped = safeStorage.encryptString(key.toString("base64"));
    atomicWriteFileSync(this.masterKeyFile, wrapped, 0o600);
    this.key = key;
    this.logger?.info("Created OS-keychain master key");
  }

  private readKeyMeta(): KeyMetaFile | null {
    try {
      const parsed = JSON.parse(readFileSync(this.keyMetaFile, "utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null) return null;
      const candidate = parsed as Record<string, unknown>;
      if (
        candidate.version !== 1 ||
        typeof candidate.salt !== "string" ||
        typeof candidate.verifier !== "string" ||
        candidate.N !== SCRYPT_N ||
        candidate.r !== SCRYPT_R ||
        candidate.p !== SCRYPT_P ||
        (candidate.wrappedKey !== undefined &&
          !isEncryptedPayload(candidate.wrappedKey))
      ) {
        return null;
      }
      return candidate as unknown as KeyMetaFile;
    } catch {
      return null;
    }
  }

  private assertUnlocked(): void {
    if (this.locked || !this.key) {
      throw new MeridianError("LOCKED", "The secret store is locked");
    }
  }

  private loadSecrets(): void {
    if (!existsSync(this.secretsFile)) {
      this.values = {};
      return;
    }
    if (!this.key) {
      throw new MeridianError("LOCKED", "The secret store is locked");
    }

    try {
      const parsed = JSON.parse(readFileSync(this.secretsFile, "utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null)
        throw new Error("Not an object");
      const candidate = parsed as Record<string, unknown>;
      if (candidate.version !== 1 || !isEncryptedPayload(candidate.payload)) {
        throw new Error("Invalid secrets envelope");
      }
      const plaintext = decryptString(this.key, candidate.payload);
      const decoded = JSON.parse(plaintext) as unknown;
      if (!isStringMap(decoded)) throw new Error("Invalid secret map");
      this.values = decoded;
    } catch (error) {
      this.recoverCorruptSecrets(error);
    }
  }

  private recoverCorruptSecrets(error: unknown): void {
    this.logger?.error("Secret store is unreadable; starting with an empty map", {
      error: error instanceof Error ? error.message : String(error),
    });
    try {
      if (existsSync(this.secretsFile)) {
        renameSync(this.secretsFile, `${this.secretsFile}.corrupt-${Date.now()}`);
      }
    } catch {
      // Keep the original file if it cannot be moved.
    }
    this.values = {};
  }

  private persist(): void {
    this.assertUnlocked();
    const payload = encryptString(this.key as Buffer, JSON.stringify(this.values));
    const file: SecretsFile = {
      version: 1,
      updatedAt: new Date().toISOString(),
      payload,
    };
    atomicWriteFileSync(this.secretsFile, `${JSON.stringify(file)}\n`, 0o600);
  }
}
