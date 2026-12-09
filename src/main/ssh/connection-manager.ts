import { MeridianError } from "../../shared/ipc";
import type { PersistedState, ServerProfile } from "../../shared/types";
import type { SecretStore } from "../store/secrets";
import type { JsonStore } from "../store/store";
import type { ClientChannel, SFTPWrapper } from "ssh2";
import { SshConnection } from "./connection";
import type {
  ExecOptions,
  ExecResult,
  ExecStreamHandle,
  ShellOptions,
  SshLogger,
} from "./connection";
import { isChannelOpenFailure } from "./errors";
import type { AuthPromptBroker } from "./auth-prompt";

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
  /** Max pooled connections per server. Default 4. */
  maxConnectionsPerServer?: number;
  /** Soft session-channel limit per connection before growing the pool.
   * Default 8. A lower server limit learned from channel-open failures
   * takes precedence. */
  sessionsPerConnection?: number;
  /** Test seam: factory for pooled connections (defaults to SshConnection). */
  createConnection?: (server: ServerProfile) => SshConnection;
  /** T12b: broker for interactive sign-in prompts on new connections. */
  authPromptBroker?: AuthPromptBroker;
}

export const DEFAULT_IDLE_MS = 5 * 60 * 1000;
export const DEFAULT_MAX_CONNECTIONS_PER_SERVER = 4;
export const DEFAULT_SESSIONS_PER_CONNECTION = 8;

interface PoolEntry {
  connection: SshConnection;
  refs: number;
  /** Session leases acquired but whose channel has not opened yet. Counted
   *  with openSessionCount for placement so concurrent acquires spread. */
  reserved: number;
  idleTimer: NodeJS.Timeout | null;
  connecting: Promise<SshConnection> | null;
}

interface ServerPool {
  entries: PoolEntry[];
  /** Server session limit learned from a channel-open failure, if any. */
  learnedLimit: number | null;
}

export interface AcquireOptions {
  /** True when the caller will open a session channel (exec/shell/SFTP) on
   *  this connection — the default. False for tunnels, whose forwardOut
   *  channels are not session channels (they still hold a reference). */
  countsAsSession?: boolean;
  /** T12b: true only for direct user actions; default non-interactive. */
  interactive?: boolean;
}

/**
 * A held reference to one specific pooled connection. `release()` is
 * idempotent and releases against the connection this lease was acquired
 * from — never by server id alone.
 */
export interface ConnectionLease {
  readonly connection: SshConnection;
  release(): void;
  /** Mark that the session channel this lease reserved has now opened, so
   *  placement accounting hands over from the reservation to the
   *  connection's own open-session count. Idempotent. */
  markChannelOpen(): void;
}

class LeaseImpl implements ConnectionLease {
  private released = false;
  private channelOpenMarked = false;

  constructor(
    readonly connection: SshConnection,
    private readonly onMarkOpen: () => void,
    private readonly onRelease: () => void,
  ) {}

  markChannelOpen(): void {
    if (this.released || this.channelOpenMarked) return;
    this.channelOpenMarked = true;
    this.onMarkOpen();
  }

  release(): void {
    if (this.released) return;
    this.released = true;
    this.onRelease();
  }
}

/**
 * A small pool of connections per server (default max 4), each counting its
 * open session channels. New session channels go to the least-loaded
 * connection; at the soft limit (default 8, or a lower server limit learned
 * from channel-open failures) a new connection is opened with the same
 * auth/host-key/proxy handling. Reference counting and idle close are per
 * connection. `exec`/`execStream` signatures are unchanged.
 */
export class ConnectionManager {
  private readonly store: JsonStore<PersistedState>;
  private readonly secrets: SecretStore;
  private readonly logger: SshLogger;
  private readonly idleMs: number;
  private readonly connectTimeoutMs?: number;
  private readonly maxConnectionsPerServer: number;
  private readonly sessionsPerConnection: number;
  private readonly createConnectionFn?: (server: ServerProfile) => SshConnection;
  private authPromptBroker?: AuthPromptBroker;
  private readonly pool = new Map<string, ServerPool>();
  private closed = false;

  constructor(deps: ConnectionManagerDeps) {
    this.store = deps.store;
    this.secrets = deps.secrets;
    this.logger = deps.logger;
    this.idleMs = deps.idleMs ?? DEFAULT_IDLE_MS;
    this.connectTimeoutMs = deps.connectTimeoutMs;
    this.maxConnectionsPerServer = Math.max(
      1,
      Math.floor(deps.maxConnectionsPerServer ?? DEFAULT_MAX_CONNECTIONS_PER_SERVER),
    );
    this.sessionsPerConnection = Math.max(
      1,
      Math.floor(deps.sessionsPerConnection ?? DEFAULT_SESSIONS_PER_CONNECTION),
    );
    this.createConnectionFn = deps.createConnection;
    this.authPromptBroker = deps.authPromptBroker;
  }

