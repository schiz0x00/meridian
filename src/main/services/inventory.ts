import { randomUUID } from "node:crypto";
import { MeridianError } from "../../shared/ipc";
import type { MeridianEvent } from "../../shared/ipc";
import { serverInputSchema } from "../../shared/schemas";
import type {
  GroupInput,
  ServerInput,
  ServersCreateManyInput,
} from "../../shared/schemas";
import type { ServersCreateManyResult } from "../../shared/ipc";
import type {
  FailoverTarget,
  Group,
  PersistedState,
  ServerProfile,
  ServerSnapshot,
  ServerTestResult,
} from "../../shared/types";
import type { SecretStore } from "../store/secrets";
import type { JsonStore } from "../store/store";
import { SshConnection } from "../ssh/connection";
import { ConnectionManager } from "../ssh/connection-manager";
import { normalizeSshError } from "../ssh/errors";
import type { SshLogger } from "../ssh/connection";
import type { AuthPromptBroker } from "../ssh/auth-prompt";

/* -------------------------------------------------------------------------- */
/* Secret refs (deterministic per record)                                      */
/* -------------------------------------------------------------------------- */

export function serverPasswordSecretRef(serverId: string): string {
  return `srvpass:${serverId}`;
}

export function serverKeyPassphraseSecretRef(serverId: string): string {
  return `srvkeypass:${serverId}`;
}

/* -------------------------------------------------------------------------- */
/* Snapshot conversion                                                         */
/* -------------------------------------------------------------------------- */

function nonEmpty(value: string | undefined): boolean {
  return typeof value === "string" && value.length > 0;
}

/** Strip secret refs; expose only `hasPassword` / `hasKey` / `hasKeyPassphrase`. */
export function toServerSnapshot(server: ServerProfile): ServerSnapshot {
  const { passwordRef, keyPassphraseRef, ...rest } = server;
  return {
    ...rest,
    hasPassword: nonEmpty(passwordRef),
    hasKey: nonEmpty(server.keyId),
    hasKeyPassphrase: nonEmpty(keyPassphraseRef),
  };
}

/* -------------------------------------------------------------------------- */
/* Service                                                                     */
/* -------------------------------------------------------------------------- */

export type EventEmitter = (event: MeridianEvent) => void;

export interface InventoryServiceDeps {
  store: JsonStore<PersistedState>;
  secrets: SecretStore;
  logger: SshLogger;
  emit: EventEmitter;
  connectionManager?: ConnectionManager;
  connectTimeoutMs?: number;
  /** T12b: interactive prompts for the server-form test connection. */
  authPromptBroker?: AuthPromptBroker;
}

const DEFAULT_KEEPALIVE_SECONDS = 30;

interface BatchRow {
  line: number;
  jump: ServersCreateManyInput["lines"][number]["jump"];
  /** Set when the row passed validation. */
  pending?: { profile: ServerProfile; input: ServerInput };
  /** Set when the row is skipped. */
  reason?: string;
  /** The batch row this one jumps through. */
  bastion?: BatchRow;
}

/**
 * Resolve jumps between batch rows, skipping every row whose jump host is
 * unusable. Returns the rows to create, each jump host before the rows that
 * use it and otherwise in input order.
 */
function linkBatchRows(rows: BatchRow[]): NonNullable<BatchRow["pending"]>[] {
  const byLine = new Map<number, BatchRow[]>();
  for (const row of rows) {
    byLine.set(row.line, [...(byLine.get(row.line) ?? []), row]);
  }
  for (const row of rows) {
    if (row.reason !== undefined || !row.jump || !("line" in row.jump)) continue;
    const { line } = row.jump;
    const targets = byLine.get(line) ?? [];
    if (line === row.line) row.reason = "A server cannot use itself as a jump host.";
    else if (targets.length === 0) row.reason = `Jump host line ${line} is missing.`;
    else if (targets.length > 1) {
      row.reason = `Jump host line ${line} occurs more than once.`;
    } else row.bastion = targets[0];
  }

  const inCycle = rows.filter((row) => {
    const seen = new Set<BatchRow>();
    let next = row.bastion;
    while (next && next !== row && !seen.has(next)) {
      seen.add(next);
      next = next.bastion;
    }
    return next === row;
  });
  for (const row of inCycle) row.reason ??= "Jump host cycle detected.";

  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (row.reason === undefined && row.bastion?.reason !== undefined) {
        row.reason = `Jump host on line ${row.bastion.line} was skipped.`;
        changed = true;
      }
    }
  }

  const ordered = new Set<BatchRow>();
  const place = (row: BatchRow): void => {
    if (ordered.has(row)) return;
    if (row.bastion) place(row.bastion);
    ordered.add(row);
  };
  for (const row of rows) if (row.reason === undefined) place(row);

  return [...ordered].map((row) => {
    const pending = row.pending!;
    const bastionId = row.bastion?.pending?.profile.id;
    if (bastionId !== undefined) pending.profile.jumpServerId = bastionId;
    return pending;
  });
}

