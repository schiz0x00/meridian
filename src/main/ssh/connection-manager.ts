import { MeridianError } from "../../shared/ipc";
import type { PersistedState, ServerProfile } from "../../shared/types";
import type { SecretStore } from "../store/secrets";
import type { JsonStore } from "../store/store";
import { SshConnection } from "./connection";
import type {
  ExecOptions,
  ExecResult,
  ExecStreamHandle,
  SshLogger,
} from "./connection";

/* -------------------------------------------------------------------------- */
/* ConnectionManager                                                           */
/* -------------------------------------------------------------------------- */

export interface ConnectionManagerDeps {
  store: JsonStore<PersistedState>;
  secrets: SecretStore;
  logger: SshLogger;
  /** Idle close after this many ms with no references. Default 5 minutes. */
  idleMs?: number;
  connectTimeoutMs?: number;
}

export const DEFAULT_IDLE_MS = 5 * 60 * 1000;

interface PoolEntry {
  connection: SshConnection;
  refs: number;
  idleTimer: NodeJS.Timeout | null;
  connecting: Promise<SshConnection> | null;
}

/**
 * One connection per server id, reference counted. Resolves servers, proxies
 * and secrets from the JsonStore + SecretStore. Idle connections close after
 * `idleMs` with no references.
 */
export class ConnectionManager {
  private readonly store: JsonStore<PersistedState>;
  private readonly secrets: SecretStore;
  private readonly logger: SshLogger;
  private readonly idleMs: number;
  private readonly connectTimeoutMs?: number;
  private readonly pool = new Map<string, PoolEntry>();
  private closed = false;

  constructor(deps: ConnectionManagerDeps) {
    this.store = deps.store;
    this.secrets = deps.secrets;
    this.logger = deps.logger;
    this.idleMs = deps.idleMs ?? DEFAULT_IDLE_MS;
    this.connectTimeoutMs = deps.connectTimeoutMs;
  }

  /** Connect if needed and increment the reference count. */
  async acquire(serverId: string): Promise<SshConnection> {
    if (this.closed)
      throw new MeridianError("CANCELLED", "Connection manager is closed");
    const server = this.resolveServer(serverId);
    if (!server)
      throw new MeridianError("NOT_FOUND", `Server '${serverId}' was not found`);

    let entry = this.pool.get(serverId);
    // A pooled connection closed underneath us (idle close raced an
    // acquire, or update/delete closed it): replace, don't resurrect.
    if (entry && entry.connection.status === "closed") {
      this.pool.delete(serverId);
      entry = undefined;
    }
    if (entry?.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }

    if (!entry) {
      const connection = this.createConnection(server);
      entry = { connection, refs: 0, idleTimer: null, connecting: null };
      this.pool.set(serverId, entry);
    }

    // Cancel any pending idle close.
    entry.refs += 1;

    if (entry.connection.status !== "ready") {
      if (!entry.connecting) {
        entry.connecting = entry.connection.connect().then(
          () => entry!.connection,
          (error: unknown) => {
            // A failed connection is not pooled.
            this.pool.delete(serverId);
            throw error;
          },
        );
      }
      const connecting = entry.connecting;
      try {
        await connecting;
      } catch (error) {
        entry.refs = Math.max(0, entry.refs - 1);
        throw error;
      } finally {
        // Identity guard: a newer attempt may have replaced this one.
        if (entry.connecting === connecting) entry.connecting = null;
      }
      if (entry.connection.status === "closed") {
        entry.refs = Math.max(0, entry.refs - 1);
        throw new MeridianError(
          "CANCELLED",
          `Connection to '${serverId}' was closed while connecting`,
        );
      }
    }

    return entry.connection;
  }

  /** Decrement the reference count; schedule idle close at zero. */
  release(serverId: string): void {
    const entry = this.pool.get(serverId);
    if (!entry) return;
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs > 0) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.refs > 0) return;
      void this.close(serverId);
    }, this.idleMs);
    entry.idleTimer.unref?.();
  }

  /** Convenience: acquire + exec + release. */
  async exec(
    serverId: string,
    command: string,
    options: ExecOptions = {},
  ): Promise<ExecResult> {
    const connection = await this.acquire(serverId);
    try {
      return await connection.exec(command, options);
    } finally {
      this.release(serverId);
    }
  }

  /**
   * Open a streaming exec (Containers T6a). Holds one connection reference
   * while the stream is open; the reference is released exactly once on
   * stream end, error, or stop().
   */
  async execStream(serverId: string, command: string): Promise<ExecStreamHandle> {
    const connection = await this.acquire(serverId);
    let released = false;
    const releaseOnce = (): void => {
      if (released) return;
      released = true;
      this.release(serverId);
    };
    try {
      const handle = await connection.execStream(command);
      handle.onClose(() => releaseOnce());
      return handle;
    } catch (error) {
      releaseOnce();
      throw error;
    }
  }

  /** Close and drop one connection. */
  async close(serverId: string): Promise<void> {
    const entry = this.pool.get(serverId);
    if (!entry) return;
    this.pool.delete(serverId);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    try {
      await entry.connection.close();
    } catch {
      // best effort
    }
  }

  /**
   * Close every pooled connection. The manager REMAINS usable (next
   * acquire reconnects) — this is what backup import wants after server
   * records are replaced wholesale.
   */
  async closeAll(): Promise<void> {
    const ids = [...this.pool.keys()];
    await Promise.all(ids.map((id) => this.close(id)));
  }

  /** Permanently close: pooled connections closed, acquire() rejects. */
  async shutdown(): Promise<void> {
    this.closed = true;
    await this.closeAll();
  }

  /* ------------------------------------------------------------------ */
  /* Resolution                                                          */
  /* ------------------------------------------------------------------ */

  resolveServer(id: string): ServerProfile | null {
    return this.store.data.servers.find((s) => s.id === id) ?? null;
  }

  private createConnection(server: ServerProfile): SshConnection {
    const store = this.store;
    // Live view, not a snapshot: accepting a host key (or a store
    // replace()) must be visible to already-pooled connections.
    const knownHostsState = {
      get knownHosts() {
        return store.data.knownHosts;
      },
    };
    return new SshConnection({
      server,
      resolveServer: (id) => this.resolveServer(id),
      resolveProxy: (id) =>
        this.store.data.proxyProfiles.find((p) => p.id === id) ?? null,
      resolveSecret: (ref) => {
        try {
          return this.secrets.get(ref);
        } catch (error) {
          // Locked/broken secret store: surface it, but never log values.
          this.logger.warn("Secret resolution failed", {
            ref,
            error: error instanceof Error ? error.message : String(error),
          });
          return null;
        }
      },
      knownHostsState,
      logger: this.logger,
      ...(this.connectTimeoutMs !== undefined
        ? { connectTimeoutMs: this.connectTimeoutMs }
        : {}),
    });
  }
}
