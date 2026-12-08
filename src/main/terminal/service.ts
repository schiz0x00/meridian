import { randomUUID } from "node:crypto";
import type { ClientChannel } from "ssh2";
import { MeridianError } from "../../shared/ipc";
import type { MeridianEvent } from "../../shared/ipc";
import type {
  PersistedState,
  ServerProfile,
  TerminalSession,
} from "../../shared/types";
import type { JsonStore } from "../store/store";
import type { ConnectionManager } from "../ssh/connection-manager";
import type { SshConnection, SshLogger } from "../ssh/connection";
import { normalizeSshError } from "../ssh/errors";
import { TerminalOutputBuffer } from "./output-buffer";
import { TerminalFlowController } from "./flow-control";

export {
  TERMINAL_FLOW_HIGH_WATER_BYTES,
  TERMINAL_FLOW_LOW_WATER_BYTES,
} from "./flow-control";

/* -------------------------------------------------------------------------- */
/* Constants                                                                   */
/* -------------------------------------------------------------------------- */

export const MAX_TERMINAL_SESSIONS = 32;
export const TERMINAL_MIN_COLS = 1;
export const TERMINAL_MAX_COLS = 500;
export const TERMINAL_MIN_ROWS = 1;
export const TERMINAL_MAX_ROWS = 300;
/** 1 MB write cap (matches the IPC schema character cap). */
export const TERMINAL_MAX_WRITE_BYTES = 1_000_000;
export const TERMINAL_TYPE = "xterm-256color";

/* -------------------------------------------------------------------------- */
/* Deps                                                                        */
/* -------------------------------------------------------------------------- */

export type TerminalEventEmitter = (event: MeridianEvent) => void;
export type TerminalDataSender = (sessionId: string, bytes: Uint8Array) => void;

export interface TerminalServiceDeps {
  store: JsonStore<PersistedState>;
  connectionManager: ConnectionManager;
  logger: SshLogger;
  emit: TerminalEventEmitter;
  sendData: TerminalDataSender;
}

export interface TerminalOpenInput {
  serverId: string;
  cols: number;
  rows: number;
}

type ExitReason = "closed" | "disconnected" | "error";

interface InternalSession {
  record: TerminalSession;
  serverId: string;
  channel: ClientChannel | null;
  connection: SshConnection | null;
  buffer: TerminalOutputBuffer;
  flow: TerminalFlowController;
  /** Set once the connection reference has been released. */
  released: boolean;
  /** Set once finalize() has run; guards every exit path to exactly once. */
  ended: boolean;
  /** User/shutdown initiated the end -> reason "closed". */
  userInitiated: boolean;
  exitCode: number | undefined;
  pendingError: MeridianError | null;
  onData: ((chunk: Buffer) => void) | null;
  onStderrData: ((chunk: Buffer) => void) | null;
  onExit: ((code: number | null) => void) | null;
  onClose: (() => void) | null;
  onError: ((error: Error) => void) | null;
}

function validateSize(cols: number, rows: number): void {
  if (!Number.isInteger(cols) || cols < TERMINAL_MIN_COLS || cols > TERMINAL_MAX_COLS) {
    throw new MeridianError(
      "VALIDATION",
      `Terminal cols must be an integer between ${TERMINAL_MIN_COLS} and ${TERMINAL_MAX_COLS}`,
    );
  }
  if (!Number.isInteger(rows) || rows < TERMINAL_MIN_ROWS || rows > TERMINAL_MAX_ROWS) {
    throw new MeridianError(
      "VALIDATION",
      `Terminal rows must be an integer between ${TERMINAL_MIN_ROWS} and ${TERMINAL_MAX_ROWS}`,
    );
  }
}

function snapshot(record: TerminalSession): TerminalSession {
  return { ...record };
}

/**
 * Interactive SSH shell sessions in the main process.
 *
 * Holds one connection-manager reference per live session (released exactly
 * once on every exit path), coalesces stdout+stderr through
 * {@link TerminalOutputBuffer}, and reports raw bytes via the injected
 * `sendData` (the IPC layer routes them to the owning window). No Electron
 * import: `emit`/`sendData` are injected so the service is testable directly.
 * Terminal input/output is never logged.
 */
