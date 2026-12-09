import { MeridianError } from "../../shared/ipc";
import type { MeridianEvent } from "../../shared/ipc";
import { assessHealth } from "../../shared/metrics";
import type {
  MetricHistoryPoint,
  MetricSample,
  MonitoringState,
  PersistedState,
  ProcessInfo,
  ProcessSignal,
  ServerProfile,
  ServerRuntimeSnapshot,
  ServerStatus,
} from "../../shared/types";
import type { JsonStore } from "../store/store";
import type { SshLogger } from "../ssh/connection";
import type { ConnectionManager } from "../ssh/connection-manager";
import { isChannelOpenFailure, normalizeSshError } from "../ssh/errors";
import { NEEDS_SIGN_IN_MARKER } from "../ssh/auth-prompt";
import { PROCESS_SEARCH_COMMAND, buildCollectorCommand } from "./collector";
import { MetricsHistory } from "./history";
import {
  buildSample,
  filterProcesses,
  parseCollectorOutput,
  parseCustomMetrics,
  parsePsOutput,
  validateCollectorOutput,
} from "./parser";
import type { RawSnapshot } from "./parser";
import { VisibilityPauseTracker } from "./visibility";
import type { VisibilityPauseState, WindowVisibilityEvent } from "./visibility";
import { executeSignalProcess } from "./process-signal";

export type MetricsEventEmitter = (event: MeridianEvent) => void;

export type MetricsUpdateListener = (snapshot: ServerRuntimeSnapshot) => void;

export interface MetricsServiceDeps {
  store: JsonStore<PersistedState>;
  connectionManager: ConnectionManager;
  logger: SshLogger;
  emit: MetricsEventEmitter;
}

const COLLECT_TIMEOUT_MS = 20_000;
const COLLECT_MAX_BYTES = 2_000_000;
const SEARCH_TIMEOUT_MS = 10_000;
const SEARCH_MAX_BYTES = 4_000_000;
export const PROCESS_SEARCH_DEFAULT_LIMIT = 200;
export const PROCESS_SEARCH_MAX_LIMIT = 500;
const MAX_CONCURRENT_COLLECTIONS = 4;
const OFFLINE_AFTER_MS = 90_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const WATCH_INTERVAL_MS = 1000;
const SHUTDOWN_WAIT_MS = 3000;
const BLOCKED_CODES = new Set(["HOST_KEY_UNKNOWN", "HOST_KEY_MISMATCH", "AUTH_FAILED"]);

interface ServerRuntimeInternal {
  snapshot: ServerRuntimeSnapshot;
  previousRaw: RawSnapshot | null;
  timer: NodeJS.Timeout | null;
  inflight: Promise<void> | null;
  failures: number;
  blocked: boolean;
  lastSuccessAt: number | null;
  /** Set on resume(): staleness is measured from max(lastSuccessAt, resumedAt). */
  resumedAt: number | null;
  /** Fingerprint of the profile fields that affect monitoring. */
  profileFingerprint: string;
}

/**
 * Schedules periodic metrics collection for every server with
 * `metricsEnabled`, keeps per-server runtime snapshots + compact history,
 * and emits `metrics:update` / `monitoring:state` events. Reacts to
 * inventory/settings changes by watching the store (also covers backup
 * import, which replaces records wholesale).
 */
export class MetricsService {
  private readonly store: JsonStore<PersistedState>;
  private readonly connectionManager: ConnectionManager;
  private readonly logger: SshLogger;
  private readonly emit: MetricsEventEmitter;
  private readonly history: MetricsHistory;
  private readonly servers = new Map<string, ServerRuntimeInternal>();

  /**
   * Effective pause = user pause OR (pauseWhenHidden setting AND window
   * hidden). Tracked separately in {@link VisibilityPauseTracker} so a user
   * pause survives hide/show.
   */
  private readonly visibility: VisibilityPauseTracker;
  private readonly updateListeners = new Set<MetricsUpdateListener>();
  private shutDown = false;
  private watchTimer: NodeJS.Timeout | null = null;
  private lastWatchFingerprint = "";
  private lastMonitoringState: MonitoringState | null = null;

  private activeCollections = 0;
  private readonly collectionWaiters: Array<() => void> = [];

