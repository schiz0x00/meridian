import { randomUUID } from "node:crypto";
import { MeridianError } from "../../shared/ipc";
import type { MeridianEvent } from "../../shared/ipc";
import type { KeyGenerateInput, KeyImportInput } from "../../shared/schemas";
import type {
  KeyInstallResult,
  KeyMeta,
  PersistedState,
  ServerProfile,
} from "../../shared/types";
import { generateKeyPair, parsePrivateKey } from "../ssh/keys";
import type { KeyAlgorithm } from "../ssh/keys";
import { ConnectionManager } from "../ssh/connection-manager";
import type { SshLogger } from "../ssh/connection";
import type { SecretStore } from "../store/secrets";
import type { JsonStore } from "../store/store";

/* -------------------------------------------------------------------------- */
/* Secret refs                                                                 */
/* -------------------------------------------------------------------------- */

export function keyPrivateSecretRef(keyId: string): string {
  return `key:${keyId}`;
}

export function keyPassphraseSecretRef(keyId: string): string {
  return `keypass:${keyId}`;
}

/* -------------------------------------------------------------------------- */
/* KeyService                                                                  */
/* -------------------------------------------------------------------------- */

export type EventEmitter = (event: MeridianEvent) => void;

export interface KeyServiceDeps {
  store: JsonStore<PersistedState>;
  secrets: SecretStore;
  logger: SshLogger;
  emit: EventEmitter;
  connectionManager?: ConnectionManager;
}

const AUTHORIZED_KEYS_PATH_DEFAULT = "~/.ssh/authorized_keys";

export class KeyService {
  readonly store: JsonStore<PersistedState>;
  readonly secrets: SecretStore;
  readonly logger: SshLogger;
  readonly emit: EventEmitter;
  readonly connectionManager: ConnectionManager;

  constructor(deps: KeyServiceDeps) {
    this.store = deps.store;
    this.secrets = deps.secrets;
    this.logger = deps.logger;
    this.emit = deps.emit;
    this.connectionManager =
      deps.connectionManager ??
      new ConnectionManager({
        store: deps.store,
        secrets: deps.secrets,
        logger: deps.logger,
      });
  }

  /* ---------------------------------------------------------------- */
  /* Queries                                                          */
  /* ---------------------------------------------------------------- */

  list(): KeyMeta[] {
    return [...this.store.data.keys];
  }

  /* ---------------------------------------------------------------- */
  /* Create                                                           */
  /* ---------------------------------------------------------------- */

  generate(input: KeyGenerateInput): KeyMeta {
    const algorithm = input.algorithm as KeyAlgorithm;
    const comment = input.comment ?? input.name;
    const passphrase = input.passphrase;
    const pair = generateKeyPair(algorithm, comment, passphrase);
    return this.storeKey({
      name: input.name,
      algorithm,
      publicKey: pair.publicKey,
      fingerprint: pair.fingerprint,
      comment: input.comment ?? comment,
      hasPassphrase: passphrase !== undefined && passphrase.length > 0,
      privateKey: pair.privateKey,
      passphrase,
    });
  }

  import(input: KeyImportInput): KeyMeta {
    // Validate the private key + optional passphrase; wrong passphrase -> AUTH_FAILED.
    const parsed = parsePrivateKey(input.privateKey, input.passphrase);
    const comment = input.comment ?? parsed.comment;
    // Converted keys (PKCS#8 / PuTTY) are stored unencrypted in the
    // encrypted secret store, so no passphrase is kept for them.
    const storedPassphrase =
      parsed.converted === true
        ? undefined
        : input.passphrase !== undefined && input.passphrase.length > 0
          ? input.passphrase
          : undefined;
    return this.storeKey({
      name: input.name,
      algorithm: parsed.keyType,
      publicKey: parsed.publicKey,
      fingerprint: parsed.fingerprint,
      comment,
      hasPassphrase: storedPassphrase !== undefined,
      privateKey: parsed.privateKey,
      passphrase: storedPassphrase,
    });
  }

  /* ---------------------------------------------------------------- */
  /* Delete                                                           */
  /* ---------------------------------------------------------------- */

  remove(id: string): { deleted: true } {
    const existing = this.store.data.keys.find((k) => k.id === id);
    if (!existing) throw new MeridianError("NOT_FOUND", `Key '${id}' was not found`);
    // Deleting a key still referenced by a server would silently break that
    // server's auth (buildAuth throws NOT_FOUND at connect time).
    const inUse = this.store.data.servers.filter((s) => s.keyId === id);
    if (inUse.length > 0) {
      throw new MeridianError(
        "CONFLICT",
        `Key '${existing.name}' is in use by ${inUse.length} server(s): ${inUse.map((s) => s.name).join(", ")}. Reassign or delete those servers first.`,
      );
    }

    // Remove both secrets.
    this.secrets.delete(keyPrivateSecretRef(id));
    this.secrets.delete(keyPassphraseSecretRef(id));

    this.store.update((draft) => {
      draft.keys = draft.keys.filter((k) => k.id !== id);
    });
    this.store.flush();
    this.emitKeysChanged();
    return { deleted: true };
  }