export class TerminalService {
  readonly store: JsonStore<PersistedState>;
  readonly connectionManager: ConnectionManager;
  readonly logger: SshLogger;
  readonly emit: TerminalEventEmitter;
  readonly sendData: TerminalDataSender;

  private readonly sessions = new Map<string, InternalSession>();
  private shuttingDown = false;

  constructor(deps: TerminalServiceDeps) {
    this.store = deps.store;
    this.connectionManager = deps.connectionManager;
    this.logger = deps.logger;
    this.emit = deps.emit;
    this.sendData = deps.sendData;
  }

  /* ------------------------------------------------------------------ */
  /* open                                                                */
  /* ------------------------------------------------------------------ */

  async open(input: TerminalOpenInput): Promise<TerminalSession> {
    if (this.shuttingDown) {
      throw new MeridianError("CANCELLED", "Terminal service is shut down");
    }
    validateSize(input.cols, input.rows);
    const server = this.findServer(input.serverId);
    if (!server) {
      throw new MeridianError("NOT_FOUND", `Server '${input.serverId}' was not found`);
    }
    if (this.sessions.size >= MAX_TERMINAL_SESSIONS) {
      throw new MeridianError(
        "QUOTA",
        `Maximum of ${MAX_TERMINAL_SESSIONS} concurrent terminal sessions reached`,
      );
    }

    const sessionId = randomUUID();
    const record: TerminalSession = {
      id: sessionId,
      serverId: server.id,
      title: `${server.username}@${server.host}`,
      cols: input.cols,
      rows: input.rows,
      status: "connecting",
      createdAt: new Date().toISOString(),
    };
    const flow = new TerminalFlowController({
      onPause: () => this.pauseChannel(sessionId),
      onResume: () => this.resumeChannel(sessionId),
    });
    const session: InternalSession = {
      record,
      serverId: server.id,
      channel: null,
      connection: null,
      flow,
      buffer: new TerminalOutputBuffer((bytes) => {
        try {
          this.sendData(sessionId, bytes);
          flow.recordSent(bytes.byteLength);
        } catch {
          // A broken data sink must not break the session machinery.
        }
      }),
      released: false,
      ended: false,
      userInitiated: false,
      exitCode: undefined,
      pendingError: null,
      onData: null,
      onStderrData: null,
      onExit: null,
      onClose: null,
      onError: null,
    };
    // Reserve the quota slot before any await so concurrent opens count it.
    this.sessions.set(sessionId, session);
    this.emitSessions();

    let connection: SshConnection;
    try {
      connection = await this.connectionManager.acquire(server.id);
    } catch (error) {
      // No session, no leaked reference (acquire rolls its ref back on
      // failure), no exit event: the caller never received a session id.
      this.sessions.delete(sessionId);
      session.flow.end();
      session.buffer.dispose();
      this.emitSessions();
      throw normalizeSshError(error, {
        operation: "terminal-open",
        host: server.host,
        port: server.port,
        serverName: server.name,
      });
    }
    session.connection = connection;

    if (this.shuttingDown || session.ended) {
      this.releaseOnce(session);
      this.sessions.delete(sessionId);
      session.flow.end();
      session.buffer.dispose();
      this.emitSessions();
      throw new MeridianError("CANCELLED", "Terminal service is shut down");
    }

    let channel: ClientChannel;
    try {
      channel = await connection.openShell({
        term: TERMINAL_TYPE,
        cols: input.cols,
        rows: input.rows,
      });
    } catch (error) {
      this.releaseOnce(session);
      this.sessions.delete(sessionId);
      session.flow.end();
      session.buffer.dispose();
      this.emitSessions();
      throw normalizeSshError(error, {
        operation: "terminal-open",
        host: server.host,
        port: server.port,
        serverName: server.name,
      });
    }
    session.channel = channel;

    if (this.shuttingDown || session.ended || !this.sessions.has(sessionId)) {
      try {
        channel.close();
      } catch {
        // best effort
      }
      this.releaseOnce(session);
      this.sessions.delete(sessionId);
      session.flow.end();
      session.buffer.dispose();
      this.emitSessions();
      throw new MeridianError("CANCELLED", "Terminal service is shut down");
    }

    this.attachChannelListeners(session, channel);

    record.status = "open";
    this.logger.info("Terminal session opened", {
      sessionId,
      serverId: server.id,
    });
    this.emitSessions();

    const startupScript = server.startupScript;
    if (typeof startupScript === "string" && startupScript.length > 0) {
      try {
        channel.write(`${startupScript}\n`);
      } catch (error) {
        const normalized = normalizeSshError(error, {
          operation: "terminal-open",
          host: server.host,
          port: server.port,
          serverName: server.name,
        });
        this.finalize(session, "error", normalized.message);
        throw normalized;
      }
    }

    return snapshot(record);
  }