  constructor(deps: MetricsServiceDeps) {
    this.store = deps.store;
    this.connectionManager = deps.connectionManager;
    this.logger = deps.logger;
    this.emit = deps.emit;
    this.history = new MetricsHistory(
      this.store.data.settings.monitoring.historyPoints,
    );
    this.visibility = new VisibilityPauseTracker(
      this.store.data.settings.monitoring.pauseWhenHidden,
      (state) => this.applyVisibilityPause(state),
    );
    this.syncServers();
    this.startWatch();
  }

  /* ------------------------------------------------------------------ */
  /* Public API                                                          */
  /* ------------------------------------------------------------------ */

  getSnapshots(): ServerRuntimeSnapshot[] {
    this.syncServers();
    return [...this.servers.values()].map((entry) => ({ ...entry.snapshot }));
  }

  getHistory(serverId: string): MetricHistoryPoint[] {
    this.syncServers();
    return this.history.get(serverId);
  }

  getMonitoringState(): MonitoringState {
    this.syncServers();
    return this.computeMonitoringState();
  }

  /** Subscribe to runtime snapshot updates. Returns an unsubscribe fn. */
  onUpdate(listener: MetricsUpdateListener): () => void {
    this.updateListeners.add(listener);
    return () => {
      this.updateListeners.delete(listener);
    };
  }

  /** Effective paused state (user pause OR hidden pause). */
  isPaused(): boolean {
    return this.visibility.effectivelyPaused;
  }

  getVisibilityState(): VisibilityPauseState {
    return this.visibility.state;
  }

  /** Window visibility input (hide/minimize -> true, show/restore -> false). */
  setWindowHidden(hidden: boolean): MonitoringState {
    this.visibility.setWindowHidden(hidden);
    return this.getMonitoringState();
  }

  /** Feed an Electron window visibility event. */
  handleWindowEvent(event: WindowVisibilityEvent): MonitoringState {
    this.visibility.handleWindowEvent(event);
    return this.getMonitoringState();
  }

  /**
   * Apply the tracker's pauseWhenHidden setting from the store. Called from
   * sync so a settings change takes effect without a restart.
   */
  private syncVisibilitySetting(): void {
    this.visibility.setPauseWhenHidden(
      this.store.data.settings.monitoring.pauseWhenHidden,
    );
  }

  private applyVisibilityPause(state: VisibilityPauseState): void {
    if (this.shutDown) return;
    if (state.effectivelyPaused) {
      for (const entry of this.servers.values()) this.clearTimer(entry);
    } else {
      const resumedAt = Date.now();
      for (const [id, entry] of this.servers.entries()) {
        entry.resumedAt = resumedAt;
        this.schedule(id, this.jitteredIntervalMs());
      }
    }
    this.publishMonitoringState();
  }

  pause(): MonitoringState {
    this.visibility.setUserPaused(true);
    return this.publishMonitoringState();
  }

  resume(): MonitoringState {
    this.visibility.setUserPaused(false);
    this.syncServers();
    return this.publishMonitoringState();
  }

  setPaused(paused: boolean): MonitoringState {
    return paused ? this.pause() : this.resume();
  }

  /**
   * Send a signal to a remote process (B). The command is built only from
   * the validated pid integer and signal enum. Triggers a fire-and-forget
   * metrics refresh for the server after a successful delivery.
   */
  async signalProcess(
    serverId: string,
    pid: number,
    signal: ProcessSignal,
  ): Promise<{ delivered: true }> {
    const result = await executeSignalProcess(
      (command, options) => this.connectionManager.exec(serverId, command, options),
      pid,
      signal,
    );
    // Do not await: the process list will refresh on the next cycle.
    void this.refresh(serverId).catch(() => undefined);
    return result;
  }

