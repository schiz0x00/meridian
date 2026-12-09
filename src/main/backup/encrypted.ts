import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
  scryptSync,
} from "node:crypto";
import { MeridianError } from "../../shared/ipc";
import type { BackupCounts, BackupRestoreEncryptedResult } from "../../shared/ipc";
import {
  assistantSkillInputSchema,
  encryptedBackupFileSchema,
  encryptedBackupPayloadSchema,
  settingsSchema,
} from "../../shared/schemas";
import type { EncryptedBackupPayload } from "../../shared/schemas";
import type { PersistedState, Settings } from "../../shared/types";
import {
  ENCRYPTED_BACKUP_TOKEN_TTL_MS,
  MAX_ENCRYPTED_BACKUP_BYTES,
} from "../../shared/constants";
import type { SecretStore } from "../store/secrets";
import { deepMerge } from "../store/store";
import type { JsonStore } from "../store/store";
import { keyPassphraseSecretRef, keyPrivateSecretRef } from "../services/keys";

/**
 * Encrypted full backup (T8c, `.mbak`).
 *
 * File format — one JSON object:
 * ```
 * {
 *   format: "meridian-backup", version: 1, createdAt, appVersion,
 *   kdf:    { name: "scrypt", N, r, p, salt },        // base64 salt
 *   cipher: { name: "aes-256-gcm", nonce },            // base64 nonce
 *   ciphertext,                                        // base64
 *   tag                                                // base64 GCM tag
 * }
 * ```
 * N=2^17, r=8, p=1 with a fresh 16-byte salt and 12-byte nonce per backup.
 * The header fields (format, version, createdAt, appVersion, kdf, cipher)
 * are bound as additional authenticated data, so tampering with any of them
 * — ciphertext, tag, salt, nonce or any header field — fails decryption.
 * Files are written atomically with mode 0600 by the IPC layer.
 *
 * Plaintext is JSON: `{ version: 1, data, secrets }` where `data` is the
 * portable state (everything the plain export contains, plus assistant
 * providers and known-hosts) and `secrets` maps every secret ref reachable
 * from that state to its decrypted value. Runtime data is excluded: alert
 * history, script run history/outputs, assistant conversations, window
 * state, unlock counters and the lock passcode hash. Known-hosts ARE
 * included (they are trust decisions). The passphrase is never stored.
 *
 * Wrong passphrase and damaged files are indistinguishable by design: both
 * surface `AUTH_FAILED` with "Wrong passphrase or damaged backup file".
 */
export const BACKUP_KDF_N = 2 ** 17;
export const BACKUP_KDF_R = 8;
export const BACKUP_KDF_P = 1;
export const BACKUP_SALT_BYTES = 16;
export const BACKUP_NONCE_BYTES = 12;
export const BACKUP_KEY_BYTES = 32;
const BACKUP_MAX_MEM = 512 * 1024 * 1024;
export const AUTH_FAILED_MESSAGE = "Wrong passphrase or damaged backup file";

export interface EncryptedBackupMeta {
  createdAt: string;
  appVersion: string;
  counts: BackupCounts;
}

export interface EncryptedBackupServiceDeps {
  store: JsonStore<PersistedState>;
  secrets: SecretStore;
  version: string;
  now?: () => number;
  /** Runs before a restore is applied (stop tunnels, close pooled conns…). */
  beforeRestore?: () => void | Promise<void>;
  /** Runs after a restore is applied (re-sync + change events). */
  afterRestore?: () => void | Promise<void>;
  /** Re-read lock/settings side effects after a restore. */
  onSettingsRestored?: () => void;
}

type Rec = Record<string, unknown>;

const ARRAY_COLLECTIONS = [
  "servers",
  "groups",
  "keys",
  "snippets",
  "containerTemplates",
  "tunnels",
  "alertRules",
  "proxyProfiles",
  "providers",
] as const;
type ArrayCollection = (typeof ARRAY_COLLECTIONS)[number];

const EMPTY_COUNTS: BackupCounts = {
  servers: 0,
  groups: 0,
  keys: 0,
  snippets: 0,
  containerTemplates: 0,
  tunnels: 0,
  alertRules: 0,
  proxyProfiles: 0,
  providers: 0,
  knownHosts: 0,
  secrets: 0,
  bookmarks: 0,
  assistantSkills: 0,
};

function authFailed(): MeridianError {
  return new MeridianError("AUTH_FAILED", AUTH_FAILED_MESSAGE);
}

