import { randomUUID } from "node:crypto";
import { connect as netConnect, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { Transform } from "node:stream";
import type { Duplex } from "node:stream";
import { MeridianError } from "../../shared/ipc";
import type { MeridianEvent } from "../../shared/ipc";
import type { TunnelInput } from "../../shared/schemas";
import type {
  PersistedState,
  Tunnel,
  TunnelRuntime,
  TunnelSnapshot,
} from "../../shared/types";
import type { SecretStore } from "../store/secrets";
import type { JsonStore } from "../store/store";
import type { SshConnection, SshLogger, TcpConnectionHandler } from "../ssh/connection";
import { ConnectionManager } from "../ssh/connection-manager";
import type { ConnectionLease } from "../ssh/connection-manager";
import { normalizeSshError } from "../ssh/errors";
import {
  SOCKS_CMD_CONNECT,
  SOCKS_METHOD_NONE_ACCEPTABLE,
  SOCKS_METHOD_NO_AUTH,
  SOCKS_REP_ADDRESS_TYPE_NOT_SUPPORTED,
  SOCKS_REP_COMMAND_NOT_SUPPORTED,
  SOCKS_REP_CONNECTION_REFUSED,
  SOCKS_REP_GENERAL_FAILURE,
  SOCKS_REP_HOST_UNREACHABLE,
  SOCKS_REP_NOT_ALLOWED,
  SOCKS_REP_SUCCESS,
  buildSocksGreetingReply,
  buildSocksReply,
  parseSocksGreeting,
  parseSocksRequest,
} from "./socks5";

/* -------------------------------------------------------------------------- */
/* Tunnels (T7b)                                                               */
/*                                                                             */
/* Field mapping (existing Tunnel type):                                       */
/*  - local    (-L): listen on bindHost:localPort locally; forwardOut to      */
/*    remoteHost:remotePort through the SSH connection.                       */
/*  - dynamic  (-D): listen on bindHost:localPort locally as a SOCKS5 server; */
/*    each CONNECT is forwarded with forwardOut to the requested target       */
/*    (remoteHost/remotePort are ignored for this type).                      */
/*  - remote   (-R): forwardIn on the *server* at bindHost:localPort;         */
/*    accepted channels are connected to a local socket at                    */
/*    remoteHost:remotePort.                                                  */
/* Counters: bytesIn = initiator→target bytes, bytesOut = target→initiator.  */
/*                                                                            */
/* SECURITY: a `dynamic` tunnel bound to 0.0.0.0 is an unauthenticated       */
/* SOCKS5 proxy reachable from the whole network — snapshots flag this via    */
/* `exposed: true` so the UI can warn. Deadlines: SOCKS handshake 10 s        */
/* (injected `handshakeTimeoutMs`), accept→channel 20 s                      */
/* (injected `forwardTimeoutMs`); timers cleared on every exit path.         */
/* -------------------------------------------------------------------------- */

export const TUNNEL_BIND_HOSTS = ["127.0.0.1", "::1", "localhost", "0.0.0.0"] as const;
export const TUNNEL_MAX_CONNECTIONS = 256;
export const TUNNEL_TRAFFIC_EMIT_INTERVAL_MS = 1000;
export const TUNNEL_RETRY_DELAYS_MS = [2_000, 4_000, 8_000, 16_000, 30_000] as const;
/** SOCKS greeting+request must complete within this of accepting the socket. */
export const TUNNEL_SOCKS_HANDSHAKE_TIMEOUT_MS = 10_000;
/** Socket-accept → outbound channel established, all tunnel types. */
export const TUNNEL_FORWARD_OUT_TIMEOUT_MS = 20_000;

const TUNNEL_TYPES = ["local", "remote", "dynamic"] as const;

/** Throttles traffic-counter events to at most one per interval. */
export class TrafficThrottler {
  private lastEmitAt = -Infinity;
  constructor(
    private readonly intervalMs: number = TUNNEL_TRAFFIC_EMIT_INTERVAL_MS,
    private readonly now: () => number = Date.now,
  ) {}
  shouldEmit(atMs?: number): boolean {
    return (atMs ?? this.now()) - this.lastEmitAt >= this.intervalMs;
  }
  mark(atMs?: number): void {
    this.lastEmitAt = atMs ?? this.now();
  }
  /** Returns true (and records the emit) when the caller should emit now. */
  tryEmit(atMs?: number): boolean {
    const at = atMs ?? this.now();
    if (at - this.lastEmitAt < this.intervalMs) return false;
    this.lastEmitAt = at;
    return true;
  }
}

/** One-shot deadline timer. `clear()` is idempotent and safe on every path. */
export class DeadlineTimer {
  private timer: NodeJS.Timeout | null = null;
  expired = false;

  constructor(ms: number, onExpire: () => void) {
    this.timer = setTimeout(() => {
      this.timer = null;
      this.expired = true;
      onExpire();
    }, ms);
    this.timer.unref?.();
  }

  clear(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  get active(): boolean {
    return this.timer !== null;
  }
}

export interface DeadlineOptions<T> {
  /** Called exactly once if the deadline fires first. */
  onTimeout?: () => void;
  /** Called with the value if the promise resolves after the deadline. */
  onLateResolve?: (value: T) => void;
  label?: string;
}

/**
 * Race `promise` against a deadline. On expiry the race rejects with
 * TIMEOUT immediately (the slot is freed) while the underlying promise is
 * left to settle into `onLateResolve` for cleanup. The timer is cleared on
 * every settle path.
 */
export function withDeadline<T>(
  promise: Promise<T>,
  ms: number,
  options: DeadlineOptions<T> = {},
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let expired = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      expired = true;
      try {
        options.onTimeout?.();
      } catch {
        // best effort
      }
      reject(
        new MeridianError(
          "TIMEOUT",
          `${options.label ?? "Operation"} timed out after ${ms} ms`,
        ),
      );
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => {
        if (expired) {
          try {
            options.onLateResolve?.(value);
          } catch {
            // best effort
          }
          return;
        }
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (expired || settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function saneTimeoutMs(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Validate + normalise a tunnel definition. Throws VALIDATION / NOT_FOUND /
 * CONFLICT. `bindHost` may be 0.0.0.0 only because the caller explicitly
 * puts it in the input (the allowlist is the explicit opt-in).
 */
export function validateTunnelInput(
  input: TunnelInput,
  servers: readonly { id: string }[],
  tunnels: readonly Tunnel[],
  excludeId?: string,
): TunnelInput {
  if (!input || typeof input !== "object") {
    throw new MeridianError("VALIDATION", "Tunnel input is required");
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name.length < 1 || name.length > 120) {
    throw new MeridianError("VALIDATION", "Tunnel name must be 1-120 characters");
  }
  if (typeof input.serverId !== "string" || input.serverId.length === 0) {
    throw new MeridianError("VALIDATION", "Tunnel serverId is required");
  }
  if (!servers.some((s) => s.id === input.serverId)) {
    throw new MeridianError("NOT_FOUND", `Server '${input.serverId}' was not found`);
  }
  if (!(TUNNEL_TYPES as readonly string[]).includes(input.type)) {
    throw new MeridianError("VALIDATION", `Invalid tunnel type: ${String(input.type)}`);
  }
  const rawBind = typeof input.bindHost === "string" ? input.bindHost.trim() : "";
  const bindHost = rawBind.toLowerCase() === "localhost" ? "localhost" : rawBind;
  if (!(TUNNEL_BIND_HOSTS as readonly string[]).includes(bindHost)) {
    throw new MeridianError(
      "VALIDATION",
      `Tunnel bind host must be one of ${TUNNEL_BIND_HOSTS.join(", ")}: ${rawBind}`,
    );
  }
  if (
    !Number.isInteger(input.localPort) ||
    input.localPort < 1 ||
    input.localPort > 65535
  ) {
    throw new MeridianError(
      "VALIDATION",
      `Tunnel local port must be an integer between 1 and 65535: ${String(input.localPort)}`,
    );
  }
  if (
    !Number.isInteger(input.remotePort) ||
    input.remotePort < 1 ||
    input.remotePort > 65535
  ) {
    throw new MeridianError(
      "VALIDATION",
      `Tunnel remote port must be an integer between 1 and 65535: ${String(input.remotePort)}`,
    );
  }
  const remoteHost =
    typeof input.remoteHost === "string" ? input.remoteHost.trim() : "";
  if (input.type !== "dynamic") {
    if (
      remoteHost.length === 0 ||
      remoteHost.length > 255 ||
      /[\s\p{Cc}]/u.test(remoteHost)
    ) {
      throw new MeridianError(
        "VALIDATION",
        "Tunnel remote host must be a non-empty host without whitespace",
      );
    }
  } else if (remoteHost.length > 255 || /[\s\p{Cc}]/u.test(remoteHost)) {
    throw new MeridianError(
      "VALIDATION",
      "Tunnel remote host must not contain whitespace",
    );
  }
  const duplicate = tunnels.some(
    (t) => t.id !== excludeId && t.name.trim().toLowerCase() === name.toLowerCase(),
  );
  if (duplicate) {
    throw new MeridianError("CONFLICT", `Tunnel name '${name}' already exists`);
  }
  return { ...input, name, bindHost, remoteHost };
}

function mapListenError(error: unknown, def: Tunnel): MeridianError {
  if (error instanceof MeridianError) return error;
  const shape =
    typeof error === "object" && error !== null
      ? (error as { code?: unknown; message?: unknown })
      : null;
  const code = typeof shape?.code === "string" ? shape.code : "";
  if (code === "EADDRINUSE") {
    return new MeridianError(
      "CONFLICT",
      `Port ${def.localPort} on ${def.bindHost} is already in use`,
    );
  }
  if (code === "EACCES" || code === "EPERM") {
    return new MeridianError(
      "PERMISSION_DENIED",
      `Permission denied binding ${def.bindHost}:${def.localPort}`,
    );
  }
  return normalizeSshError(error, {
    operation: "tunnel-listen",
    host: def.bindHost,
    port: def.localPort,
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/* -------------------------------------------------------------------------- */
/* Service                                                                     */
/* -------------------------------------------------------------------------- */

export type TunnelEventEmitter = (event: MeridianEvent) => void;

export interface TunnelServiceDeps {
  store: JsonStore<PersistedState>;
  secrets?: SecretStore;
  connectionManager?: ConnectionManager;
  logger: SshLogger;
  emit: TunnelEventEmitter;
  /** SOCKS handshake deadline (default 10 s). Injectable for tests. */
  handshakeTimeoutMs?: number;
  /** Accept→channel-established deadline (default 20 s). Injectable for tests. */
  forwardTimeoutMs?: number;
}

interface TunnelEntry {
  tunnelId: string;
  serverId: string;
  state: TunnelRuntime["state"];
  bytesIn: number;
  bytesOut: number;
  connections: number;
  error?: string;
  wantRunning: boolean;
  generation: number;
  server: Server | null;
  connection: SshConnection | null;
  lease: ConnectionLease | null;
  disconnectUnsub: (() => void) | null;
  remoteHandler: TcpConnectionHandler | null;
  sockets: Set<Duplex>;
  retryTimer: NodeJS.Timeout | null;
  retryAttempt: number;
  throttler: TrafficThrottler;
  starting: Promise<TunnelSnapshot> | null;
}

export class TunnelService {
  readonly store: JsonStore<PersistedState>;
  readonly logger: SshLogger;
  readonly emit: TunnelEventEmitter;
  readonly connectionManager: ConnectionManager;

  private readonly entries = new Map<string, TunnelEntry>();
  private closed = false;
  readonly handshakeTimeoutMs: number;
  readonly forwardTimeoutMs: number;

  constructor(deps: TunnelServiceDeps) {
    this.store = deps.store;
    this.logger = deps.logger;
    this.emit = deps.emit;
    this.handshakeTimeoutMs = saneTimeoutMs(
      deps.handshakeTimeoutMs,
      TUNNEL_SOCKS_HANDSHAKE_TIMEOUT_MS,
    );
    this.forwardTimeoutMs = saneTimeoutMs(
      deps.forwardTimeoutMs,
      TUNNEL_FORWARD_OUT_TIMEOUT_MS,
    );
    if (deps.connectionManager) {
      this.connectionManager = deps.connectionManager;
    } else if (deps.secrets) {
      this.connectionManager = new ConnectionManager({
        store: deps.store,
        secrets: deps.secrets,
        logger: deps.logger,
      });
    } else {
      throw new MeridianError(
        "VALIDATION",
        "TunnelService requires a connectionManager (or secrets to build one)",
      );
    }
  }

  /* ---------------------------------------------------------------------- */
  /* CRUD                                                                    */
  /* ---------------------------------------------------------------------- */

  list(): TunnelSnapshot[] {
    this.pruneMissingDefinitions();
    return this.snapshots();
  }

  async create(input: TunnelInput): Promise<TunnelSnapshot> {
    this.assertOpen();
    const state = this.store.data;
    const normalized = validateTunnelInput(input, state.servers, state.tunnels);
    const now = new Date().toISOString();
    const tunnel: Tunnel = {
      id: randomUUID(),
      name: normalized.name,
      serverId: normalized.serverId,
      type: normalized.type,
      bindHost: normalized.bindHost,
      localPort: normalized.localPort,
      remoteHost: normalized.remoteHost,
      remotePort: normalized.remotePort,
      autoStart: normalized.autoStart === true,
      createdAt: now,
      updatedAt: now,
    };
    this.store.update((draft) => {
      draft.tunnels.push(tunnel);
    });
    this.store.flush();
    this.ensureEntry(tunnel);
    this.emitChanged();
    if (tunnel.autoStart) {
      void this.start(tunnel.id).catch((error: unknown) => {
        this.logger.warn("Tunnel autoStart failed", {
          id: tunnel.id,
          error: errorMessage(error),
        });
      });
    }
    return this.snapshotFor(tunnel);
  }

  async update(id: string, input: TunnelInput): Promise<TunnelSnapshot> {
    this.assertOpen();
    const existing = this.findTunnel(id);
    if (!existing) throw new MeridianError("NOT_FOUND", `Tunnel '${id}' was not found`);
    const state = this.store.data;
    const normalized = validateTunnelInput(input, state.servers, state.tunnels, id);
    const entry = this.ensureEntry(existing);
    const wasRunning = entry.wantRunning;
    if (wasRunning) await this.stopEntry(entry);
    const now = new Date().toISOString();
    const updated: Tunnel = {
      ...existing,
      name: normalized.name,
      serverId: normalized.serverId,
      type: normalized.type,
      bindHost: normalized.bindHost,
      localPort: normalized.localPort,
      remoteHost: normalized.remoteHost,
      remotePort: normalized.remotePort,
      autoStart: normalized.autoStart === true,
      updatedAt: now,
    };
    this.store.update((draft) => {
      const index = draft.tunnels.findIndex((t) => t.id === id);
      if (index < 0)
        throw new MeridianError("NOT_FOUND", `Tunnel '${id}' was not found`);
      draft.tunnels[index] = updated;
    });
    this.store.flush();
    entry.serverId = updated.serverId;
    this.emitChanged();
    if (wasRunning) {
      return this.startAttempt(entry, false);
    }
    return this.snapshotFor(updated);
  }

  async remove(id: string): Promise<void> {
    this.assertOpen();
    const existing = this.findTunnel(id);
    if (!existing) throw new MeridianError("NOT_FOUND", `Tunnel '${id}' was not found`);
    const entry = this.entries.get(id);
    if (entry) await this.stopEntry(entry);
    this.entries.delete(id);
    this.store.update((draft) => {
      draft.tunnels = draft.tunnels.filter((t) => t.id !== id);
    });
    this.store.flush();
    this.emitChanged();
  }

  /* ---------------------------------------------------------------------- */
  /* Lifecycle                                                               */
  /* ---------------------------------------------------------------------- */

  async start(id: string): Promise<TunnelSnapshot> {
    this.assertOpen();
    const def = this.findTunnel(id);
    if (!def) throw new MeridianError("NOT_FOUND", `Tunnel '${id}' was not found`);
    const entry = this.ensureEntry(def);
    if (entry.starting) return entry.starting;
    if (entry.wantRunning && entry.state === "running") return this.snapshotFor(def);
    // A fresh explicit start supersedes any pending retry/backoff.
    this.cancelRetry(entry);
    entry.retryAttempt = 0;
    return this.startAttempt(entry, false);
  }

  async stop(id: string): Promise<TunnelSnapshot> {
    this.assertOpen();
    const def = this.findTunnel(id);
    if (!def) throw new MeridianError("NOT_FOUND", `Tunnel '${id}' was not found`);
    const entry = this.ensureEntry(def);
    await this.stopEntry(entry);
    return this.snapshotFor(def);
  }

  /** Start every autoStart tunnel (non-blocking; failures land in `error`). */
  async startAutoStart(): Promise<void> {
    for (const def of [...this.store.data.tunnels]) {
      if (!def.autoStart) continue;
      try {
        await this.start(def.id);
      } catch (error) {
        this.logger.warn("Tunnel autoStart failed", {
          id: def.id,
          error: errorMessage(error),
        });
      }
    }
  }

  /** Stop + forget every tunnel bound to a deleted server. */
  async handleServerDeleted(serverId: string): Promise<void> {
    const ids = new Set<string>();
    for (const def of this.store.data.tunnels) {
      if (def.serverId === serverId) ids.add(def.id);
    }
    for (const entry of this.entries.values()) {
      if (entry.serverId === serverId) ids.add(entry.tunnelId);
    }
    if (ids.size === 0) return;
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry) await this.stopEntry(entry);
      this.entries.delete(id);
    }
    // InventoryService.deleteServer already filters definitions; repeat
    // defensively so a direct handleServerDeleted call also cleans up.
    if (this.store.data.tunnels.some((t) => t.serverId === serverId)) {
      this.store.update((draft) => {
        draft.tunnels = draft.tunnels.filter((t) => t.serverId !== serverId);
      });
      this.store.flush();
    }
    this.emitChanged();
  }

  /** Stop every tunnel (definitions kept). Used after wholesale store swaps. */
  async stopAll(): Promise<void> {
    for (const entry of [...this.entries.values()]) {
      await this.stopEntry(entry);
    }
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const entry of [...this.entries.values()]) {
      await this.stopEntry(entry).catch(() => undefined);
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Start / stop internals                                                  */
  /* ---------------------------------------------------------------------- */

  private assertOpen(): void {
    if (this.closed) throw new MeridianError("CANCELLED", "Tunnel service is closed");
  }

  private findTunnel(id: string): Tunnel | null {
    return this.store.data.tunnels.find((t) => t.id === id) ?? null;
  }

  private ensureEntry(def: Tunnel): TunnelEntry {
    let entry = this.entries.get(def.id);
    if (!entry) {
      entry = {
        tunnelId: def.id,
        serverId: def.serverId,
        state: "stopped",
        bytesIn: 0,
        bytesOut: 0,
        connections: 0,
        wantRunning: false,
        generation: 0,
        server: null,
        connection: null,
        lease: null,
        disconnectUnsub: null,
        remoteHandler: null,
        sockets: new Set(),
        retryTimer: null,
        retryAttempt: 0,
        throttler: new TrafficThrottler(),
        starting: null,
      };
      this.entries.set(def.id, entry);
    }
    entry.serverId = def.serverId;
    return entry;
  }

  private async startAttempt(
    entry: TunnelEntry,
    isRetry: boolean,
  ): Promise<TunnelSnapshot> {
    const attempt = this.doStartAttempt(entry, isRetry);
    entry.starting = attempt;
    try {
      return await attempt;
    } finally {
      if (entry.starting === attempt) entry.starting = null;
    }
  }

  private async doStartAttempt(
    entry: TunnelEntry,
    isRetry: boolean,
  ): Promise<TunnelSnapshot> {
    this.assertOpenForAttempt(entry);
    const def = this.findTunnel(entry.tunnelId);
    if (!def)
      throw new MeridianError("NOT_FOUND", `Tunnel '${entry.tunnelId}' was not found`);
    const generation = entry.generation;
    entry.wantRunning = true;
    entry.state = "starting";
    delete entry.error;
    this.emitChanged();

    let lease: ConnectionLease;
    let connection: SshConnection;
    try {
      // Tunnels hold a reference but their forwardOut channels are not
      // session channels, so they do not reserve a session slot.
      lease = await this.connectionManager.acquire(def.serverId, {
        countsAsSession: false,
      });
      connection = lease.connection;
    } catch (error) {
      const normalized =
        error instanceof MeridianError
          ? error
          : normalizeSshError(error, {
              operation: "tunnel-connect",
              host: def.serverId,
            });
      if (this.isStale(entry, generation)) throw normalized;
      entry.state = "error";
      entry.error = normalized.message;
      this.emitChanged();
      if (isRetry) this.scheduleRetry(entry);
      throw normalized;
    }
    if (this.isStale(entry, generation)) {
      lease.release();
      const current = this.findTunnel(entry.tunnelId) ?? def;
      return this.snapshotFor(current);
    }
    entry.connection = connection;
    entry.lease = lease;
    const captured = connection;
    entry.disconnectUnsub = connection.onDisconnect(() => {
      void this.handleConnectionDrop(entry, generation, captured);
    });

    try {
      if (def.type === "remote") {
        const handler: TcpConnectionHandler = (details, accept, reject) => {
          this.handleRemoteConnection(entry, generation, details, accept, reject);
        };
        entry.remoteHandler = handler;
        await connection.forwardIn(def.bindHost, def.localPort, handler);
      } else {
        const server = createServer((socket) => {
          if (def.type === "dynamic") {
            void this.handleSocksSocket(entry, generation, connection, socket);
          } else {
            this.handleLocalSocket(entry, generation, connection, socket);
          }
        });
        entry.server = server;
        await this.listen(server, def);
      }
    } catch (error) {
      const normalized = mapListenError(error, def);
      const stale = this.isStale(entry, generation);
      await this.cleanupRuntime(entry);
      if (stale) {
        const current = this.findTunnel(entry.tunnelId) ?? def;
        entry.state = "stopped";
        return this.snapshotFor(current);
      }
      entry.state = "error";
      entry.error = normalized.message;
      this.emitChanged();
      if (isRetry) this.scheduleRetry(entry);
      throw normalized;
    }

    if (this.isStale(entry, generation)) {
      await this.cleanupRuntime(entry);
      entry.state = "stopped";
      const current = this.findTunnel(entry.tunnelId) ?? def;
      return this.snapshotFor(current);
    }
    entry.state = "running";
    entry.bytesIn = 0;
    entry.bytesOut = 0;
    entry.connections = 0;
    entry.retryAttempt = 0;
    delete entry.error;
    this.emitChanged();
    const current = this.findTunnel(entry.tunnelId) ?? def;
    return this.snapshotFor(current);
  }

  private assertOpenForAttempt(_entry: TunnelEntry): void {
    if (this.closed) throw new MeridianError("CANCELLED", "Tunnel service is closed");
  }

  private isStale(entry: TunnelEntry, generation: number): boolean {
    return entry.generation !== generation || !entry.wantRunning || this.closed;
  }

  private listen(server: Server, def: Tunnel): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const onError = (error: Error): void => {
        if (settled) {
          this.logger.warn("Tunnel listener error", {
            id: def.id,
            error: errorMessage(error),
          });
          return;
        }
        settled = true;
        reject(error);
      };
      server.once("error", onError);
      server.listen(def.localPort, def.bindHost, () => {
        if (settled) return;
        settled = true;
        server.removeListener("error", onError);
        server.on("error", (error: Error) => {
          this.logger.warn("Tunnel listener error", {
            id: def.id,
            error: errorMessage(error),
          });
        });
        resolve();
      });
    });
  }

  private async stopEntry(entry: TunnelEntry): Promise<void> {
    entry.wantRunning = false;
    entry.generation += 1;
    this.cancelRetry(entry);
    entry.retryAttempt = 0;
    await this.cleanupRuntime(entry);
    entry.state = "stopped";
    delete entry.error;
    this.emitChanged();
  }

  private cancelRetry(entry: TunnelEntry): void {
    if (entry.retryTimer) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = null;
    }
  }

  private scheduleRetry(entry: TunnelEntry): void {
    if (this.closed || !entry.wantRunning) return;
    this.cancelRetry(entry);
    const delay =
      TUNNEL_RETRY_DELAYS_MS[
        Math.min(entry.retryAttempt, TUNNEL_RETRY_DELAYS_MS.length - 1)
      ]!;
    entry.retryAttempt += 1;
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      if (this.closed || !entry.wantRunning) return;
      void this.startAttempt(entry, true).catch(() => undefined);
    }, delay);
    entry.retryTimer.unref?.();
  }

  private async handleConnectionDrop(
    entry: TunnelEntry,
    generation: number,
    connection: SshConnection,
  ): Promise<void> {
    if (entry.generation !== generation || !entry.wantRunning || this.closed) return;
    if (entry.connection !== connection) return;
    if (entry.state !== "running" && entry.state !== "starting") return;
    const reason =
      connection.lastError?.message ?? `SSH connection to ${entry.serverId} dropped`;
    entry.state = "error";
    entry.error = reason;
    await this.cleanupRuntime(entry);
    // cleanupRuntime does not bump generation, so the retry still owns it.
    entry.state = "error";
    entry.error = reason;
    this.emitChanged();
    this.scheduleRetry(entry);
  }

  /** Close listener/sockets, undo remote forward, release the ref exactly once. */
  private async cleanupRuntime(entry: TunnelEntry): Promise<void> {
    this.cancelRetry(entry);
    if (entry.disconnectUnsub) {
      entry.disconnectUnsub();
      entry.disconnectUnsub = null;
    }
    const def = this.findTunnel(entry.tunnelId);
    if (entry.remoteHandler && entry.connection) {
      try {
        await entry.connection.unforwardIn(
          def?.bindHost ?? "127.0.0.1",
          def?.localPort ?? 0,
          entry.remoteHandler,
        );
      } catch {
        // best effort — the connection may already be gone
      }
      entry.remoteHandler = null;
    }
    for (const socket of [...entry.sockets]) {
      try {
        socket.destroy();
      } catch {
        // best effort
      }
    }
    entry.sockets.clear();
    if (entry.server) {
      const server = entry.server;
      entry.server = null;
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
    if (entry.lease) {
      const lease = entry.lease;
      entry.lease = null;
      entry.connection = null;
      lease.release();
    } else {
      entry.connection = null;
    }
    entry.connections = 0;
  }

  /* ---------------------------------------------------------------------- */
  /* Connection handling                                                     */
  /* ---------------------------------------------------------------------- */

  private noteTraffic(entry: TunnelEntry): void {
    if (entry.throttler.tryEmit()) this.emitChanged();
  }

  private beginConnection(entry: TunnelEntry): boolean {
    if (entry.connections >= TUNNEL_MAX_CONNECTIONS) return false;
    entry.connections += 1;
    return true;
  }

  private endConnection(entry: TunnelEntry): void {
    entry.connections = Math.max(0, entry.connections - 1);
    this.noteTraffic(entry);
  }

  private handleLocalSocket(
    entry: TunnelEntry,
    generation: number,
    connection: SshConnection,
    socket: Socket,
  ): void {
    const def = this.findTunnel(entry.tunnelId);
    if (!def || this.isStale(entry, generation) || !this.beginConnection(entry)) {
      socket.destroy();
      return;
    }
    entry.sockets.add(socket);
    socket.once("close", () => entry.sockets.delete(socket));
    socket.once("error", () => undefined);
    let ended = false;
    const endOnce = (): void => {
      if (ended) return;
      ended = true;
      this.endConnection(entry);
    };
    void (async (): Promise<void> => {
      try {
        const channel = await withDeadline(
          connection.forwardOut(def.remoteHost, def.remotePort),
          this.forwardTimeoutMs,
          {
            label: "forwardOut",
            onTimeout: () => {
              try {
                socket.destroy();
              } catch {
                // best effort
              }
            },
            onLateResolve: (late) => {
              try {
                late.destroy();
              } catch {
                // best effort
              }
            },
          },
        );
        if (socket.destroyed || this.isStale(entry, generation)) {
          try {
            channel.destroy();
          } catch {
            // best effort
          }
          endOnce();
          return;
        }
        entry.sockets.add(channel);
        channel.once("close", () => entry.sockets.delete(channel));
        channel.once("error", () => undefined);
        await this.pipePair(entry, socket, channel);
        endOnce();
      } catch {
        try {
          socket.destroy();
        } catch {
          // best effort
        }
        endOnce();
      }
    })();
  }

  private handleRemoteConnection(
    entry: TunnelEntry,
    generation: number,
    _details: unknown,
    accept: () => import("ssh2").ClientChannel,
    reject: () => void,
  ): void {
    const def = this.findTunnel(entry.tunnelId);
    if (!def || this.isStale(entry, generation) || !this.beginConnection(entry)) {
      try {
        reject();
      } catch {
        // best effort
      }
      return;
    }
    let channel: import("ssh2").ClientChannel;
    try {
      channel = accept();
    } catch {
      this.endConnection(entry);
      return;
    }
    entry.sockets.add(channel);
    channel.once("close", () => entry.sockets.delete(channel));
    channel.once("error", () => undefined);
    const socket = netConnect(def.remotePort, def.remoteHost);
    entry.sockets.add(socket);
    socket.once("close", () => entry.sockets.delete(socket));
    let ended = false;
    let connectDeadline: DeadlineTimer | null = null;
    const endOnce = (): void => {
      connectDeadline?.clear();
      if (ended) return;
      ended = true;
      this.endConnection(entry);
    };
    // Accept→local-socket-established deadline (remote analogue of the
    // forwardOut deadline): a hung connect must not hold the slot forever.
    connectDeadline = new DeadlineTimer(this.forwardTimeoutMs, () => {
      try {
        socket.destroy();
      } catch {
        // best effort
      }
      try {
        channel.destroy();
      } catch {
        // best effort
      }
      endOnce();
    });
    socket.once("error", () => {
      try {
        channel.destroy();
      } catch {
        // best effort
      }
      endOnce();
    });
    socket.once("connect", () => {
      connectDeadline?.clear();
      if (this.isStale(entry, generation)) {
        try {
          socket.destroy();
          channel.destroy();
        } catch {
          // best effort
        }
        endOnce();
        return;
      }
      void this.pipePair(entry, channel, socket).finally(endOnce);
    });
  }

  private async handleSocksSocket(
    entry: TunnelEntry,
    generation: number,
    connection: SshConnection,
    socket: Socket,
  ): Promise<void> {
    if (!this.beginConnection(entry)) {
      socket.destroy();
      return;
    }
    entry.sockets.add(socket);
    socket.once("close", () => entry.sockets.delete(socket));
    socket.once("error", () => undefined);
    // NOTE: do not pause() here — a paused socket never emits the greeting
    // chunk our one-shot data listener waits for. With no flowing consumer
    // attached the stream stays effectively paused until pipePair resumes it.
    const acceptedAt = Date.now();
    let finished = false;
    let handshakeTimer: DeadlineTimer | null = null;
    const finish = (): void => {
      handshakeTimer?.clear();
      if (finished) return;
      finished = true;
      this.endConnection(entry);
    };
    // Handshake deadline: greeting + request within handshakeTimeoutMs of
    // connecting, otherwise destroy the socket and free the slot at once.
    handshakeTimer = new DeadlineTimer(this.handshakeTimeoutMs, () => {
      try {
        socket.destroy();
      } catch {
        // best effort
      }
      finish();
    });
    try {
      // --- greeting ---
      const greetingResult = await this.readSocksGreeting(socket);
      if (greetingResult === null) {
        finish();
        return;
      }
      const greeting = greetingResult.greeting;
      if (greeting === null || !greeting.methods.includes(SOCKS_METHOD_NO_AUTH)) {
        await this.writeAll(
          socket,
          buildSocksGreetingReply(SOCKS_METHOD_NONE_ACCEPTABLE),
        );
        socket.destroy();
        finish();
        return;
      }
      await this.writeAll(socket, buildSocksGreetingReply(SOCKS_METHOD_NO_AUTH));
      // --- request ---
      const requestResult = await this.readSocksRequest(socket, greetingResult.rest);
      if (requestResult === null) {
        finish();
        return;
      }
      const { request, rest } = requestResult;
      // Negotiation + request completed inside the deadline.
      handshakeTimer.clear();
      if (request.command !== SOCKS_CMD_CONNECT) {
        await this.writeAll(socket, buildSocksReply(SOCKS_REP_COMMAND_NOT_SUPPORTED));
        socket.destroy();
        finish();
        return;
      }
      let channel;
      try {
        // Deadline measured from accept: remaining budget after the handshake.
        const remainingMs = Math.max(
          1,
          this.forwardTimeoutMs - (Date.now() - acceptedAt),
        );
        channel = await withDeadline(
          connection.forwardOut(request.host, request.port),
          remainingMs,
          {
            label: "forwardOut",
            onTimeout: () => {
              try {
                socket.destroy();
              } catch {
                // best effort
              }
            },
            onLateResolve: (late) => {
              try {
                late.destroy();
              } catch {
                // best effort
              }
            },
          },
        );
      } catch (error) {
        if (!socket.destroyed) {
          const rep = this.socksErrorRep(error);
          await this.writeAll(socket, buildSocksReply(rep));
        }
        socket.destroy();
        finish();
        return;
      }
      if (this.isStale(entry, generation) || socket.destroyed) {
        try {
          channel.destroy();
        } catch {
          /* best effort */
        }
        socket.destroy();
        finish();
        return;
      }
      entry.sockets.add(channel);
      channel.once("close", () => entry.sockets.delete(channel));
      channel.once("error", () => undefined);
      await this.writeAll(socket, buildSocksReply(SOCKS_REP_SUCCESS));
      if (rest.length > 0) {
        entry.bytesIn += rest.length;
        this.noteTraffic(entry);
        await this.writeStream(channel, rest);
      }
      socket.resume();
      await this.pipePair(entry, socket, channel);
      finish();
    } catch {
      try {
        socket.destroy();
      } catch {
        /* best effort */
      }
      finish();
    }
  }

  private socksErrorRep(error: unknown): number {
    if (error instanceof MeridianError) {
      if (/refused|ECONNREFUSED/i.test(error.message))
        return SOCKS_REP_CONNECTION_REFUSED;
      if (/not allowed|forbidden/i.test(error.message)) return SOCKS_REP_NOT_ALLOWED;
      return SOCKS_REP_HOST_UNREACHABLE;
    }
    return SOCKS_REP_GENERAL_FAILURE;
  }

  /** Accumulate until the SOCKS greeting parses; greeting null = malformed. */
  private async readSocksGreeting(
    socket: Socket,
  ): Promise<{ greeting: ReturnType<typeof parseSocksGreeting>; rest: Buffer } | null> {
    let buffer: Buffer = Buffer.alloc(0);
    for (;;) {
      let parsed: ReturnType<typeof parseSocksGreeting> = null;
      try {
        parsed = parseSocksGreeting(buffer);
      } catch {
        return { greeting: null, rest: buffer };
      }
      if (parsed !== null) {
        return { greeting: parsed, rest: buffer.subarray(parsed.consumed) };
      }
      const chunk = await this.readChunk(socket);
      if (chunk === null) return null;
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 8192) return null;
    }
  }

  private async readSocksRequest(
    socket: Socket,
    initial: Buffer,
  ): Promise<{
    request: ReturnType<typeof parseSocksRequest> & object;
    rest: Buffer;
  } | null> {
    let buffer: Buffer = Buffer.from(initial);
    for (;;) {
      let parsed: ReturnType<typeof parseSocksRequest> = null;
      try {
        parsed = parseSocksRequest(buffer);
      } catch {
        await this.writeAll(
          socket,
          buildSocksReply(SOCKS_REP_ADDRESS_TYPE_NOT_SUPPORTED),
        );
        socket.destroy();
        return null;
      }
      if (parsed !== null) {
        return { request: parsed, rest: buffer.subarray(parsed.consumed) };
      }
      const chunk = await this.readChunk(socket);
      if (chunk === null) return null;
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 8192) return null;
    }
  }

  private readChunk(socket: Socket): Promise<Buffer | null> {
    return new Promise<Buffer | null>((resolve) => {
      let settled = false;
      const done = (value: Buffer | null): void => {
        if (settled) return;
        settled = true;
        socket.removeListener("data", onData);
        socket.removeListener("end", onEnd);
        socket.removeListener("error", onError);
        socket.removeListener("close", onClose);
        resolve(value);
      };
      const onData = (chunk: Buffer): void => done(chunk);
      const onEnd = (): void => done(null);
      const onError = (): void => done(null);
      const onClose = (): void => done(null);
      socket.once("data", onData);
      socket.once("end", onEnd);
      socket.once("error", onError);
      socket.once("close", onClose);
    });
  }

  private writeAll(socket: Socket, data: Buffer): Promise<void> {
    return new Promise<void>((resolve) => {
      try {
        if (socket.destroyed) {
          resolve();
          return;
        }
        socket.write(data, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  private writeStream(stream: Duplex, data: Buffer): Promise<void> {
    return new Promise<void>((resolve) => {
      try {
        if (!stream.write(data)) {
          stream.once("drain", () => resolve());
        } else {
          resolve();
        }
      } catch {
        resolve();
      }
    });
  }

  /**
   * Pipe both directions with byte counters. Uses `pipe` (backpressure-safe);
   * either side closing/erroring destroys the other. Resolves on settle.
   */
  private pipePair(entry: TunnelEntry, left: Duplex, right: Duplex): Promise<void> {
    return new Promise<void>((resolve) => {
      let settled = false;
      const leftToRight = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          entry.bytesIn += chunk.length;
          this.noteTraffic(entry);
          callback(null, chunk);
        },
      });
      const rightToLeft = new Transform({
        transform: (chunk: Buffer, _encoding, callback) => {
          entry.bytesOut += chunk.length;
          this.noteTraffic(entry);
          callback(null, chunk);
        },
      });
      const cleanup = (): void => {
        if (settled) return;
        settled = true;
        try {
          leftToRight.destroy();
        } catch {
          /* best effort */
        }
        try {
          rightToLeft.destroy();
        } catch {
          /* best effort */
        }
        try {
          left.destroy();
        } catch {
          /* best effort */
        }
        try {
          right.destroy();
        } catch {
          /* best effort */
        }
        resolve();
      };
      left.once("error", cleanup);
      right.once("error", cleanup);
      left.once("close", cleanup);
      right.once("close", cleanup);
      left.pipe(leftToRight).pipe(right);
      right.pipe(rightToLeft).pipe(left);
    });
  }

  /* ---------------------------------------------------------------------- */
  /* Snapshots                                                               */
  /* ---------------------------------------------------------------------- */

  private pruneMissingDefinitions(): void {
    const known = new Set(this.store.data.tunnels.map((t) => t.id));
    for (const entry of [...this.entries.values()]) {
      if (!known.has(entry.tunnelId)) {
        this.entries.delete(entry.tunnelId);
        void this.stopEntry(entry).catch(() => undefined);
      }
    }
  }

  private snapshots(): TunnelSnapshot[] {
    return this.store.data.tunnels.map((t) => this.snapshotFor(t));
  }

  private snapshotFor(def: Tunnel): TunnelSnapshot {
    const entry = this.entries.get(def.id);
    const runtime: TunnelRuntime = entry
      ? {
          tunnelId: def.id,
          state: entry.state,
          bytesIn: entry.bytesIn,
          bytesOut: entry.bytesOut,
          connections: entry.connections,
          ...(entry.error !== undefined ? { error: entry.error } : {}),
        }
      : { tunnelId: def.id, state: "stopped", bytesIn: 0, bytesOut: 0, connections: 0 };
    return { ...def, runtime, exposed: def.bindHost === "0.0.0.0" };
  }

  private emitChanged(): void {
    if (this.closed && this.entries.size === 0) return;
    try {
      this.emit({ type: "tunnels:changed", tunnels: this.snapshots() });
    } catch {
      // A broken listener must not break tunnel operations.
    }
  }
}