  /* ------------------------------------------------------------------ */
  /* write / resize / close / list                                       */
  /* ------------------------------------------------------------------ */

  async write(sessionId: string, data: string): Promise<void> {
    const session = this.requireLive(sessionId);
    if (Buffer.byteLength(data, "utf8") > TERMINAL_MAX_WRITE_BYTES) {
      throw new MeridianError(
        "QUOTA",
        `Terminal write exceeds the ${TERMINAL_MAX_WRITE_BYTES} byte limit`,
      );
    }
    if (!session.channel) {
      throw new MeridianError(
        "NOT_FOUND",
        `Terminal session '${sessionId}' was not found`,
      );
    }
    try {
      session.channel.write(data);
    } catch (error) {
      const normalized = normalizeSshError(error, { operation: "terminal-write" });
      this.finalize(session, "error", normalized.message);
      throw normalized;
    }
  }

  async resize(sessionId: string, cols: number, rows: number): Promise<void> {
    validateSize(cols, rows);
    const session = this.requireLive(sessionId);
    try {
      session.channel?.setWindow(rows, cols, 0, 0);
    } catch (error) {
      throw normalizeSshError(error, { operation: "terminal-resize" });
    }
    session.record.cols = cols;
    session.record.rows = rows;
    this.emitSessions();
  }