function headerAad(header: Rec): Buffer {
  return Buffer.from(JSON.stringify(header), "utf8");
}

function deriveBackupKey(passphrase: string, salt: Buffer): Buffer {
  return scryptSync(passphrase.normalize("NFKC"), salt, BACKUP_KEY_BYTES, {
    N: BACKUP_KDF_N,
    r: BACKUP_KDF_R,
    p: BACKUP_KDF_P,
    maxmem: BACKUP_MAX_MEM,
  });
}

/**
 * Encrypt a plaintext JSON string into the `.mbak` file object (as a JSON
 * string). Fresh salt + nonce per call.
 */
export function encryptBackupText(
  plaintext: string,
  passphrase: string,
  meta: { createdAt: string; appVersion: string },
): string {
  const salt = randomBytes(BACKUP_SALT_BYTES);
  const nonce = randomBytes(BACKUP_NONCE_BYTES);
  const header = {
    format: "meridian-backup",
    version: 1,
    createdAt: meta.createdAt,
    appVersion: meta.appVersion,
    kdf: {
      name: "scrypt",
      N: BACKUP_KDF_N,
      r: BACKUP_KDF_R,
      p: BACKUP_KDF_P,
      salt: salt.toString("base64"),
    },
    cipher: { name: "aes-256-gcm", nonce: nonce.toString("base64") },
  };
  const key = deriveBackupKey(passphrase, salt);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(headerAad(header));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const file = {
    ...header,
    ciphertext: ciphertext.toString("base64"),
    tag: tag.toString("base64"),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

/**
 * Decrypt a `.mbak` file's text. Any failure — wrong passphrase, tampering,
 * future version, malformed envelope — throws the same AUTH_FAILED error.
 */
export function decryptBackupText(fileText: string, passphrase: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fileText) as unknown;
  } catch {
    throw authFailed();
  }
  const file = encryptedBackupFileSchema.safeParse(parsed);
  if (!file.success) throw authFailed();
  const f = file.data;
  if (f.version !== 1) throw authFailed(); // version from the future: refuse.
  if (
    f.kdf.N !== BACKUP_KDF_N ||
    f.kdf.r !== BACKUP_KDF_R ||
    f.kdf.p !== BACKUP_KDF_P
  ) {
    throw authFailed();
  }
  const salt = Buffer.from(f.kdf.salt, "base64");
  const nonce = Buffer.from(f.cipher.nonce, "base64");
  const tag = Buffer.from(f.tag, "base64");
  if (
    salt.length !== BACKUP_SALT_BYTES ||
    nonce.length !== BACKUP_NONCE_BYTES ||
    tag.length !== 16
  ) {
    throw authFailed();
  }
  const header: Rec = {
    format: f.format,
    version: f.version,
    createdAt: f.createdAt,
    appVersion: f.appVersion,
    kdf: f.kdf,
    cipher: f.cipher,
  };
  try {
    const key = deriveBackupKey(passphrase, salt);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(headerAad(header));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(f.ciphertext, "base64")),
      decipher.final(),
    ]);
    return plaintext.toString("utf8");
  } catch {
    throw authFailed();
  }
}

/* -------------------------------------------------------------------------- */
/* Portable state                                                              */
/* -------------------------------------------------------------------------- */

function isRec(value: unknown): value is Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectSecretRefs(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectSecretRefs(item, into);
    return;
  }
  if (!isRec(value)) return;
  for (const [key, entry] of Object.entries(value)) {
    if (
      (key === "passwordRef" || key === "keyPassphraseRef" || key === "apiKeyRef") &&
      typeof entry === "string" &&
      entry.length > 0
    ) {
      into.add(entry);
    } else if (key === "extraHeaderRefs" && isRec(entry)) {
      // Assistant providers: header name -> secret ref.
      for (const ref of Object.values(entry)) {
        if (typeof ref === "string" && ref.length > 0) into.add(ref);
      }
    } else {
      collectSecretRefs(entry, into);
    }
  }
}

/**
 * Build the plaintext payload for the current state: portable collections
 * (secret refs retained — they are opaque ids) plus the decrypted secret
 * values for every reachable ref. Key records additionally contribute their
 * derived private-key/passphrase refs (`key:<id>` / `keypass:<id>`), which
 * are not named by any `*Ref` field on the record.
 */
