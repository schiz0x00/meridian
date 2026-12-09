import { randomUUID } from "node:crypto";
import type { ClientChannel } from "ssh2";
import { MeridianError } from "../../shared/ipc";
import type { MeridianEvent } from "../../shared/ipc";
import type {
  PersistedState,
  ServerProfile,
  TerminalAttachResult,
  TerminalSession,
  TerminalSessionMode,
} from "../../shared/types";
import type { JsonStore } from "../store/store";
import type { ConnectionLease, ConnectionManager } from "../ssh/connection-manager";
import type { SshConnection, SshLogger } from "../ssh/connection";
import { normalizeSshError } from "../ssh/errors";
import { TerminalOutputBuffer } from "./output-buffer";
import { TerminalFlowController } from "./flow-control";
import {
  buildSessionPresetCommand,
  isValidTerminalSessionName,
} from "./session-preset";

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
/** T10b: bounded per-session replay retained for re-attach after lock/reload. */
export const TERMINAL_REPLAY_MAX_BYTES = 256 * 1024;
/** T10b: how many just-ended sessions keep a tombstone (replay + exit state). */
export const MAX_ENDED_TERMINAL_SESSIONS = 32;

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
  /* T10b: per-open preset override; falls back to the server profile. */
  sessionMode?: TerminalSessionMode;
  sessionName?: string;
}

interface ReplayChunk {
  /** Stream byte offset where this chunk starts. */
  seq: number;
  bytes: Uint8Array;
}

/** T10b tombstone: a just-ended session kept so a re-attaching renderer can
 * show its replay and exit state (e.g. it ended while the app was locked). */
interface EndedSession {
  record: TerminalSession;
  replayChunks: ReplayChunk[];
  replayBytes: number;
  streamBytes: number;
  reason: ExitReason;
}

type ExitReason = "closed" | "disconnected" | "error";