  /**
   * On-demand process search (T9b): lists ALL processes on the server with
   * one fixed `ps` command (the query is never placed in a remote command)
   * and filters locally, so idle processes outside the collector's top-200
   * by CPU can be found. Sorted by CPU descending, then PID.
   */
  async searchProcesses(
    serverId: string,
    query: string,
    limit?: number,
  ): Promise<ProcessInfo[]> {
    if (typeof query !== "string" || /[\0\r\n]/.test(query)) {
      throw new MeridianError(
        "VALIDATION",
        "Process search query must not contain NUL or newline characters",
      );
    }
    const trimmed = query.trim();
    if (trimmed.length < 1 || trimmed.length > 200) {
      throw new MeridianError(
        "VALIDATION",
        "Process search query must be between 1 and 200 characters",
      );
    }
    let cap = PROCESS_SEARCH_DEFAULT_LIMIT;
    if (limit !== undefined) {
      if (!Number.isInteger(limit) || limit < 1 || limit > PROCESS_SEARCH_MAX_LIMIT) {
        throw new MeridianError(
          "VALIDATION",
          `Process search limit must be an integer between 1 and ${PROCESS_SEARCH_MAX_LIMIT}`,
        );
      }
      cap = limit;
    }
    const result = await this.connectionManager.exec(serverId, PROCESS_SEARCH_COMMAND, {
      timeoutMs: SEARCH_TIMEOUT_MS,
      maxBytes: SEARCH_MAX_BYTES,
    });
    const all = parsePsOutput(result.stdout);
    return filterProcesses(all, trimmed, cap);
  }

  /**
   * Collect now (one server, or all monitored servers). Clears any
   * auth/host-key block for the target. Collection failures are recorded
   * in runtime state; they do not throw.
   */
  async refresh(serverId?: string): Promise<void> {
    if (this.shutDown) return;
    this.syncServers();
    if (serverId !== undefined) {
      const entry = this.servers.get(serverId);
      if (!entry) {
        throw new MeridianError("NOT_FOUND", `Server '${serverId}' is not monitored`);
      }
      entry.blocked = false;
      entry.failures = 0;
      this.clearTimer(entry);
      await this.collect(serverId);
      return;
    }
    const ids = [...this.servers.keys()];
    await Promise.all(
      ids.map(async (id) => {
        const entry = this.servers.get(id);
        if (!entry) return;
        entry.blocked = false;
        entry.failures = 0;
        this.clearTimer(entry);
        await this.collect(id);
      }),
    );
  }

  /** Re-sync monitored servers/history capacity from the store immediately. */
  syncNow(): void {
    this.syncServers();
  }

  /**
   * Clear every timer and wait (bounded) for in-flight collections. The
   * wait is capped at {@link SHUTDOWN_WAIT_MS} so app quit is never delayed
   * by a slow exec; late results after shutdown are ignored. Leaves no
   * handles of its own.
   */
  async shutdown(): Promise<void> {
    this.shutDown = true;
    if (this.watchTimer) {
      clearTimeout(this.watchTimer);
      this.watchTimer = null;
    }
    for (const entry of this.servers.values()) this.clearTimer(entry);
    const pending = [...this.servers.values()]
      .map((entry) => entry.inflight)
      .filter((p): p is Promise<void> => p !== null);
    // Release semaphore waiters so queued collections can settle.
    while (this.collectionWaiters.length > 0) this.collectionWaiters.shift()?.();
    if (pending.length > 0) {
      let boundTimer: NodeJS.Timeout | null = null;
      const bound = new Promise<void>((resolve) => {
        boundTimer = setTimeout(resolve, SHUTDOWN_WAIT_MS);
      });
      try {
        await Promise.race([Promise.allSettled(pending).then(() => undefined), bound]);
      } finally {
        if (boundTimer) clearTimeout(boundTimer);
      }
    }
    this.servers.clear();
    this.history.clearAll();
    this.updateListeners.clear();
  }

  /* ------------------------------------------------------------------ */
  /* Synchronisation with the store                                      */
  /* ------------------------------------------------------------------ */

  private monitoredServers(): ServerProfile[] {
    return this.store.data.servers.filter((s) => s.metricsEnabled);
  }

  private computeMonitoringState(): MonitoringState {
    const settings = this.store.data.settings.monitoring;
    return {
      active: this.servers.size > 0,
      paused: this.isPaused(),
      intervalSeconds: settings.intervalSeconds,
      serversMonitored: this.servers.size,
    };
  }

  private publishMonitoringState(): MonitoringState {
    const state = this.computeMonitoringState();
    const prev = this.lastMonitoringState;
    if (
      prev === null ||
      prev.active !== state.active ||
      prev.paused !== state.paused ||
      prev.intervalSeconds !== state.intervalSeconds ||
      prev.serversMonitored !== state.serversMonitored
    ) {
      this.lastMonitoringState = state;
      if (!this.shutDown) this.emit({ type: "monitoring:state", state });
    }
    return state;
  }

