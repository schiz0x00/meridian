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
}

export function createSecretRef(): string {
  return `sec_${randomUUID()}`;
}

function isStringMap(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return false;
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
  private readonly secretsFile: string;
  private readonly masterKeyFile: string;
  private readonly keyMetaFile: string;

  private key: Buffer | null = null;
  private values: Record<string, string> = {};
  private modeValue: SecretStoreMode = "passphrase";
  private locked = true;
  private backend?: string;

  constructor(options: SecretStoreOptions) {
    this.dir = options.dir;
    this.testMode = options.testMode;
    this.testMasterKey = options.testMasterKey;
    this.safeStorage = options.safeStorage;
    this.logger = options.logger;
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
    if (this.testMode) {
      this.initTestMode();
      return;
    }

    const safeStorage = this.safeStorage;
    const backend = safeStorage?.getSelectedStorageBackend?.();
    this.backend = backend;
    const available =
      Boolean(safeStorage?.isEncryptionAvailable()) && backend !== "basic_text";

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
    if (passphrase.length === 0) return false;

    if (!existsSync(this.keyMetaFile)) {
      const salt = generateSalt();
      const material = derivePassphraseMaterial(passphrase, salt);
      const meta: KeyMetaFile = {
        version: 1,
        salt: salt.toString("base64"),
        verifier: material.verifier.toString("base64"),
        N: SCRYPT_N,
        r: SCRYPT_R,
        p: SCRYPT_P,
      };
      atomicWriteFileSync(
        this.keyMetaFile,
        `${JSON.stringify(meta, null, 2)}\n`,
        0o600,
      );
      this.key = material.key;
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

    this.key = material.key;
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
      throw new MeridianError(
        "VALIDATION",
        "Secret reference must not be empty",
      );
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
      const parsed = JSON.parse(
        readFileSync(this.keyMetaFile, "utf8"),
      ) as unknown;
      if (typeof parsed !== "object" || parsed === null) return null;
      const candidate = parsed as Record<string, unknown>;
      if (
        candidate.version !== 1 ||
        typeof candidate.salt !== "string" ||
        typeof candidate.verifier !== "string" ||
        candidate.N !== SCRYPT_N ||
        candidate.r !== SCRYPT_R ||
        candidate.p !== SCRYPT_P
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
      const parsed = JSON.parse(
        readFileSync(this.secretsFile, "utf8"),
      ) as unknown;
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
    this.logger?.error(
      "Secret store is unreadable; starting with an empty map",
      {
        error: error instanceof Error ? error.message : String(error),
      },
    );
    try {
      if (existsSync(this.secretsFile)) {
        renameSync(
          this.secretsFile,
          `${this.secretsFile}.corrupt-${Date.now()}`,
        );
      }
    } catch {
      // Keep the original file if it cannot be moved.
    }
    this.values = {};
  }

  private persist(): void {
    this.assertUnlocked();
    const payload = encryptString(
      this.key as Buffer,
      JSON.stringify(this.values),
    );
    const file: SecretsFile = {
      version: 1,
      updatedAt: new Date().toISOString(),
      payload,
    };
    atomicWriteFileSync(this.secretsFile, `${JSON.stringify(file)}\n`, 0o600);
  }
}