interface InternalSession {
  record: TerminalSession;
  serverId: string;
  channel: ClientChannel | null;
  connection: SshConnection | null;
  lease: ConnectionLease | null;
  buffer: TerminalOutputBuffer;
  flow: TerminalFlowController;
  /** T10b bounded replay (last TERMINAL_REPLAY_MAX_BYTES of the stream). */
  replayChunks: ReplayChunk[];
  replayBytes: number;
  /** Total stream bytes produced (next chunk's seq / replayEndSeq). */
  streamBytes: number;
  /** Total bytes handed to sendData (flow-control sent side). */
  totalSentBytes: number;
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

function concatReplay(chunks: ReplayChunk[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.bytes.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk.bytes, offset);
    offset += chunk.bytes.byteLength;
  }
  return out;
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
  private readonly endedSessions = new Map<string, EndedSession>();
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
    // T10b preset: per-open override wins over the server profile. Validate
    // BEFORE opening anything so a hostile name can never reach a command.
    const presetMode = input.sessionMode ?? server.terminalSessionMode ?? "plain";
    const presetName = input.sessionName ?? server.terminalSessionName;
    if (
      presetName !== undefined &&
      presetMode !== "plain" &&
      !isValidTerminalSessionName(presetName)
    ) {
      throw new MeridianError(
        "VALIDATION",
        "Terminal session name must be 1-32 letters, digits, '_' or '-'",
      );
    }
    let presetCommand: string | null;
    try {
      presetCommand = buildSessionPresetCommand(presetMode, presetName);
    } catch {
      throw new MeridianError(
        "VALIDATION",
        "Terminal session name must be 1-32 letters, digits, '_' or '-'",
      );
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
      lease: null,
      flow,
      replayChunks: [],
      replayBytes: 0,
      streamBytes: 0,
      totalSentBytes: 0,
      buffer: new TerminalOutputBuffer((bytes) => {
        try {
          this.sendData(sessionId, bytes);
          session.totalSentBytes += bytes.byteLength;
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

    let channel: ClientChannel;
    try {
      // Pool placement + channel-open retry live in the manager; the
      // returned lease names the exact connection holding this shell.
      const opened = await this.connectionManager.openShell(server.id, {
        interactive: true,
        term: TERMINAL_TYPE,
        cols: input.cols,
        rows: input.rows,
      });
      session.lease = opened.lease;
      session.connection = opened.lease.connection;
      channel = opened.channel;
    } catch (error) {
      // No session, no leaked reference (the manager rolls its lease back
      // on failure), no exit event: the caller never received a session id.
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
    session.channel = channel;

    this.attachChannelListeners(session, channel);

    record.status = "open";
    this.logger.info("Terminal session opened", {
      sessionId,
      serverId: server.id,
    });
    this.emitSessions();

    // T10b preset runs as the shell's first input (queued in the tty buffer
    // and read once the prompt is ready, exactly like the startup script
    // mechanism below). A missing tmux/zellij binary surfaces as the shell's
    // own error and leaves a plain, usable shell — never a dead pane.
    const startupScript = server.startupScript;
    const firstInputs: string[] = [];
    if (presetCommand !== null) firstInputs.push(`${presetCommand}\n`);
    if (typeof startupScript === "string" && startupScript.length > 0) {
      firstInputs.push(`${startupScript}\n`);
    }
    if (firstInputs.length > 0) {
      try {
        for (const line of firstInputs) channel.write(line);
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
    if (!session || session.ended) {
      // T10b: closing a tombstone (ended while locked, shown on re-attach)
      // simply forgets it.
      this.endedSessions.delete(sessionId);
      return;
    }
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

  /**
   * Live sessions. With `includeEnded` (T10b, used by the IPC list after a
   * renderer reload/unlock), just-ended tombstones are appended so the
   * workspace can show a session that ended while locked. Default keeps the
   * historical live-only contract.
   */
  list(includeEnded = false): TerminalSession[] {
    const live = [...this.sessions.values()].map((s) => snapshot(s.record));
    if (!includeEnded) return live;
    const ended = [...this.endedSessions.values()].map((s) => snapshot(s.record));
    return [...live, ...ended];
  }

  /**
   * T10b re-attach: return the bounded replay (last 256 KiB) and the stream
   * offsets it covers. Synchronous — no chunk can slip between the snapshot
   * and the caller's next live delivery, so replay + subsequent live data
   * is contiguous with no duplication and no loss (the renderer de-dupes
   * any chunks it already buffered using the seq offsets). Works for live
   * sessions and for tombstones (ended while locked); attaching to a
   * tombstone consumes it (the renderer now owns its exit state).
   */
  attach(sessionId: string): TerminalAttachResult {
    const live = this.sessions.get(sessionId);
    if (live && !live.ended) {
      const replayStartSeq = live.streamBytes - live.replayBytes;
      // Flow-control accounting for the skipped range (review round 1):
      // bytes before the replay window were sent (and counted unacked) but
      // will never be acked by any renderer — the previous one is gone and
      // the new one starts at replayStartSeq. Ack up to the window start
      // (never beyond what was actually sent) so a paused channel can
      // resume instead of staying stuck at the high-water mark forever.
      // Idempotent across repeated attaches: ackedSoFar already includes
      // any gap acked by an earlier attach.
      const ackedSoFar = live.totalSentBytes - live.flow.unackedBytes;
      const desiredAcked = Math.max(
        ackedSoFar,
        Math.min(replayStartSeq, live.totalSentBytes),
      );
      if (desiredAcked > ackedSoFar) {
        live.flow.ack(desiredAcked - ackedSoFar);
      }
      return {
        session: snapshot(live.record),
        replay: concatReplay(live.replayChunks),
        replayStartSeq,
        replayEndSeq: live.streamBytes,
      };
    }
    const ended = this.endedSessions.get(sessionId);
    if (ended) {
      this.endedSessions.delete(sessionId);
      return {
        session: snapshot(ended.record),
        replay: concatReplay(ended.replayChunks),
        replayStartSeq: ended.streamBytes - ended.replayBytes,
        replayEndSeq: ended.streamBytes,
      };
    }
    throw new MeridianError(
      "NOT_FOUND",
      `Terminal session '${sessionId}' was not found`,
    );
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
    this.endedSessions.clear();
  }

  /* ------------------------------------------------------------------ */
  /* Internals                                                           */
  /* ------------------------------------------------------------------ */

  /** Append a chunk to the bounded replay, trimming from the front. */
  private appendReplay(session: InternalSession, chunk: Uint8Array): void {
    const bytes = Uint8Array.from(chunk);
    session.replayChunks.push({ seq: session.streamBytes, bytes });
    session.streamBytes += bytes.byteLength;
    session.replayBytes += bytes.byteLength;
    while (session.replayBytes > TERMINAL_REPLAY_MAX_BYTES) {
      const head = session.replayChunks[0];
      if (!head) break;
      if (head.bytes.byteLength <= session.replayBytes - TERMINAL_REPLAY_MAX_BYTES) {
        session.replayChunks.shift();
        session.replayBytes -= head.bytes.byteLength;
      } else {
        // Keep only the tail of an oversized head chunk.
        const excess = session.replayBytes - TERMINAL_REPLAY_MAX_BYTES;
        head.bytes = head.bytes.subarray(excess);
        head.seq += excess;
        session.replayBytes -= excess;
      }
    }
  }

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
    if (session.released || !session.lease) return;
    session.released = true;
    const lease = session.lease;
    session.lease = null;
    try {
      lease.release();
    } catch {
      // best effort; release must never throw into finalize()
    }
  }

  private attachChannelListeners(
    session: InternalSession,
    channel: ClientChannel,
  ): void {
    const onData = (chunk: Buffer): void => {
      this.appendReplay(session, chunk);
      session.buffer.push(chunk);
    };
    const onStderrData = (chunk: Buffer): void => {
      this.appendReplay(session, chunk);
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
    // T10b: retain a tombstone (bounded) so a renderer that was locked or
    // reloaded can re-attach and see the replay + exit state. Consumed by
    // attach() or forgotten by close()/eviction.
    session.record.exitReason = reason;
    if (session.exitCode !== undefined) session.record.exitCode = session.exitCode;
    this.endedSessions.set(session.record.id, {
      record: snapshot(session.record),
      replayChunks: session.replayChunks,
      replayBytes: session.replayBytes,
      streamBytes: session.streamBytes,
      reason,
    });
    while (this.endedSessions.size > MAX_ENDED_TERMINAL_SESSIONS) {
      const oldest = this.endedSessions.keys().next().value;
      if (oldest === undefined) break;
      this.endedSessions.delete(oldest);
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