export class InventoryService {
  readonly store: JsonStore<PersistedState>;
  readonly secrets: SecretStore;
  readonly logger: SshLogger;
  readonly emit: EventEmitter;
  readonly connectionManager: ConnectionManager;
  private readonly authPromptBroker?: AuthPromptBroker;

  constructor(deps: InventoryServiceDeps) {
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
        ...(deps.connectTimeoutMs !== undefined
          ? { connectTimeoutMs: deps.connectTimeoutMs }
          : {}),
        ...(deps.authPromptBroker ? { authPromptBroker: deps.authPromptBroker } : {}),
      });
    this.authPromptBroker = deps.authPromptBroker;
  }

  /* ---------------------------------------------------------------- */
  /* Servers                                                          */
  /* ---------------------------------------------------------------- */

  listServers(): ServerSnapshot[] {
    return this.store.data.servers.map(toServerSnapshot);
  }

  createServer(input: ServerInput): ServerSnapshot {
    const id = randomUUID();
    const now = new Date().toISOString();
    this.validateReferences(input, null);
    this.validateCredentialsForCreate(input);

    const profile = this.profileFromInput(input, id, now, now, null);

    // Persist secrets under deterministic per-server refs. A password is
    // stored for keyboard-interactive even on key-auth servers (matching
    // updateServer and SshConnection.buildAuth).
    const password =
      (input.password ?? "").trim().length > 0 ? input.password : undefined;
    if (password !== undefined) {
      this.secrets.set(serverPasswordSecretRef(id), password as string);
      profile.passwordRef = serverPasswordSecretRef(id);
    }
    if (
      profile.authType === "key" &&
      input.passphrase !== undefined &&
      input.passphrase.length > 0
    ) {
      this.secrets.set(serverKeyPassphraseSecretRef(id), input.passphrase);
      profile.keyPassphraseRef = serverKeyPassphraseSecretRef(id);
    }

    this.store.update((draft) => {
      draft.servers.push(profile);
    });
    this.store.flush();
    this.emitServersChanged();
    return toServerSnapshot(profile);
  }

  /**
   * Fleet (T10a): batch-create servers (A14). Every row is validated with
   * the existing server input schema plus reference/credential checks;
   * invalid rows and duplicates of an existing `user@host:port` (or an
   * earlier row in the same batch) are reported in `skipped` instead of
   * aborting the batch. A row may name a jump host: an existing server, or
   * another row by line number, which is then created first. A row whose
   * jump host cannot be used is skipped, never created as a direct
   * connection. All valid rows land in one store update. Host
   * keys are not trusted here — new servers keep the normal unverified
   * host-key state until each is tested.
   */
  createManyServers(input: ServersCreateManyInput): ServersCreateManyResult {
    const rows: BatchRow[] = [];
    const seen = new Set(
      this.store.data.servers.map((s) => serverIdentityKey(s.username, s.host, s.port)),
    );

    for (const row of input.lines) {
      const entry: BatchRow = { line: row.line, jump: row.jump };
      rows.push(entry);
      const candidate: ServerInput = {
        name: row.name,
        host: row.host,
        port: row.port,
        username: row.username,
        authType: input.authType,
        ...(input.authType === "key" && input.keyId !== undefined
          ? { keyId: input.keyId }
          : {}),
        groupIds: [...input.groupIds],
        tags: [...input.tags],
        notes: "",
        terminalType: "ssh",
        sftpDefaultDir: "/",
        metricsEnabled: true,
        containersEnabled: false,
        containerRuntime: "docker",
        agentForwarding: false,
        keepaliveSeconds: DEFAULT_KEEPALIVE_SECONDS,
        hiddenDisks: [],
        ...(row.jump && "serverId" in row.jump
          ? { jumpServerId: row.jump.serverId }
          : {}),
        ...(input.password !== undefined ? { password: input.password } : {}),
      };
      const parsed = serverInputSchema.safeParse(candidate);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        entry.reason = issue
          ? `${issue.path.join(".") || "line"}: ${issue.message}`
          : "Invalid server input";
        continue;
      }
      const key = serverIdentityKey(candidate.username, candidate.host, candidate.port);
      if (seen.has(key)) {
        entry.reason = "already exists";
        continue;
      }
      try {
        this.validateReferences(parsed.data, null);
        this.validateCredentialsForCreate(parsed.data);
      } catch (error) {
        entry.reason =
          error instanceof MeridianError ? error.message : "Invalid server input";
        continue;
      }
      seen.add(key);
      const id = randomUUID();
      const now = new Date().toISOString();
      entry.pending = {
        profile: this.profileFromInput(parsed.data, id, now, now, null),
        input: parsed.data,
      };
    }

    const pending = linkBatchRows(rows);
    const skipped = rows.flatMap(({ line, reason }) =>
      reason === undefined ? [] : [{ line, reason }],
    );

    if (pending.length === 0) {
      return { created: [], skipped };
    }

    for (const { profile, input: rowInput } of pending) {
      const password =
        (rowInput.password ?? "").trim().length > 0 ? rowInput.password : undefined;
      if (password !== undefined) {
        this.secrets.set(serverPasswordSecretRef(profile.id), password as string);
        profile.passwordRef = serverPasswordSecretRef(profile.id);
      }
    }
    this.store.update((draft) => {
      for (const { profile } of pending) draft.servers.push(profile);
    });
    this.store.flush();
    this.emitServersChanged();
    return { created: pending.map((p) => toServerSnapshot(p.profile)), skipped };
  }

  updateServer(
    id: string,
    input: ServerInput,
    options: { clearPassword?: boolean; clearPassphrase?: boolean } = {},
  ): ServerSnapshot {
    const existing = this.findServer(id);
    if (!existing) throw new MeridianError("NOT_FOUND", `Server '${id}' was not found`);
    this.validateReferences(input, id);

    const now = new Date().toISOString();
    const updated = this.profileFromInput(input, id, existing.createdAt, now, existing);

    // ---- Compute final credential state BEFORE mutating any secret ----
    // Deleting/setting secrets first and validating afterwards destroys the
    // stored credential when validation fails (e.g. clearPassword on a
    // password-auth server), leaving a profile that points at nothing.
    const passwordRef = serverPasswordSecretRef(id);
    const newPassword =
      input.password !== undefined && input.password.length > 0
        ? input.password
        : undefined;
    // T10d M6c: switching password -> key deletes the stored password
    // secret (unless a new password was explicitly supplied with the same
    // update, e.g. for keyboard-interactive fallback).
    const switchedPasswordToKey =
      existing.authType === "password" && updated.authType === "key";
    const finalPasswordRef = options.clearPassword
      ? undefined
      : newPassword !== undefined
        ? passwordRef
        : switchedPasswordToKey
          ? undefined
          : existing.passwordRef;

    const keyPassphraseRef = serverKeyPassphraseSecretRef(id);
    const newPassphrase =
      input.passphrase !== undefined && input.passphrase.length > 0
        ? input.passphrase
        : undefined;
    // A key passphrase is meaningless without key auth; drop it on switch.
    const finalKeyPassphraseRef =
      updated.authType !== "key" || options.clearPassphrase
        ? undefined
        : newPassphrase !== undefined
          ? keyPassphraseRef
          : existing.keyPassphraseRef;

    if (updated.authType === "password" && !nonEmpty(finalPasswordRef)) {
      throw new MeridianError(
        "VALIDATION",
        "Password authentication requires a stored password or a new password.",
      );
    }
    if (updated.authType === "key" && !nonEmpty(updated.keyId)) {
      throw new MeridianError("VALIDATION", "Key authentication requires a keyId.");
    }

    // ---- Apply secret mutations (only now that validation passed) ----
    if (options.clearPassword || finalPasswordRef === undefined) {
      this.secrets.delete(passwordRef);
      if (existing.passwordRef !== undefined && existing.passwordRef !== passwordRef)
        this.secrets.delete(existing.passwordRef);
    } else if (newPassword !== undefined) {
      this.secrets.set(passwordRef, newPassword);
      // Superseded custom ref (legacy): delete so it doesn't linger.
      if (existing.passwordRef !== undefined && existing.passwordRef !== passwordRef)
        this.secrets.delete(existing.passwordRef);
    }
    if (finalPasswordRef !== undefined) updated.passwordRef = finalPasswordRef;
    else delete updated.passwordRef;

    if (finalKeyPassphraseRef === undefined) {
      this.secrets.delete(keyPassphraseRef);
      if (
        existing.keyPassphraseRef !== undefined &&
        existing.keyPassphraseRef !== keyPassphraseRef
      )
        this.secrets.delete(existing.keyPassphraseRef);
      delete updated.keyPassphraseRef;
    } else if (newPassphrase !== undefined) {
      this.secrets.set(keyPassphraseRef, newPassphrase);
      updated.keyPassphraseRef = keyPassphraseRef;
      if (
        existing.keyPassphraseRef !== undefined &&
        existing.keyPassphraseRef !== keyPassphraseRef
      )
        this.secrets.delete(existing.keyPassphraseRef);
    } else {
      updated.keyPassphraseRef = finalKeyPassphraseRef;
    }

    this.store.update((draft) => {
      const index = draft.servers.findIndex((s) => s.id === id);
      if (index < 0)
        throw new MeridianError("NOT_FOUND", `Server '${id}' was not found`);
      draft.servers[index] = updated;
    });
    this.store.flush();
    void this.connectionManager.close(id);
    this.emitServersChanged();
    return toServerSnapshot(updated);
  }

  deleteServer(id: string): { deleted: true } {
    const existing = this.findServer(id);
    if (!existing) throw new MeridianError("NOT_FOUND", `Server '${id}' was not found`);

    // Remove secrets for this server.
    this.secrets.delete(serverPasswordSecretRef(id));
    this.secrets.delete(serverKeyPassphraseSecretRef(id));
    if (
      existing.passwordRef !== undefined &&
      existing.passwordRef !== serverPasswordSecretRef(id)
    ) {
      this.secrets.delete(existing.passwordRef);
    }
    if (
      existing.keyPassphraseRef !== undefined &&
      existing.keyPassphraseRef !== serverKeyPassphraseSecretRef(id)
    ) {
      this.secrets.delete(existing.keyPassphraseRef);
    }

    this.store.update((draft) => {
      draft.servers = draft.servers.filter((s) => s.id !== id);
      // Remove tunnels referencing this server.
      draft.tunnels = draft.tunnels.filter((t) => t.serverId !== id);
      // Files extras (T10c): remove this server's bookmarks/recents.
      draft.sftpBookmarks = (draft.sftpBookmarks ?? []).filter(
        (b) => b.serverId !== id,
      );
      draft.sftpRecents = (draft.sftpRecents ?? []).filter((r) => r.serverId !== id);
      // Clear jump references in other servers.
      for (const server of draft.servers) {
        if (server.jumpServerId === id) delete server.jumpServerId;
        if (server.failover?.jumpServerId === id) {
          server.failover = { host: server.failover.host, port: server.failover.port };
        }
      }
    });
    this.store.flush();
    void this.connectionManager.close(id);
    this.emitServersChanged();
    return { deleted: true };
  }

  duplicateServer(id: string, name?: string): ServerSnapshot {
    const existing = this.findServer(id);
    if (!existing) throw new MeridianError("NOT_FOUND", `Server '${id}' was not found`);

    const newId = randomUUID();
    const now = new Date().toISOString();
    const copy: ServerProfile = structuredClone(existing);
    copy.id = newId;
    copy.name = name ?? `${existing.name} (copy)`;
    copy.createdAt = now;
    copy.updatedAt = now;

    // Duplicate stored secrets under the new server's refs.
    if (existing.passwordRef !== undefined) {
      const value = this.secrets.get(existing.passwordRef);
      if (value !== null) {
        this.secrets.set(serverPasswordSecretRef(newId), value);
        copy.passwordRef = serverPasswordSecretRef(newId);
      } else {
        delete copy.passwordRef;
      }
    }
    if (existing.keyPassphraseRef !== undefined) {
      const value = this.secrets.get(existing.keyPassphraseRef);
      if (value !== null) {
        this.secrets.set(serverKeyPassphraseSecretRef(newId), value);
        copy.keyPassphraseRef = serverKeyPassphraseSecretRef(newId);
      } else {
        delete copy.keyPassphraseRef;
      }
    }

    this.store.update((draft) => {
      draft.servers.push(copy);
    });
    this.store.flush();
    this.emitServersChanged();
    return toServerSnapshot(copy);
  }

  /* ---------------------------------------------------------------- */
  /* Groups                                                           */
  /* ---------------------------------------------------------------- */

  createGroup(input: GroupInput): Group {
    const now = new Date().toISOString();
    const group: Group = {
      id: input.id ?? randomUUID(),
      name: input.name,
      color: input.color,
      createdAt: now,
      updatedAt: now,
    };
    if (this.store.data.groups.some((g) => g.id === group.id)) {
      throw new MeridianError("CONFLICT", `Group '${group.id}' already exists`);
    }
    this.store.update((draft) => {
      draft.groups.push(group);
    });
    this.store.flush();
    this.emitGroupsChanged();
    return group;
  }

  updateGroup(id: string, input: GroupInput): Group {
    const existing = this.store.data.groups.find((g) => g.id === id);
    if (!existing) throw new MeridianError("NOT_FOUND", `Group '${id}' was not found`);
    const updated: Group = {
      id,
      name: input.name,
      color: input.color,
      createdAt: existing.createdAt,
      updatedAt: new Date().toISOString(),
    };
    this.store.update((draft) => {
      const index = draft.groups.findIndex((g) => g.id === id);
      if (index < 0)
        throw new MeridianError("NOT_FOUND", `Group '${id}' was not found`);
      draft.groups[index] = updated;
    });
    this.store.flush();
    this.emitGroupsChanged();
    return updated;
  }

  deleteGroup(id: string): { deleted: true } {
    const existing = this.store.data.groups.find((g) => g.id === id);
    if (!existing) throw new MeridianError("NOT_FOUND", `Group '${id}' was not found`);
    this.store.update((draft) => {
      draft.groups = draft.groups.filter((g) => g.id !== id);
      for (const server of draft.servers) {
        server.groupIds = server.groupIds.filter((g) => g !== id);
      }
    });
    this.store.flush();
    this.emitGroupsChanged();
    this.emitServersChanged();
    return { deleted: true };
  }

  /* ---------------------------------------------------------------- */
  /* probeServer                                                      */
  /* ---------------------------------------------------------------- */

  async probeServer(
    input: ServerInput & { serverId?: string },
  ): Promise<ServerTestResult> {
    const startedAt = Date.now();
    const existingServerId = input.serverId;
    const existing = existingServerId ? this.findServer(existingServerId) : null;

    let draft: ServerProfile;
    try {
      draft = this.buildProbeDraft(input, existing);
    } catch (error) {
      // Invalid input is the only thing that throws.
      if (error instanceof MeridianError) throw error;
      throw new MeridianError("VALIDATION", "Invalid server input");
    }

    // Live view (see ConnectionManager): never a stale snapshot.
    const store = this.store;
    const knownHosts = {
      get knownHosts() {
        return store.data.knownHosts;
      },
    };

    // Resolve draft credentials not stored in the secret store.
    const draftPassword = nonEmptyInput(input.password)
      ? (input.password as string)
      : undefined;
    const draftPassphrase = nonEmptyInput(input.passphrase)
      ? (input.passphrase as string)
      : undefined;

    const storedResolveSecret = (ref: string): string | null => {
      try {
        return this.secrets.get(ref);
      } catch {
        return null;
      }
    };

    const probeConnection = new SshConnection({
      server: draft,
      resolveServer: (id) => this.findServer(id),
      resolveProxy: (id) =>
        this.store.data.proxyProfiles.find((p) => p.id === id) ?? null,
      resolveSecret: (ref: string): string | null => {
        if (draftPassword !== undefined && ref === serverPasswordSecretRef(draft.id)) {
          return draftPassword;
        }
        if (
          draftPassphrase !== undefined &&
          ref === serverKeyPassphraseSecretRef(draft.id)
        ) {
          return draftPassphrase;
        }
        return storedResolveSecret(ref);
      },
      knownHostsState: knownHosts,
      logger: this.logger,
      ...(this.authPromptBroker ? { authPromptBroker: this.authPromptBroker } : {}),
    });

    const base: ServerTestResult = {
      reachable: false,
      authenticated: false,
      latencyMs: 0,
      hostKey: null,
      hostKeyTrusted: false,
    };

    // Key auth requires key material before we even try.
    try {
      await probeConnection.connect({ interactive: true });
    } catch (error) {
      const normalized = normalizeSshError(error, {
        operation: "connect",
        host: draft.host,
        port: draft.port,
        serverName: draft.name,
      });
      const hostKey = probeConnection.observedHostKey ?? null;
      const hostKeyTrusted = probeConnection.hostKeyVerdict === "trusted";
      await probeConnection.close();
      return {
        ...base,
        latencyMs: Date.now() - startedAt,
        hostKey,
        hostKeyTrusted,
        reachable: false,
        error: { code: normalized.code, message: normalized.message },
      };
    }

    // Connected + authenticated.
    const hostKey = probeConnection.observedHostKey ?? null;
    const hostKeyTrusted = probeConnection.hostKeyVerdict === "trusted";
    const latencyMs = probeConnection.latencyMs ?? Date.now() - startedAt;

    let hostname: string | undefined;
    let os: string | undefined;
    let kernel: string | undefined;

    try {
      const uname = await probeConnection.exec(`printf '%s' "$(uname -s)"`, {
        timeoutMs: 8000,
      });
      os = uname.stdout.trim() || undefined;
    } catch {
      // best effort
    }
    try {
      const hostnameResult = await probeConnection.exec("hostname", {
        timeoutMs: 8000,
      });
      hostname = hostnameResult.stdout.trim() || undefined;
    } catch {
      // best effort
    }
    try {
      const kernelResult = await probeConnection.exec(
        "cat /proc/sys/kernel/osrelease",
        {
          timeoutMs: 8000,
        },
      );
      kernel = kernelResult.stdout.trim() || undefined;
    } catch {
      // best effort
    }

    await probeConnection.close();

    return {
      reachable: true,
      authenticated: true,
      latencyMs,
      hostKey,
      hostKeyTrusted,
      ...(hostname !== undefined ? { hostname } : {}),
      ...(os !== undefined ? { os } : {}),
      ...(kernel !== undefined ? { kernel } : {}),
    };
  }

  /* ---------------------------------------------------------------- */
  /* Internals                                                        */
  /* ---------------------------------------------------------------- */

  findServer(id: string): ServerProfile | null {
    return this.store.data.servers.find((s) => s.id === id) ?? null;
  }

  private profileFromInput(
    input: ServerInput,
    id: string,
    createdAt: string,
    updatedAt: string,
    existing: ServerProfile | null,
  ): ServerProfile {
    const failover: FailoverTarget | undefined = input.failover
      ? {
          host: input.failover.host,
          port: input.failover.port,
          ...(input.failover.jumpServerId !== undefined
            ? { jumpServerId: input.failover.jumpServerId }
            : {}),
        }
      : undefined;

    return {
      id,
      name: input.name,
      host: input.host,
      port: input.port,
      username: input.username,
      authType: input.authType,
      ...(input.authType === "key" && input.keyId !== undefined
        ? { keyId: input.keyId }
        : {}),
      groupIds: [...input.groupIds],
      tags: [...input.tags],
      notes: input.notes,
      terminalType: input.terminalType,
      ...(input.jumpServerId !== undefined ? { jumpServerId: input.jumpServerId } : {}),
      ...(input.proxyId !== undefined ? { proxyId: input.proxyId } : {}),
      ...(failover !== undefined ? { failover } : {}),
      ...(input.startupScript !== undefined
        ? { startupScript: input.startupScript }
        : {}),
      ...(input.terminalSessionMode !== undefined
        ? { terminalSessionMode: input.terminalSessionMode }
        : {}),
      ...(input.terminalSessionName !== undefined
        ? { terminalSessionName: input.terminalSessionName }
        : {}),
      sftpDefaultDir: input.sftpDefaultDir,
      metricsEnabled: input.metricsEnabled,
      containersEnabled: input.containersEnabled,
      containerRuntime: input.containerRuntime,
      agentForwarding: input.agentForwarding,
      keepaliveSeconds: input.keepaliveSeconds,
      ...(input.wolMac !== undefined ? { wolMac: input.wolMac } : {}),
      ...(input.wolBroadcast !== undefined ? { wolBroadcast: input.wolBroadcast } : {}),
      ...(input.defaultInterface !== undefined
        ? { defaultInterface: input.defaultInterface }
        : {}),
      hiddenDisks: [...input.hiddenDisks],
      ...(input.customMetrics !== undefined && input.customMetrics.length > 0
        ? { customMetrics: input.customMetrics.map((m) => ({ ...m })) }
        : {}),
      createdAt,
      updatedAt,
      // passwordRef/keyPassphraseRef are managed separately; never taken from input.
      ...(existing?.passwordRef !== undefined
        ? { passwordRef: existing.passwordRef }
        : {}),
      ...(existing?.keyPassphraseRef !== undefined
        ? { keyPassphraseRef: existing.keyPassphraseRef }
        : {}),
    };
  }

  private validateCredentialsForCreate(input: ServerInput): void {
    if (input.authType === "password") {
      if (!nonEmptyInput(input.password)) {
        throw new MeridianError(
          "VALIDATION",
          "Password authentication requires a password.",
        );
      }
    } else if (!nonEmptyInput(input.keyId)) {
      throw new MeridianError("VALIDATION", "Key authentication requires a keyId.");
    }
  }

  private validateReferences(input: ServerInput, selfId: string | null): void {
    const state = this.store.data;

    if (input.authType === "key" && nonEmptyInput(input.keyId)) {
      const keyExists = state.keys.some((k) => k.id === input.keyId);
      if (!keyExists) {
        throw new MeridianError("NOT_FOUND", `SSH key '${input.keyId}' was not found`);
      }
    }

    for (const groupId of input.groupIds) {
      if (!state.groups.some((g) => g.id === groupId)) {
        throw new MeridianError("NOT_FOUND", `Group '${groupId}' was not found`);
      }
    }

    if (nonEmptyInput(input.proxyId)) {
      if (!state.proxyProfiles.some((p) => p.id === input.proxyId)) {
        throw new MeridianError("NOT_FOUND", `Proxy '${input.proxyId}' was not found`);
      }
    }

    // Jump host.
    const jumpIds: string[] = [];
    if (nonEmptyInput(input.jumpServerId)) jumpIds.push(input.jumpServerId as string);
    if (nonEmptyInput(input.failover?.jumpServerId)) {
      jumpIds.push(input.failover!.jumpServerId as string);
    }
    for (const jumpId of jumpIds) {
      if (selfId !== null && jumpId === selfId) {
        throw new MeridianError(
          "CONFLICT",
          "A server cannot use itself as a jump host.",
        );
      }
      if (!state.servers.some((s) => s.id === jumpId)) {
        throw new MeridianError(
          "NOT_FOUND",
          `Jump host server '${jumpId}' was not found`,
        );
      }
    }

    // Prevent jump cycles across the whole graph.
    if (selfId !== null) {
      for (const jumpId of jumpIds) {
        if (this.jumpChainReaches(jumpId, selfId, new Set())) {
          throw new MeridianError(
            "CONFLICT",
            `Jump host cycle detected: '${jumpId}' already routes through '${selfId}'.`,
          );
        }
      }
    }
  }

  private jumpChainReaches(
    fromServerId: string,
    targetId: string,
    seen: Set<string>,
  ): boolean {
    if (fromServerId === targetId) return true;
    if (seen.has(fromServerId)) return false;
    seen.add(fromServerId);
    const server = this.findServer(fromServerId);
    if (!server) return false;
    const next: string[] = [];
    if (server.jumpServerId) next.push(server.jumpServerId);
    if (server.failover?.jumpServerId) next.push(server.failover.jumpServerId);
    for (const id of next) {
      if (this.jumpChainReaches(id, targetId, seen)) return true;
    }
    return false;
  }

  private buildProbeDraft(
    input: ServerInput & { serverId?: string },
    existing: ServerProfile | null,
  ): ServerProfile {
    const id = existing?.id ?? input.serverId ?? "draft";
    const now = new Date().toISOString();

    // Reuse stored references when the caller did not supply new credentials.
    const keyId = input.keyId ?? existing?.keyId;

    const draft: ServerProfile = {
      id,
      name: input.name,
      host: input.host,
      port: input.port,
      username: input.username,
      authType: input.authType,
      ...(input.authType === "key" && keyId !== undefined ? { keyId } : {}),
      groupIds: [...input.groupIds],
      tags: [...input.tags],
      notes: input.notes,
      terminalType: input.terminalType,
      ...(input.jumpServerId !== undefined
        ? { jumpServerId: input.jumpServerId }
        : existing?.jumpServerId !== undefined
          ? { jumpServerId: existing.jumpServerId }
          : {}),
      ...(input.proxyId !== undefined
        ? { proxyId: input.proxyId }
        : existing?.proxyId !== undefined
          ? { proxyId: existing.proxyId }
          : {}),
      ...(input.failover !== undefined
        ? { failover: { ...input.failover } }
        : existing?.failover !== undefined
          ? { failover: { ...existing.failover } }
          : {}),
      ...(input.startupScript !== undefined
        ? { startupScript: input.startupScript }
        : {}),
      ...(input.terminalSessionMode !== undefined
        ? { terminalSessionMode: input.terminalSessionMode }
        : existing?.terminalSessionMode !== undefined
          ? { terminalSessionMode: existing.terminalSessionMode }
          : {}),
      ...(input.terminalSessionName !== undefined
        ? { terminalSessionName: input.terminalSessionName }
        : existing?.terminalSessionName !== undefined
          ? { terminalSessionName: existing.terminalSessionName }
          : {}),
      sftpDefaultDir: input.sftpDefaultDir,
      metricsEnabled: input.metricsEnabled,
      containersEnabled: input.containersEnabled,
      containerRuntime: input.containerRuntime,
      agentForwarding: input.agentForwarding,
      keepaliveSeconds: input.keepaliveSeconds || DEFAULT_KEEPALIVE_SECONDS,
      ...(input.wolMac !== undefined ? { wolMac: input.wolMac } : {}),
      ...(input.wolBroadcast !== undefined ? { wolBroadcast: input.wolBroadcast } : {}),
      ...(input.defaultInterface !== undefined
        ? { defaultInterface: input.defaultInterface }
        : {}),
      hiddenDisks: [...input.hiddenDisks],
      ...(input.customMetrics !== undefined && input.customMetrics.length > 0
        ? { customMetrics: input.customMetrics.map((m) => ({ ...m })) }
        : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    // Credential references. When fresh credentials are supplied the draft
    // MUST point at the deterministic per-server refs that probeServer's
    // resolveSecret intercepts — leaving the ref unset means buildAuth
    // never asks for the secret and the fresh credential is silently lost.
    // With no fresh credential and no stored ref, leave keyPassphraseRef
    // unset so SshConnection falls back to the key's own passphrase
    // (`keypass:<keyId>`); inventing an empty srvkeypass ref breaks that.
    if (nonEmptyInput(input.password)) {
      draft.passwordRef = serverPasswordSecretRef(draft.id);
    } else if (existing?.passwordRef !== undefined) {
      draft.passwordRef = existing.passwordRef;
    } else if (input.authType === "password") {
      draft.passwordRef = serverPasswordSecretRef(draft.id);
    }
    if (input.authType === "key") {
      if (nonEmptyInput(input.passphrase)) {
        draft.keyPassphraseRef = serverKeyPassphraseSecretRef(draft.id);
      } else if (existing?.keyPassphraseRef !== undefined) {
        draft.keyPassphraseRef = existing.keyPassphraseRef;
      }
    }

    return draft;
  }

  /* ---------------------------------------------------------------- */
  /* Events                                                           */
  /* ---------------------------------------------------------------- */

  emitServersChanged(): void {
    this.emit({ type: "servers:changed", servers: this.listServers() });
  }

  emitGroupsChanged(): void {
    this.emit({ type: "groups:changed", groups: [...this.store.data.groups] });
  }
}

/** Identity used for batch duplicate detection: `user@host:port` (host case-insensitive). */
export function serverIdentityKey(
  username: string,
  host: string,
  port: number,
): string {
  return `${username}@${host.toLowerCase()}:${port}`;
}

function nonEmptyInput(value: string | undefined): boolean {
  return typeof value === "string" && value.length > 0;
}