  /** End the channel. Idempotent: unknown/already-ended sessions resolve. */
  async close(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.ended) return;
    session.userInitiated = true;
    const channel = session.channel;
    if (channel) {
      try {
        channel.close();
      } catch {
        try {
          channel.end();
        } catch {
          // best effort
        }
      }
    }
    // Finalize synchronously so list()/ref-count are settled by the time
    // close() resolves; the channel 'close' event (if any) arrives later
    // through removed listeners and is ignored.
    this.finalize(session, "closed");
  }

  /**
   * Flow control: the renderer reports bytes it has processed. Unknown or
   * ended sessions resolve silently; over-acking clamps to zero outstanding
   * (inside the flow controller). Never throws for a dead session.
   */
  async ack(sessionId: string, bytes: number): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session || session.ended) return;
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    session.flow.ack(Math.floor(bytes));
  }

  list(): TerminalSession[] {
    return [...this.sessions.values()].map((s) => snapshot(s.record));
  }

  /** Close every session; leaves no timers, listeners, channels or refs. */
  shutdown(): void {
    this.shuttingDown = true;
    const live = [...this.sessions.values()];
    for (const session of live) {
      session.userInitiated = true;
      const channel = session.channel;
      if (channel) {
        try {
          channel.close();
        } catch {
          try {
            channel.end();
          } catch {
            // best effort
          }
        }
      }
      this.finalize(session, "closed");
    }
    // Belt and braces: finalize already removed every entry.
    this.sessions.clear();
  }

  /* ------------------------------------------------------------------ */
  /* Internals                                                           */
  /* ------------------------------------------------------------------ */

  private findServer(id: string): ServerProfile | null {
    return this.store.data.servers.find((s) => s.id === id) ?? null;
  }

  /** Pause inbound SSH data (stdout + stderr) for a live session. */
  private pauseChannel(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.ended) return;
    const channel = session.channel;
    if (!channel) return;
    try {
      channel.pause();
    } catch {
      // best effort
    }
    try {
      channel.stderr.pause();
    } catch {
      // best effort
    }
  }

  /** Resume inbound SSH data for a live session. Never after end. */
  private resumeChannel(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.ended) return;
    const channel = session.channel;
    if (!channel) return;
    try {
      channel.resume();
    } catch {
      // best effort
    }
    try {
      channel.stderr.resume();
    } catch {
      // best effort
    }
  }

  private requireLive(sessionId: string): InternalSession {
    const session = this.sessions.get(sessionId);
    if (!session || session.ended || session.record.status === "closed") {
      throw new MeridianError(
        "NOT_FOUND",
        `Terminal session '${sessionId}' was not found`,
      );
    }
    return session;
  }

  private releaseOnce(session: InternalSession): void {
    if (session.released || !session.connection) return;
    session.released = true;
    try {
      this.connectionManager.release(session.serverId);
    } catch {
      // best effort; release must never throw into finalize()
    }
  }

  private attachChannelListeners(
    session: InternalSession,
    channel: ClientChannel,
  ): void {
    const onData = (chunk: Buffer): void => {
      session.buffer.push(chunk);
    };
    const onStderrData = (chunk: Buffer): void => {
      session.buffer.push(chunk);
    };
    const onExit = (code: number | null): void => {
      if (typeof code === "number") session.exitCode = code;
      // Wait for 'close' so trailing output arrives before the exit event.
    };
    const onClose = (): void => {
      let reason: ExitReason;
      if (session.userInitiated || session.exitCode !== undefined) {
        reason = "closed";
      } else if (session.pendingError) {
        reason = "error";
      } else if (session.connection && session.connection.status !== "ready") {
        reason = "disconnected";
      } else {
        reason = "closed";
      }
      this.finalize(session, reason, session.pendingError?.message);
    };
    const onError = (error: Error): void => {
      session.pendingError = normalizeSshError(error, {
        operation: "terminal-stream",
      });
      const reason: ExitReason = session.exitCode !== undefined ? "closed" : "error";
      this.finalize(session, reason, session.pendingError.message);
    };

    session.onData = onData;
    session.onStderrData = onStderrData;
    session.onExit = onExit;
    session.onClose = onClose;
    session.onError = onError;

    channel.on("data", onData);
    channel.stderr.on("data", onStderrData);
    channel.on("exit", onExit);
    channel.on("close", onClose);
    channel.on("error", onError);
  }

  private detachChannelListeners(session: InternalSession): void {
    const channel = session.channel;
    if (!channel) return;
    if (session.onData) channel.off("data", session.onData);
    if (session.onStderrData) channel.stderr.off("data", session.onStderrData);
    if (session.onExit) channel.off("exit", session.onExit);
    if (session.onClose) channel.off("close", session.onClose);
    if (session.onError) channel.off("error", session.onError);
    session.onData = null;
    session.onStderrData = null;
    session.onExit = null;
    session.onClose = null;
    session.onError = null;
  }

  /**
   * Single exit funnel: exactly-once. Marks the record closed, flushes and
   * drops the output buffer, removes listeners, releases the connection
   * reference, then emits `terminal:exit` followed by `terminal:sessions`.
   */
  private finalize(
    session: InternalSession,
    reason: ExitReason,
    message?: string,
  ): void {
    if (session.ended) return;
    session.ended = true;

    session.record.status = reason === "error" ? "error" : "closed";
    if (message !== undefined && session.record.error === undefined) {
      session.record.error = message;
    }

    // Remove first so list() observed by exit listeners is already settled.
    this.sessions.delete(session.record.id);

    // Flush trailing output before the exit event; then drop the buffer.
    try {
      session.flow.end();
      session.buffer.dispose();
    } catch {
      // best effort
    }
    this.detachChannelListeners(session);
    this.releaseOnce(session);

    if (reason !== "closed") {
      this.logger.warn("Terminal session ended abnormally", {
        sessionId: session.record.id,
        serverId: session.serverId,
        reason,
        ...(message !== undefined ? { message } : {}),
      });
    } else {
      this.logger.info("Terminal session closed", {
        sessionId: session.record.id,
        serverId: session.serverId,
      });
    }

    const exitEvent: MeridianEvent = {
      type: "terminal:exit",
      sessionId: session.record.id,
      reason,
      ...(session.exitCode !== undefined ? { exitCode: session.exitCode } : {}),
      ...(message !== undefined ? { message } : {}),
    };
    this.emit(exitEvent);
    this.emitSessions();
  }

  private emitSessions(): void {
    this.emit({ type: "terminal:sessions", sessions: this.list() });
  }
}