  /* ---------------------------------------------------------------- */
  /* Install                                                          */
  /* ---------------------------------------------------------------- */

  async install(keyId: string, serverId: string): Promise<KeyInstallResult> {
    const key = this.store.data.keys.find((k) => k.id === keyId);
    if (!key) throw new MeridianError("NOT_FOUND", `Key '${keyId}' was not found`);
    const server: ServerProfile | undefined = this.store.data.servers.find(
      (s) => s.id === serverId,
    );
    if (!server)
      throw new MeridianError("NOT_FOUND", `Server '${serverId}' was not found`);

    // Strip any comment from the public line; append canonical `<type> <blob>`.
    const parts = key.publicKey.trim().split(/\s+/);
    if (
      parts.length < 2 ||
      !parts[0] ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(parts[1] ?? "")
    ) {
      throw new MeridianError(
        "VALIDATION",
        `Key '${keyId}' has no valid public key material`,
      );
    }
    const publicLine = `${parts[0]} ${parts[1]}`;

    const command = buildAuthorizedKeysCommand(publicLine);

    const result = await this.connectionManager.exec(serverId, command, {
      timeoutMs: 20_000,
      maxBytes: 64 * 1024,
    });

    if (result.code !== 0) {
      const detail = result.stderr.trim().slice(0, 500);
      throw new MeridianError(
        "INTERNAL",
        `Failed to install key on '${server.name}': ${detail || `exit ${result.code}`}`,
      );
    }

    const output = result.stdout;
    const alreadyPresent = output.includes("MERIDIAN_KEY_ALREADY_PRESENT");
    const installed = output.includes("MERIDIAN_KEY_INSTALLED") || alreadyPresent;
    const pathMatch = /MERIDIAN_AUTHORIZED_KEYS_PATH=(\S+)/.exec(output);
    const path = pathMatch?.[1] ?? AUTHORIZED_KEYS_PATH_DEFAULT;

    return { installed, alreadyPresent, path };
  }

  /* ---------------------------------------------------------------- */
  /* Internals                                                        */
  /* ---------------------------------------------------------------- */

  private storeKey(params: {
    name: string;
    algorithm: string;
    publicKey: string;
    fingerprint: string;
    comment: string;
    hasPassphrase: boolean;
    privateKey: string;
    passphrase?: string;
  }): KeyMeta {
    const id = randomUUID();
    const now = new Date().toISOString();
    const meta: KeyMeta = {
      id,
      name: params.name,
      algorithm: params.algorithm,
      publicKey: params.publicKey,
      fingerprint: params.fingerprint,
      comment: params.comment,
      hasPassphrase: params.hasPassphrase,
      createdAt: now,
      updatedAt: now,
    };

    // Private material + passphrase ONLY in the encrypted secret store.
    this.secrets.set(keyPrivateSecretRef(id), params.privateKey);
    if (params.passphrase !== undefined && params.passphrase.length > 0) {
      this.secrets.set(keyPassphraseSecretRef(id), params.passphrase);
    }

    this.store.update((draft) => {
      draft.keys.push(meta);
    });
    this.store.flush();
    this.emitKeysChanged();
    return meta;
  }

  emitKeysChanged(): void {
    this.emit({ type: "keys:changed", keys: this.list() });
  }
}

/* -------------------------------------------------------------------------- */
/* authorized_keys shell command                                               */
/* -------------------------------------------------------------------------- */

/** POSIX single-quote shell quoting. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildAuthorizedKeysCommand(publicLine: string): string {
  const quotedKey = shellQuote(publicLine);
  // `grep -qxF` -> already present; else append. Ensure dir + perms.
  return [
    "set -e",
    'ssh_dir="$HOME/.ssh"',
    'ak="$ssh_dir/authorized_keys"',
    'mkdir -p "$ssh_dir"',
    'chmod 700 "$ssh_dir"',
    'touch "$ak"',
    'chmod 600 "$ak"',
    `key=${quotedKey}`,
    'if grep -qxF -- "$key" "$ak" 2>/dev/null; then',
    '  printf "MERIDIAN_KEY_ALREADY_PRESENT\\n"',
    "else",
    // File may not end with a newline: appending directly would merge
    // the new key into the last existing line and corrupt both.
    '  if [ -s "$ak" ] && [ "$(tail -c 1 "$ak" | wc -l)" -eq 0 ]; then printf "\\n" >> "$ak"; fi',
    '  printf \'%s\\n\' "$key" >> "$ak"',
    '  printf "MERIDIAN_KEY_INSTALLED\\n"',
    "fi",
    'printf "MERIDIAN_AUTHORIZED_KEYS_PATH=%s\\n" "$ak"',
  ].join("\n");
}