export function buildBackupPayload(
  state: PersistedState,
  secrets: SecretStore,
): EncryptedBackupPayload {
  const data: Rec = {
    servers: structuredClone(state.servers),
    groups: structuredClone(state.groups),
    keys: structuredClone(state.keys),
    snippets: structuredClone(state.snippets),
    containerTemplates: structuredClone(state.containerTemplates),
    tunnels: structuredClone(state.tunnels),
    alertRules: structuredClone(state.alertRules),
    proxyProfiles: structuredClone(state.proxyProfiles),
    providers: structuredClone(state.assistant.providers),
    /* Assistant skills (T11a): user data; older builds omit the field. */
    assistantSkills: structuredClone(state.assistant.skills ?? []),
    /* Files extras (T10c r1): bookmarks are user data; recents are not backed up. */
    sftpBookmarks: structuredClone(state.sftpBookmarks ?? []),
    knownHosts: structuredClone(state.knownHosts),
    settings: structuredClone(state.settings),
  };
  const refs = new Set<string>();
  collectSecretRefs(data, refs);
  for (const key of state.keys) {
    refs.add(keyPrivateSecretRef(key.id));
    refs.add(keyPassphraseSecretRef(key.id));
  }
  const secretMap: Record<string, string> = {};
  for (const ref of refs) {
    let value: string | null = null;
    try {
      value = secrets.get(ref);
    } catch {
      value = null;
    }
    if (value !== null) secretMap[ref] = value;
  }
  const payload: EncryptedBackupPayload = {
    version: 1,
    data: data as EncryptedBackupPayload["data"],
    secrets: secretMap,
  };
  return encryptedBackupPayloadSchema.parse(payload);
}

export function countBackupPayload(payload: EncryptedBackupPayload): BackupCounts {
  const d = payload.data as unknown as Rec;
  const arr = (key: string): number =>
    Array.isArray(d[key]) ? (d[key] as unknown[]).length : 0;
  return {
    servers: arr("servers"),
    groups: arr("groups"),
    keys: arr("keys"),
    snippets: arr("snippets"),
    containerTemplates: arr("containerTemplates"),
    tunnels: arr("tunnels"),
    alertRules: arr("alertRules"),
    proxyProfiles: arr("proxyProfiles"),
    providers: arr("providers"),
    knownHosts: isRec(d.knownHosts) ? Object.keys(d.knownHosts).length : 0,
    secrets: Object.keys(payload.secrets).length,
    bookmarks: arr("sftpBookmarks"),
    assistantSkills: arr("assistantSkills"),
  };
}

function validatePayload(plaintext: string): EncryptedBackupPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext) as unknown;
  } catch {
    throw authFailed();
  }
  const result = encryptedBackupPayloadSchema.safeParse(parsed);
  if (!result.success) throw authFailed();
  return result.data;
}

/* -------------------------------------------------------------------------- */
/* Service (tokens + restore)                                                  */
/* -------------------------------------------------------------------------- */

interface HeldBackup {
  payload: EncryptedBackupPayload;
  meta: EncryptedBackupMeta;
  expiresAt: number;
}

export class EncryptedBackupService {
  private readonly store: JsonStore<PersistedState>;
  private readonly secrets: SecretStore;
  private readonly version: string;
  private readonly nowFn: () => number;
  private readonly beforeRestore?: () => void | Promise<void>;
  private readonly afterRestore?: () => void | Promise<void>;
  private readonly onSettingsRestored?: () => void;
  private readonly held = new Map<string, HeldBackup>();

  constructor(deps: EncryptedBackupServiceDeps) {
    this.store = deps.store;
    this.secrets = deps.secrets;
    this.version = deps.version;
    this.nowFn = deps.now ?? Date.now;
    this.beforeRestore = deps.beforeRestore;
    this.afterRestore = deps.afterRestore;
    this.onSettingsRestored = deps.onSettingsRestored;
  }

  /** Build the `.mbak` file text + counts for the current state. */
  exportToText(passphrase: string): { text: string; counts: BackupCounts } {
    assertPassphrase(passphrase);
    const payload = buildBackupPayload(this.store.data, this.secrets);
    const counts = countBackupPayload(payload);
    const text = encryptBackupText(JSON.stringify(payload), passphrase, {
      createdAt: new Date(this.nowFn()).toISOString(),
      appVersion: this.version,
    });
    return { text, counts };
  }