  /** T12b: attach the sign-in prompt broker to future connections. */
  setAuthPromptBroker(broker: AuthPromptBroker): void {
    this.authPromptBroker = broker;
  }

  /* ------------------------------------------------------------------ */
  /* Introspection (additive; used by tests/diagnostics)                 */
  /* ------------------------------------------------------------------ */

  /** Number of pooled connections for a server (0 when none/unknown). */
  connectionCount(serverId: string): number {
    return this.liveEntries(serverId).length;
  }

  /** Total connection references held across the server's pool. */
  refCount(serverId: string): number {
    return this.liveEntries(serverId).reduce((sum, e) => sum + e.refs, 0);
  }

  /** Total open session channels across the server's pool. */
  sessionCount(serverId: string): number {
    return this.liveEntries(serverId).reduce(
      (sum, e) => sum + Math.max(0, e.connection.openSessionCount),
      0,
    );
  }

  /** Learned per-connection session limit for a server, if any. */
  learnedSessionLimit(serverId: string): number | null {
    return this.pool.get(serverId)?.learnedLimit ?? null;
  }

  /* ------------------------------------------------------------------ */
  /* Acquire / release                                                   */
  /* ------------------------------------------------------------------ */

  /**
   * Acquire a lease on the least-loaded suitable connection for the server,
   * opening a new pooled connection when every existing one is at the
   * effective soft limit and the pool is not full. The lease must be
   * released (exactly the connection it references) by the caller.
   */
  async acquire(
    serverId: string,
    options: AcquireOptions = {},
  ): Promise<ConnectionLease> {
    const entry = await this.acquireEntry(serverId, {
      countsAsSession: options.countsAsSession !== false,
      exclude: null,
      interactive: options.interactive === true,
    });
    return entry.lease;
  }

  private async acquireEntry(
    serverId: string,
    opts: {
      countsAsSession: boolean;
      exclude: Set<PoolEntry> | null;
      interactive?: boolean;
    },
  ): Promise<{ entry: PoolEntry; lease: ConnectionLease }> {
    if (this.closed)
      throw new MeridianError("CANCELLED", "Connection manager is closed");
    const server = this.resolveServer(serverId);
    if (!server)
      throw new MeridianError("NOT_FOUND", `Server '${serverId}' was not found`);

    const pool = this.getPool(serverId);
    // Prune connections closed underneath us (idle close raced an acquire,
    // or update/delete closed them): replace, don't resurrect.
    pool.entries = pool.entries.filter((e) => e.connection.status !== "closed");

    const entry = this.pickEntry(pool, server, opts.exclude);
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    entry.refs += 1;
    if (opts.countsAsSession) entry.reserved += 1;

    let reservationPending = opts.countsAsSession;
    const dropReservation = (): void => {
      if (!reservationPending) return;
      reservationPending = false;
      entry.reserved = Math.max(0, entry.reserved - 1);
    };
    const lease = new LeaseImpl(
      entry.connection,
      // Reservation hands over to the connection's own session count.
      () => dropReservation(),
      () => {
        entry.refs = Math.max(0, entry.refs - 1);
        dropReservation();
        this.scheduleIdleClose(pool, entry);
      },
    );

    if (entry.connection.status !== "ready") {
      if (!entry.connecting) {
        const connection = entry.connection;
        entry.connecting = connection
          .connect({ interactive: opts.interactive === true })
          .then(
            () => connection,
            (error: unknown) => {
              // A failed connection is not pooled. Other entries of this
              // server (and the learned limit) are untouched: an additional
              // connection's auth/host-key failure surfaces as this
              // acquire's error without marking the server untrusted.
              this.removeEntry(pool, entry);
              throw error;
            },
          );
      }
      const connecting = entry.connecting;
      try {
        await connecting;
      } catch (error) {
        lease.release();
        throw error;
      } finally {
        // Identity guard: a newer attempt may have replaced this one.
        if (entry.connecting === connecting) entry.connecting = null;
      }
      if (entry.connection.status === "closed") {
        lease.release();
        throw new MeridianError(
          "CANCELLED",
          `Connection to '${serverId}' was closed while connecting`,
        );
      }
    }

    return { entry, lease };
  }