  private fingerprint(): string {
    const settings = this.store.data.settings.monitoring;
    const parts = [
      `interval=${settings.intervalSeconds}`,
      `history=${settings.historyPoints}`,
      `paused=${this.isPaused()}`,
      `pauseWhenHidden=${settings.pauseWhenHidden}`,
      `windowHidden=${this.visibility.isWindowHidden}`,
    ];
    for (const server of this.store.data.servers) {
      parts.push(
        `${server.id}|${server.metricsEnabled ? 1 : 0}|${server.updatedAt}|${server.host}|${server.port}|${server.username}|${server.authType}|${server.keyId ?? ""}`,
      );
    }
    return parts.join(";");
  }

  private profileFingerprint(server: ServerProfile): string {
    return [
      server.updatedAt,
      server.host,
      String(server.port),
      server.username,
      server.authType,
      server.keyId ?? "",
      server.jumpServerId ?? "",
      server.proxyId ?? "",
    ].join("|");
  }

  private startWatch(): void {
    this.lastWatchFingerprint = this.fingerprint();
    const tick = (): void => {
      if (this.shutDown) return;
      const fp = this.fingerprint();
      if (fp !== this.lastWatchFingerprint) {
        this.lastWatchFingerprint = fp;
        this.syncServers();
      }
      this.checkStale();
      this.watchTimer = setTimeout(tick, WATCH_INTERVAL_MS);
      this.watchTimer.unref?.();
    };
    this.watchTimer = setTimeout(tick, WATCH_INTERVAL_MS);
    this.watchTimer.unref?.();
  }

  /** Sync monitored set, timers and history capacity from the store. */
  private syncServers(): void {
    if (this.shutDown) return;
    // Settings-driven pauseWhenHidden applies without a restart. This may
    // flip the effective pause, which pauses/resumes scheduling via callback.
    this.syncVisibilitySetting();
    const settings = this.store.data.settings.monitoring;
    this.history.setCapacity(settings.historyPoints);

    const monitored = this.monitoredServers();
    const monitoredIds = new Set(monitored.map((s) => s.id));

    // Drop removed / disabled servers: state, history and timers go away.
    for (const [id, entry] of [...this.servers.entries()]) {
      if (!monitoredIds.has(id)) {
        this.clearTimer(entry);
        this.servers.delete(id);
        this.history.clear(id);
      }
    }

    for (const server of monitored) {
      const fp = this.profileFingerprint(server);
      const existing = this.servers.get(server.id);
      if (!existing) {
        const entry: ServerRuntimeInternal = {
          snapshot: this.initialSnapshot(server.id),
          previousRaw: null,
          timer: null,
          inflight: null,
          failures: 0,
          blocked: false,
          lastSuccessAt: null,
          resumedAt: null,
          profileFingerprint: fp,
        };
        this.servers.set(server.id, entry);
        if (!this.isPaused()) this.schedule(server.id, this.jitteredIntervalMs());
      } else if (existing.profileFingerprint !== fp) {
        // Profile changed: unblock auth/host-key failures, reset backoff
        // and counters, and collect promptly with the new profile.
        existing.profileFingerprint = fp;
        existing.blocked = false;
        existing.failures = 0;
        existing.previousRaw = null;
        if (existing.snapshot.lastError !== undefined) {
          delete existing.snapshot.lastError;
        }
        delete existing.snapshot.needsSignIn;
        this.clearTimer(existing);
        if (!this.isPaused() && existing.inflight === null) {
          this.schedule(server.id, this.jitteredIntervalMs());
        }
      }
    }

    this.publishMonitoringState();
  }

  /** Staleness baseline: resume() grants a fresh 90 s grace window. */
  private staleBase(entry: ServerRuntimeInternal): number {
    return Math.max(entry.lastSuccessAt ?? 0, entry.resumedAt ?? 0);
  }