  /**
   * Decrypt + validate a file held in memory; stores the payload under a
   * single-use token (5-minute TTL) without changing any state.
   */
  inspect(
    fileText: string,
    passphrase: string,
  ): {
    token: string;
    createdAt: string;
    appVersion: string;
    counts: BackupCounts;
  } {
    assertPassphrase(passphrase);
    if (Buffer.byteLength(fileText, "utf8") > MAX_ENCRYPTED_BACKUP_BYTES) {
      throw new MeridianError(
        "QUOTA",
        `Backup file exceeds ${MAX_ENCRYPTED_BACKUP_BYTES} byte limit`,
      );
    }
    const plaintext = decryptBackupText(fileText, passphrase);
    const payload = validatePayload(plaintext);
    const parsed = JSON.parse(fileText) as Rec;
    const meta: EncryptedBackupMeta = {
      createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
      appVersion: typeof parsed.appVersion === "string" ? parsed.appVersion : "",
      counts: countBackupPayload(payload),
    };
    this.pruneExpired();
    const token = randomBytes(24).toString("base64url");
    this.held.set(token, {
      payload,
      meta,
      expiresAt: this.nowFn() + ENCRYPTED_BACKUP_TOKEN_TTL_MS,
    });
    return { token, ...meta };
  }

  /**
   * Apply a previously inspected backup. The token is consumed by the
   * attempt (single use). Everything is prepared and validated before the
   * swap; secret writes are rolled back if the apply fails midway, leaving
   * the previous state intact.
   */
  async restore(
    token: string,
    mode: "merge" | "replace",
  ): Promise<BackupRestoreEncryptedResult> {
    const held = this.held.get(token);
    this.held.delete(token); // single use, whatever happens next.
    if (!held) {
      throw new MeridianError("NOT_FOUND", "Backup token is unknown or expired");
    }
    if (this.nowFn() >= held.expiresAt) {
      throw new MeridianError("NOT_FOUND", "Backup token is unknown or expired");
    }

    if (this.beforeRestore) await this.beforeRestore();

    const { nextState, imported, skipped, secretWrites } = this.prepareRestore(
      held.payload,
      mode,
    );

    // Write secrets first (rolling back on failure), then swap the store.
    // SecretStore.set persists atomically per write; snapshot prior values
    // of every affected ref so a midway failure can restore them.
    const prior = new Map<string, string | null>();
    for (const ref of secretWrites.keys()) {
      try {
        prior.set(ref, this.secrets.get(ref));
      } catch {
        prior.set(ref, null);
      }
    }
    try {
      for (const [ref, value] of secretWrites) {
        this.secrets.set(ref, value);
      }
    } catch (error) {
      for (const [ref, value] of prior) {
        try {
          if (value === null) this.secrets.delete(ref);
          else this.secrets.set(ref, value);
        } catch {
          // best effort rollback
        }
      }
      throw error;
    }

    this.store.update((draft) => {
      Object.assign(draft, structuredClone(nextState));
    });
    this.store.flush();
    this.onSettingsRestored?.();

    if (this.afterRestore) await this.afterRestore();

    return {
      ...imported,
      mode,
      imported,
      skipped,
    };
  }

  /** Test/diagnostic: number of live tokens. */
  get heldTokenCount(): number {
    this.pruneExpired();
    return this.held.size;
  }

  private pruneExpired(): void {
    const now = this.nowFn();
    for (const [token, held] of this.held) {
      if (now >= held.expiresAt) this.held.delete(token);
    }
  }