  /** Convenience: acquire + exec + release. Retries once per other pooled
   *  connection (opening one if allowed) when a channel-open failure shows
   *  the server's session limit was hit before the command started. */
  async exec(
    serverId: string,
    command: string,
    options: ExecOptions = {},
  ): Promise<ExecResult> {
    const tried = new Set<PoolEntry>();
    for (;;) {
      const { entry, lease } = await this.acquireEntry(serverId, {
        countsAsSession: true,
        exclude: tried,
        interactive: options.interactive === true,
      });
      tried.add(entry);
      try {
        return await entry.connection.exec(command, {
          ...options,
          // Without this hand-over a running exec would count twice (its
          // reservation plus the open channel) and grow the pool early.
          onChannelOpen: () => {
            lease.markChannelOpen();
            options.onChannelOpen?.();
          },
        });
      } catch (error) {
        if (this.shouldRetryOnAnother(serverId, entry, error, tried)) {
          continue;
        }
        throw error;
      } finally {
        lease.release();
      }
    }
  }

  /**
   * Open a streaming exec. Holds one connection reference while the stream
   * is open; the reference is released exactly once on stream end, error,
   * or stop(). Channel-open failures are retried on another connection
   * (the command never started).
   */
  async execStream(
    serverId: string,
    command: string,
    options: { interactive?: boolean } = {},
  ): Promise<ExecStreamHandle> {
    const tried = new Set<PoolEntry>();
    for (;;) {
      const { entry, lease } = await this.acquireEntry(serverId, {
        countsAsSession: true,
        exclude: tried,
        interactive: options.interactive === true,
      });
      tried.add(entry);
      let released = false;
      const releaseOnce = (): void => {
        if (released) return;
        released = true;
        lease.release();
      };
      try {
        const handle = await entry.connection.execStream(command);
        lease.markChannelOpen();
        handle.onClose(() => releaseOnce());
        return handle;
      } catch (error) {
        releaseOnce();
        if (this.shouldRetryOnAnother(serverId, entry, error, tried)) {
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * Open a shell channel with pool placement and channel-open retry.
   * The caller holds the returned lease for the channel's lifetime and
   * releases it when the channel ends.
   */
  async openShell(
    serverId: string,
    options: ShellOptions = {},
  ): Promise<{ lease: ConnectionLease; channel: ClientChannel }> {
    const tried = new Set<PoolEntry>();
    for (;;) {
      const { entry, lease } = await this.acquireEntry(serverId, {
        countsAsSession: true,
        exclude: tried,
        interactive: options.interactive === true,
      });
      tried.add(entry);
      try {
        const channel = await entry.connection.openShell(options);
        lease.markChannelOpen();
        return { lease, channel };
      } catch (error) {
        lease.release();
        if (this.shouldRetryOnAnother(serverId, entry, error, tried)) {
          continue;
        }
        throw error;
      }
    }
  }

  /**
   * Open an SFTP channel with pool placement and channel-open retry.
   * The caller holds the returned lease for the channel's lifetime.
   */
  async openSftp(
    serverId: string,
    options: { interactive?: boolean } = {},
  ): Promise<{ lease: ConnectionLease; sftp: SFTPWrapper }> {
    const tried = new Set<PoolEntry>();
    for (;;) {
      const { entry, lease } = await this.acquireEntry(serverId, {
        countsAsSession: true,
        exclude: tried,
        interactive: options.interactive === true,
      });
      tried.add(entry);
      try {
        const sftp = await entry.connection.openSftp();
        lease.markChannelOpen();
        return { lease, sftp };
      } catch (error) {
        lease.release();
        if (this.shouldRetryOnAnother(serverId, entry, error, tried)) {
          continue;
        }
        throw error;
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Placement                                                           */
  /* ------------------------------------------------------------------ */

  private effectiveLimit(pool: ServerPool): number {
    return pool.learnedLimit ?? this.sessionsPerConnection;
  }

  private loadOf(entry: PoolEntry): number {
    return Math.max(0, entry.connection.openSessionCount) + Math.max(0, entry.reserved);
  }

  private pickEntry(
    pool: ServerPool,
    server: ServerProfile,
    exclude: Set<PoolEntry> | null,
  ): PoolEntry {
    const limit = this.effectiveLimit(pool);
    const candidates = pool.entries.filter((e) => !(exclude?.has(e) ?? false));
    const below = candidates.filter((e) => this.loadOf(e) < limit);
    if (below.length > 0) return this.leastLoaded(below);
    if (candidates.length === 0) {
      // Every entry was excluded (retry path): grow if allowed, otherwise
      // fall back to the least-loaded entry overall.
      if (pool.entries.length < this.maxConnectionsPerServer) {
        return this.createEntry(pool, server);
      }
      return this.leastLoaded(pool.entries);
    }
    if (pool.entries.length < this.maxConnectionsPerServer) {
      // All candidates at/over the soft limit and the pool can grow.
      return this.createEntry(pool, server);
    }
    // Pool full and every connection at/over the soft limit: the hard
    // limit is the server's business — use the least-loaded one.
    return this.leastLoaded(candidates);
  }

  private leastLoaded(entries: PoolEntry[]): PoolEntry {
    let best = entries[0]!;
    for (const entry of entries) {
      if (this.loadOf(entry) < this.loadOf(best)) best = entry;
    }
    return best;
  }

  private createEntry(pool: ServerPool, server: ServerProfile): PoolEntry {
    const connection = this.createConnection(server);
    const entryEntry: PoolEntry = {
      connection,
      refs: 0,
      reserved: 0,
      idleTimer: null,
      connecting: null,
    };
    pool.entries.push(entryEntry);
    // Learn lower server limits from direct (non-manager) channel opens too.
    const maybe = connection as unknown as {
      onChannelOpenFailure?: (h: (n: number) => void) => unknown;
    };
    if (typeof maybe.onChannelOpenFailure === "function") {
      maybe.onChannelOpenFailure((openSessions) => {
        this.learnLimit(pool, openSessions);
      });
    }
    return entryEntry;
  }

  private learnLimit(pool: ServerPool, openSessions: number): void {
    if (!Number.isFinite(openSessions) || openSessions <= 0) return;
    pool.learnedLimit = Math.max(1, Math.floor(openSessions));
  }

  private shouldRetryOnAnother(
    serverId: string,
    entry: PoolEntry,
    error: unknown,
    tried: Set<PoolEntry>,
  ): boolean {
    if (!isChannelOpenFailure(error)) return false;
    const pool = this.pool.get(serverId);
    if (!pool) return false;
    // Learn from the connection that just failed: its other open sessions
    // are the server's limit (never below 1).
    // With no counted sessions there is nothing to learn (never invent a
    // limit of 0), but another connection may still accept the channel.
    const others = Math.max(0, entry.connection.openSessionCount);
    if (others > 0) this.learnLimit(pool, others);
    const candidates = this.liveEntries(serverId).filter((e) => !tried.has(e));
    if (candidates.length > 0) return true;
    return pool.entries.length < this.maxConnectionsPerServer;
  }

  /* ------------------------------------------------------------------ */
  /* Idle close / removal                                                */
  /* ------------------------------------------------------------------ */

  private getPool(serverId: string): ServerPool {
    let pool = this.pool.get(serverId);
    if (!pool) {
      pool = { entries: [], learnedLimit: null };
      this.pool.set(serverId, pool);
    }
    return pool;
  }

  private liveEntries(serverId: string): PoolEntry[] {
    const pool = this.pool.get(serverId);
    if (!pool) return [];
    return pool.entries.filter((e) => e.connection.status !== "closed");
  }

  private removeEntry(pool: ServerPool, entry: PoolEntry): void {
    const index = pool.entries.indexOf(entry);
    if (index >= 0) pool.entries.splice(index, 1);
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private scheduleIdleClose(pool: ServerPool, entry: PoolEntry): void {
    if (entry.refs > 0) return;
    if (!pool.entries.includes(entry)) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null;
      if (entry.refs > 0) return;
      if (!pool.entries.includes(entry)) return;
      const isFirst = pool.entries[0] === entry;
      if (!isFirst && Math.max(0, entry.connection.openSessionCount) > 0) {
        // Extra connection still carrying channels: re-check after idle.
        this.scheduleIdleClose(pool, entry);
        return;
      }
      this.removeEntry(pool, entry);
      void entry.connection.close().catch(() => undefined);
    }, this.idleMs);
    entry.idleTimer.unref?.();
  }

  /* ------------------------------------------------------------------ */
  /* Close                                                               */
  /* ------------------------------------------------------------------ */

  /** Close and drop every pooled connection for one server. */
  async close(serverId: string): Promise<void> {
    const pool = this.pool.get(serverId);
    if (!pool) return;
    this.pool.delete(serverId);
    const entries = pool.entries;
    pool.entries = [];
    for (const entry of entries) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    await Promise.all(
      entries.map(async (entry) => {
        try {
          await entry.connection.close();
        } catch {
          // best effort
        }
      }),
    );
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
    if (this.createConnectionFn) {
      const connection = this.createConnectionFn(server);
      if (this.authPromptBroker) {
        const maybe = connection as unknown as {
          setAuthPromptBroker?: (b: AuthPromptBroker) => void;
        };
        if (typeof maybe.setAuthPromptBroker === "function") {
          maybe.setAuthPromptBroker(this.authPromptBroker);
        }
      }
      return connection;
    }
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
      ...(this.authPromptBroker ? { authPromptBroker: this.authPromptBroker } : {}),
    });
  }
}