  private checkStale(): void {
    if (this.isPaused()) return;
    const now = Date.now();
    for (const entry of this.servers.values()) {
      const base = this.staleBase(entry);
      if (
        entry.snapshot.status === "online" &&
        base > 0 &&
        now - base > OFFLINE_AFTER_MS
      ) {
        this.setStatus(entry, "offline");
        this.emitUpdate(entry, null);
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Scheduling                                                          */
  /* ------------------------------------------------------------------ */

  private intervalMs(): number {
    const seconds = this.store.data.settings.monitoring.intervalSeconds;
    const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 5;
    return safe * 1000;
  }

  private jitteredIntervalMs(): number {
    const base = this.intervalMs();
    return base + Math.random() * Math.min(1000, base * 0.1);
  }

  private backoffDelayMs(failures: number): number {
    const exponent = Math.min(failures - 1, 10);
    const delay = this.intervalMs() * 2 ** exponent;
    return Math.min(MAX_BACKOFF_MS, Math.max(this.intervalMs(), delay));
  }

  private clearTimer(entry: ServerRuntimeInternal): void {
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  private schedule(serverId: string, delayMs: number): void {
    const entry = this.servers.get(serverId);
    if (!entry || this.shutDown || this.isPaused() || entry.blocked) return;
    this.clearTimer(entry);
    entry.timer = setTimeout(
      () => {
        entry.timer = null;
        void this.collect(serverId);
      },
      Math.max(0, delayMs),
    );
    entry.timer.unref?.();
  }

  /* ------------------------------------------------------------------ */
  /* Collection                                                          */
  /* ------------------------------------------------------------------ */

  private async acquireSlot(): Promise<void> {
    if (this.activeCollections < MAX_CONCURRENT_COLLECTIONS) {
      this.activeCollections += 1;
      return;
    }
    await new Promise<void>((resolve) => this.collectionWaiters.push(resolve));
    this.activeCollections += 1;
  }

  private releaseSlot(): void {
    this.activeCollections = Math.max(0, this.activeCollections - 1);
    const next = this.collectionWaiters.shift();
    if (next) next();
  }

  private collect(serverId: string): Promise<void> {
    const entry = this.servers.get(serverId);
    if (!entry) return Promise.resolve();
    if (entry.inflight) return entry.inflight;
    const run = this.collectOnce(serverId, entry).finally(() => {
      if (entry.inflight === run) entry.inflight = null;
    });
    entry.inflight = run;
    return run;
  }

  private async collectOnce(
    serverId: string,
    entry: ServerRuntimeInternal,
  ): Promise<void> {
    // Only the very first collection (no successful sample yet) is
    // "connecting"; an online server stays online while re-collecting.
    if (entry.snapshot.status === "unknown") {
      this.setStatus(entry, "connecting");
      entry.snapshot.updatedAt = new Date().toISOString();
      this.emitUpdate(entry, null);
    }
    await this.acquireSlot();
    try {
      if (this.shutDown) return;
      let rawText = "";
      let latencyMs = 0;
      // T10d M7: custom metrics ride along in the SAME exec (delimited
      // sections) — no extra channel is opened for them.
      const profile = this.store.data.servers.find((s) => s.id === serverId);
      const customDefinitions = profile?.customMetrics ?? [];
      const command = buildCollectorCommand(
        entry.previousRaw === null,
        customDefinitions.map((d) => d.command),
      );
      // A channel-open failure means the server's session limit was hit
      // before the command started: the connection records the learned
      // limit, and the next acquire spreads onto another connection.
      for (let attempt = 0; ; attempt += 1) {
        const lease = await this.connectionManager.acquire(serverId);
        try {
          // Latency measures the exec round trip only — not semaphore queue
          // time or connection acquisition.
          const startedAt = Date.now();
          const result = await lease.connection.exec(command, {
            timeoutMs: COLLECT_TIMEOUT_MS,
            maxBytes: COLLECT_MAX_BYTES,
            onChannelOpen: () => lease.markChannelOpen(),
          });
          latencyMs = Date.now() - startedAt;
          rawText = result.stdout;
          break;
        } catch (error) {
          if (!isChannelOpenFailure(error) || attempt >= 3) throw error;
        } finally {
          lease.release();
        }
      }

      // Late result after shutdown(): ignore it silently.
      if (this.shutDown) return;

      const capturedAt = Date.now();
      const raw = parseCollectorOutput(rawText, capturedAt);
      const validation = validateCollectorOutput(rawText, raw);
      if (!validation.ok) {
        throw new MeridianError(
          "UNSUPPORTED",
          `Metrics collector output is not supported on this host: ${validation.reason}`,
        );
      }
      if (this.shutDown) return;
      const sample: MetricSample = buildSample(raw, entry.previousRaw);
      if (customDefinitions.length > 0) {
        sample.custom = parseCustomMetrics(rawText, customDefinitions);
      }
      entry.previousRaw = raw;
      entry.failures = 0;
      entry.blocked = false;
      entry.lastSuccessAt = capturedAt;

      entry.snapshot.lastSample = sample;
      entry.snapshot.latencyMs = latencyMs;
      delete entry.snapshot.lastError;
      delete entry.snapshot.needsSignIn;
      this.setStatus(entry, "online");
      entry.snapshot.updatedAt = new Date().toISOString();
      entry.snapshot.health = assessHealth({
        sample,
        status: "online",
        hiddenDisks: this.hiddenDisksOf(serverId),
      });

      const point = this.history.pushSample(serverId, sample);
      this.emitUpdate(entry, point);
    } catch (error) {
      if (!this.shutDown) this.handleFailure(serverId, entry, error);
    } finally {
      this.releaseSlot();
    }

    if (this.shutDown || !this.servers.has(serverId)) return;
    if (this.isPaused() || entry.blocked) return;
    const delay =
      entry.failures > 0
        ? this.backoffDelayMs(entry.failures)
        : this.jitteredIntervalMs();
    this.schedule(serverId, delay);
  }

  private handleFailure(
    serverId: string,
    entry: ServerRuntimeInternal,
    error: unknown,
  ): void {
    const server = this.store.data.servers.find((s) => s.id === serverId);
    const normalized =
      error instanceof MeridianError
        ? error
        : normalizeSshError(error, {
            operation: "metrics",
            host: server?.host,
            port: server?.port,
            serverName: server?.name,
          });
    const code = normalized.code;
    const message = normalized.message;

    entry.failures += 1;
    const now = Date.now();
    const base = this.staleBase(entry);
    const stale = base > 0 && now - base > OFFLINE_AFTER_MS;
    const status: ServerStatus = stale ? "offline" : "error";
    entry.snapshot.lastError = { code, message };
    // T12b: a background attempt that needed a user prompt (never shown)
    // surfaces as "needs sign-in" rather than a generic auth failure.
    if (code === "AUTH_FAILED" && message.includes(NEEDS_SIGN_IN_MARKER)) {
      entry.snapshot.needsSignIn = true;
    } else {
      delete entry.snapshot.needsSignIn;
    }
    this.setStatus(entry, status);
    entry.snapshot.updatedAt = new Date(now).toISOString();
    entry.snapshot.health = assessHealth({
      sample: entry.snapshot.lastSample,
      status,
      hiddenDisks: this.hiddenDisksOf(entry.snapshot.serverId),
    });

    if (BLOCKED_CODES.has(code)) entry.blocked = true;

    this.logger.warn("Metrics collection failed", {
      serverId,
      code,
      failures: entry.failures,
    });
    this.emitUpdate(entry, null);
  }

  /* ------------------------------------------------------------------ */
  /* Snapshot helpers                                                    */
  /* ------------------------------------------------------------------ */

  private hiddenDisksOf(serverId: string): readonly string[] {
    return this.store.data.servers.find((s) => s.id === serverId)?.hiddenDisks ?? [];
  }

  private initialSnapshot(serverId: string): ServerRuntimeSnapshot {
    return {
      serverId,
      status: "unknown",
      health: assessHealth({ sample: null, status: "unknown" }),
      latencyMs: null,
      lastSample: null,
      updatedAt: new Date().toISOString(),
    };
  }

  private setStatus(entry: ServerRuntimeInternal, status: ServerStatus): void {
    entry.snapshot.status = status;
    entry.snapshot.health = assessHealth({
      sample: entry.snapshot.lastSample,
      status,
      hiddenDisks: this.hiddenDisksOf(entry.snapshot.serverId),
    });
  }

  private emitUpdate(
    entry: ServerRuntimeInternal,
    point: MetricHistoryPoint | null,
  ): void {
    if (this.shutDown) return;
    const runtime = { ...entry.snapshot };
    this.emit({
      type: "metrics:update",
      runtime,
      point,
    });
    for (const listener of [...this.updateListeners]) {
      try {
        listener(runtime);
      } catch (error) {
        this.logger.warn("Metrics update listener failed", {
          serverId: entry.snapshot.serverId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
}