  /**
   * Compute the next persisted state + secret writes without mutating
   * anything. Throws (before any mutation) on invalid settings payloads.
   */
  private prepareRestore(
    payload: EncryptedBackupPayload,
    mode: "merge" | "replace",
  ): {
    nextState: PersistedState;
    imported: BackupCounts;
    skipped: BackupCounts;
    secretWrites: Map<string, string>;
  } {
    const incoming = payload.data as unknown as Rec;
    const next: PersistedState = structuredClone(this.store.data);
    const target = next as unknown as Rec;
    const imported: BackupCounts = { ...EMPTY_COUNTS };
    const skipped: BackupCounts = { ...EMPTY_COUNTS };
    const secretWrites = new Map<string, string>();

    const existingOf = (key: ArrayCollection): Rec[] => {
      if (key === "providers") {
        const providers = (target.assistant as Rec | undefined)?.providers;
        return Array.isArray(providers) ? (providers as Rec[]) : [];
      }
      const value = target[key];
      return Array.isArray(value) ? (value as Rec[]) : [];
    };

    const setCollection = (key: ArrayCollection, records: Rec[]): void => {
      if (key === "providers") {
        const assistant = (target.assistant ?? {}) as Rec;
        assistant.providers = records;
        target.assistant = assistant;
        return;
      }
      target[key] = records;
    };

    const recordId = (r: Rec): string | undefined =>
      typeof r.id === "string" && r.id.length > 0 ? r.id : undefined;

    /** Refs reachable from one applied record (+ derived key refs). */
    const refsForRecord = (key: ArrayCollection, record: Rec): string[] => {
      const refs = new Set<string>();
      collectSecretRefs(record, refs);
      const id = recordId(record);
      if (key === "keys" && id) {
        refs.add(keyPrivateSecretRef(id));
        refs.add(keyPassphraseSecretRef(id));
      }
      return [...refs];
    };

    for (const key of ARRAY_COLLECTIONS) {
      const raw = incoming[key];
      if (!Array.isArray(raw)) continue;
      const records = raw.filter(isRec).map((r) => structuredClone(r));
      const existing = existingOf(key);
      let applied: Rec[];
      if (mode === "replace") {
        applied = records;
        imported[key] = records.length;
      } else {
        applied = [...existing];
        const present = new Set(
          applied.map(recordId).filter((v): v is string => v !== undefined),
        );
        for (const record of records) {
          const id = recordId(record);
          if (id !== undefined && present.has(id)) {
            skipped[key] += 1;
            continue; // merge keeps the existing record (and its secrets).
          }
          applied.push(record);
          imported[key] += 1;
          if (id !== undefined) present.add(id);
        }
      }
      setCollection(key, applied);
      // Secrets: replace writes every applied record's secrets; merge only
      // the newly added records'.
      const secretRecords =
        mode === "replace"
          ? applied
          : records.filter((r) => {
              const id = recordId(r);
              return id === undefined || !existing.some((e) => recordId(e) === id);
            });
      for (const record of secretRecords) {
        for (const ref of refsForRecord(key, record)) {
          const value = payload.secrets[ref];
          if (value !== undefined) secretWrites.set(ref, value);
        }
      }
    }

    /* Known-hosts (trust decisions). */
    if (isRec(incoming.knownHosts)) {
      const incomingHosts = incoming.knownHosts as Record<string, Rec>;
      const current = (target.knownHosts as Record<string, Rec>) ?? {};
      if (mode === "replace") {
        target.knownHosts = structuredClone(incomingHosts);
        imported.knownHosts = Object.keys(incomingHosts).length;
      } else {
        const merged: Record<string, Rec> = { ...current };
        for (const [hostKey, value] of Object.entries(incomingHosts)) {
          if (hostKey in merged) {
            skipped.knownHosts += 1;
            continue;
          }
          merged[hostKey] = structuredClone(value);
          imported.knownHosts += 1;
        }
        target.knownHosts = merged;
      }
    }

    /* Bookmarks (T10c r1): user data. Older backups lack the field and leave
       existing bookmarks untouched. Merge skips bookmarks whose server is
       absent after restore or whose serverId+path already exists; replace
       keeps only bookmarks for servers present after restore. */
    if (Array.isArray(incoming.sftpBookmarks)) {
      const incomingBookmarks = (incoming.sftpBookmarks as unknown[]).filter(
        (r): r is Rec =>
          isRec(r) &&
          typeof r.id === "string" &&
          typeof r.serverId === "string" &&
          typeof r.path === "string",
      );
      const serverIds = new Set(
        (Array.isArray(target.servers) ? (target.servers as Rec[]) : [])
          .map((s) => recordId(s))
          .filter((v): v is string => v !== undefined),
      );
      const keyOf = (r: Rec): string => `${String(r.serverId)}\0${String(r.path)}`;
      if (mode === "replace") {
        const applied: Rec[] = [];
        for (const record of incomingBookmarks) {
          if (serverIds.has(String(record.serverId))) {
            applied.push(structuredClone(record));
            imported.bookmarks = (imported.bookmarks ?? 0) + 1;
          } else {
            skipped.bookmarks = (skipped.bookmarks ?? 0) + 1;
          }
        }
        target.sftpBookmarks = applied;
      } else {
        const existing = Array.isArray(target.sftpBookmarks)
          ? (target.sftpBookmarks as Rec[])
          : [];
        const applied = [...existing];
        const present = new Set(applied.map(keyOf));
        for (const record of incomingBookmarks) {
          if (!serverIds.has(String(record.serverId)) || present.has(keyOf(record))) {
            skipped.bookmarks = (skipped.bookmarks ?? 0) + 1;
            continue;
          }
          applied.push(structuredClone(record));
          present.add(keyOf(record));
          imported.bookmarks = (imported.bookmarks ?? 0) + 1;
        }
        target.sftpBookmarks = applied;
      }
    }

    /* Assistant skills (T11a): merge by name (the slash command), replace
       overwrites. Older backups lack the field and leave skills untouched.
       Every incoming record is re-validated with the shared skill schema —
       a backup file must not smuggle in names/prompts the IPC boundary
       would reject. Invalid records are skipped (counted); only the
       validated fields plus id/timestamps are stored, so unknown extra
       properties are stripped. A missing/non-string timestamp becomes the
       restore time. */
    if (Array.isArray(incoming.assistantSkills)) {
      const restoreTime = new Date(this.nowFn()).toISOString();
      const timestampOf = (value: unknown): string =>
        typeof value === "string" && value.length > 0 ? value : restoreTime;
      const incomingSkills: Rec[] = [];
      for (const raw of incoming.assistantSkills as unknown[]) {
        if (!isRec(raw)) {
          skipped.assistantSkills = (skipped.assistantSkills ?? 0) + 1;
          continue;
        }
        const parsed = assistantSkillInputSchema.safeParse({
          name: raw.name,
          description: raw.description,
          prompt: raw.prompt,
          ...(raw.planMode !== undefined ? { planMode: raw.planMode } : {}),
        });
        if (!parsed.success) {
          skipped.assistantSkills = (skipped.assistantSkills ?? 0) + 1;
          continue;
        }
        const value = parsed.data;
        const record: Rec = {
          ...(typeof raw.id === "string" && raw.id.length > 0 ? { id: raw.id } : {}),
          name: value.name,
          description: value.description,
          prompt: value.prompt,
          ...(value.planMode !== undefined ? { planMode: value.planMode } : {}),
          createdAt: timestampOf(raw.createdAt),
          updatedAt: timestampOf(raw.updatedAt),
        };
        incomingSkills.push(record);
      }
      const assistant = (target.assistant ?? {}) as Rec;
      const existing = Array.isArray(assistant.skills)
        ? (assistant.skills as Rec[])
        : [];
      const withFreshIds = (records: Rec[]): Rec[] => {
        const usedIds = new Set(existing.map((s) => recordId(s)));
        return records.map((record) => {
          const copy = structuredClone(record) as Rec;
          const id = recordId(copy);
          if (id === undefined || usedIds.has(id)) copy.id = randomUUID();
          else usedIds.add(id);
          return copy;
        });
      };
      if (mode === "replace") {
        const applied = withFreshIds(incomingSkills);
        assistant.skills = applied;
        imported.assistantSkills = applied.length;
        // Duplicate names inside the backup keep the first occurrence.
        const seenNames = new Set<string>();
        assistant.skills = applied.filter((s) => {
          const name = String(s.name);
          if (seenNames.has(name)) {
            imported.assistantSkills = (imported.assistantSkills ?? 0) - 1;
            skipped.assistantSkills = (skipped.assistantSkills ?? 0) + 1;
            return false;
          }
          seenNames.add(name);
          return true;
        });
      } else {
        const applied = [...existing];
        const presentNames = new Set(
          applied
            .map((s) => (typeof s.name === "string" ? s.name : undefined))
            .filter((v): v is string => v !== undefined),
        );
        for (const record of withFreshIds(incomingSkills)) {
          const name = String(record.name);
          if (presentNames.has(name)) {
            skipped.assistantSkills = (skipped.assistantSkills ?? 0) + 1;
            continue;
          }
          applied.push(record);
          presentNames.add(name);
          imported.assistantSkills = (imported.assistantSkills ?? 0) + 1;
        }
        assistant.skills = applied;
      }
      target.assistant = assistant;
    }

    /* Settings: deep-merge over current, then validate (throws pre-swap). */
    if (isRec(incoming.settings)) {
      const merged = deepMerge<Settings>(
        next.settings,
        incoming.settings as Partial<Settings>,
      );
      next.settings = settingsSchema.parse(merged);
    }

    imported.secrets = secretWrites.size;
    return { nextState: next, imported, skipped, secretWrites };
  }
}

function assertPassphrase(passphrase: string): void {
  if (typeof passphrase !== "string" || passphrase.length < 10) {
    throw new MeridianError(
      "VALIDATION",
      "Backup passphrase must be at least 10 characters",
    );
  }
}
