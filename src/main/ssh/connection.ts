import { Client } from "ssh2";
import type {
  AcceptConnection,
  ClientChannel,
  ConnectConfig,
  RejectConnection,
  SFTPWrapper,
  TcpConnectionDetails,
} from "ssh2";
import { SocksClient } from "socks";
import type { Duplex } from "node:stream";
import { MeridianError } from "../../shared/ipc";
import type { ProxyProfile, ServerProfile } from "../../shared/types";
import type { Logger } from "../logger";
import type { KnownHostsState } from "./host-keys";
import { verifyHostKey } from "./host-keys";
import { isChannelOpenFailure, normalizeSshError, sshErrorMessage } from "./errors";
import type { SshErrorContext } from "./errors";
import { NEEDS_SIGN_IN_MARKER, isPasswordPrompt } from "./auth-prompt";
import type { AuthPromptBroker } from "./auth-prompt";
import type { HostKeyInfo } from "../../shared/types";

/* -------------------------------------------------------------------------- */
/* Types                                                                       */
/* -------------------------------------------------------------------------- */

export type SshConnectionStatus = "idle" | "connecting" | "ready" | "error" | "closed";

export type SshLogger = Pick<Logger, "debug" | "info" | "warn" | "error">;

export interface SshConnectionDeps {
  server: ServerProfile;
  resolveServer(id: string): ServerProfile | null | undefined;
  resolveProxy(id: string): ProxyProfile | null | undefined;
  resolveSecret(ref: string): string | null;
  knownHostsState: KnownHostsState;
  logger: SshLogger;
  connectTimeoutMs?: number;
  /** T12b: broker for interactive keyboard-interactive prompts. */
  authPromptBroker?: AuthPromptBroker;
}

export interface ConnectOptions {
  /** True only for direct user actions; background work stays false. */
  interactive?: boolean;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

export interface ExecOptions {
  timeoutMs?: number;
  maxBytes?: number;
  /** T12b: threaded to the connection manager for a fresh connection. */
  interactive?: boolean;
  /** Called once when the exec channel has opened (the command is about to
   *  run). The connection manager uses it to hand a session reservation
   *  over to the connection's own open-session count. */
  onChannelOpen?: () => void;
}

/* Containers (T6a): streaming exec ----------------------------------------- */

export interface ExecStreamCloseInfo {
  code: number | null;
  error?: MeridianError;
  stopped?: boolean;
}

export type ExecStreamDataListener = (
  chunk: Buffer,
  stream: "stdout" | "stderr",
) => void;
export type ExecStreamCloseListener = (info: ExecStreamCloseInfo) => void;

/**
 * Handle for a streaming remote command (see {@link SshConnection.execStream}).
 * Chunks arriving before the first data listener is registered are buffered
 * and replayed on registration; a close that happens before a close listener
 * is registered is replayed on registration too.
 */
export interface ExecStreamHandle {
  onData(listener: ExecStreamDataListener): void;
  onClose(listener: ExecStreamCloseListener): void;
  /** Terminate the remote process; the close listener fires exactly once. */
  stop(): void;
  readonly closed: boolean;
  /* Scripts (T7a, additive optional): stdin feeding for `sh -s` style runs.
   * Optional so existing handle implementations/fakes remain compatible. */
  /** Write to the remote process's stdin. Returns false when closed. */
  write?(chunk: string | Buffer): boolean;
  /** Half-close stdin (EOF) without closing the channel. */
  end?(): void;
}

class ExecStreamHandleImpl implements ExecStreamHandle {
  closed = false;
  private dataListener: ExecStreamDataListener | null = null;
  private closeListeners: ExecStreamCloseListener[] = [];
  private buffered: { chunk: Buffer; stream: "stdout" | "stderr" }[] = [];
  private closeInfo: ExecStreamCloseInfo | null = null;
  private streamRef: ClientChannel | null = null;
  private exitCode: number | null = null;
  private stoppedFlag = false;

  attach(stream: ClientChannel, onEnded: () => void): void {
    this.streamRef = stream;
    stream.on("data", (chunk: Buffer) => this.deliver(chunk, "stdout"));
    stream.stderr.on("data", (chunk: Buffer) => this.deliver(chunk, "stderr"));
    stream.on("error", (error: unknown) => {
      this.emitClose(
        {
          code: this.exitCode,
          error: normalizeSshError(error, { operation: "execStream" }),
        },
        onEnded,
      );
    });
    stream.on("exit", (code: number | null) => {
      this.exitCode = typeof code === "number" ? code : null;
    });
    stream.on("close", () => {
      this.emitClose(
        this.stoppedFlag
          ? { code: this.exitCode, stopped: true }
          : { code: this.exitCode },
        onEnded,
      );
    });
  }

  /** Called when the owning connection fails while the stream is open. */
  fail(error: MeridianError, onEnded: () => void): void {
    try {
      this.streamRef?.destroy();
    } catch {
      // best effort
    }
    this.emitClose({ code: this.exitCode, error }, onEnded);
  }

  onData(listener: ExecStreamDataListener): void {
    if (this.dataListener) {
      throw new MeridianError("CONFLICT", "Exec stream already has a data listener");
    }
    this.dataListener = listener;
    const pending = this.buffered;
    this.buffered = [];
    for (const item of pending) listener(item.chunk, item.stream);
  }

  onClose(listener: ExecStreamCloseListener): void {
    if (this.closeInfo) {
      listener(this.closeInfo);
      return;
    }
    this.closeListeners.push(listener);
  }

  /* Scripts (T7a): stdin feeding. */
  write(chunk: string | Buffer): boolean {
    if (this.closed || !this.streamRef) return false;
    try {
      return this.streamRef.write(chunk);
    } catch {
      return false;
    }
  }

  end(): void {
    if (this.closed || !this.streamRef) return;
    try {
      this.streamRef.end();
    } catch {
      // best effort
    }
  }

  stop(): void {
    if (this.closed) return;
    this.stoppedFlag = true;
    const stream = this.streamRef;
    if (stream) {
      try {
        stream.signal("INT");
      } catch {
        // best effort
      }
      try {
        stream.close();
      } catch {
        // best effort
      }
      try {
        stream.destroy();
      } catch {
        // best effort
      }
    }
    // The channel may never emit "close" after destroy(); guarantee the
    // close notification exactly once from here (the guard in emitClose
    // makes a later channel "close" a no-op). `onEnded` is invoked directly
    // by the owner via the stored callback below.
    if (this.onEndedCallback) {
      this.emitClose({ code: this.exitCode, stopped: true }, this.onEndedCallback);
    }
  }

  private onEndedCallback: (() => void) | null = null;

  setOnEnded(callback: () => void): void {
    this.onEndedCallback = callback;
  }

  private deliver(chunk: Buffer, stream: "stdout" | "stderr"): void {
    if (this.closed) return;
    if (this.dataListener) {
      this.dataListener(chunk, stream);
    } else {
      this.buffered.push({ chunk, stream });
    }
  }

  private emitClose(info: ExecStreamCloseInfo, onEnded: () => void): void {
    if (this.closed) return;
    this.closed = true;
    this.closeInfo = info;
    onEnded();
    const listeners = this.closeListeners;
    this.closeListeners = [];
    for (const listener of listeners) {
      try {
        listener(info);
      } catch {
        // A broken listener must not break other listeners.
      }
    }
  }
}

export interface ShellOptions {
  /** T12b: threaded to the connection manager; stripped before ssh2 shell. */
  interactive?: boolean;
  cols?: number;
  rows?: number;
  term?: string;
  height?: number;
  width?: number;
  /** Pass-through for ssh2 `shell` options. */
  [key: string]: unknown;
}

/** Remote-forward (T7b): handler for ssh2 `tcp connection` events. */
export type TcpConnectionHandler = (
  details: TcpConnectionDetails,
  accept: AcceptConnection<ClientChannel>,
  reject: RejectConnection,
) => void;

type TcpConnectionListener = (
  details: TcpConnectionDetails,
  accept: AcceptConnection<ClientChannel>,
  reject: RejectConnection,
) => void;

interface ConnectTarget {
  host: string;
  port: number;
  jumpServerId?: string;
}

/** `key:<id>` secret ref. */
export function serverKeySecretRef(keyId: string): string {
  return `key:${keyId}`;
}

/** `keypass:<id>` secret ref. */
export function serverKeyPassphraseSecretRef(keyId: string): string {
  return `keypass:${keyId}`;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_EXEC_TIMEOUT_MS = 15_000;
const DEFAULT_EXEC_MAX_BYTES = 2_000_000;
const MAX_JUMP_DEPTH = 3;

type PendingReject = (error: MeridianError) => void;

/* -------------------------------------------------------------------------- */
/* SshConnection                                                               */
/* -------------------------------------------------------------------------- */

/**
 * One SSH connection to a server profile, with transport resolution
 * (direct / jump host / SOCKS5 proxy / failover), host-key verification
 * against known hosts, password + key + keyboard-interactive auth.
 */
export class SshConnection {
  readonly server: ServerProfile;
  private readonly resolveServer: (id: string) => ServerProfile | null | undefined;
  private readonly resolveProxy: (id: string) => ProxyProfile | null | undefined;
  private readonly resolveSecret: (ref: string) => string | null;
  private readonly knownHostsState: KnownHostsState;
  private readonly logger: SshLogger;
  private readonly connectTimeoutMs: number;
  private authPromptBroker: AuthPromptBroker | null;
  private activeInteractive = false;
  /** T12b: the user answered at least one prompt during this attempt. */
  private promptAnswered = false;

  private client: Client | null = null;
  private jumpConnections: SshConnection[] = [];
  private statusValue: SshConnectionStatus = "idle";
  private lastErrorValue: MeridianError | null = null;
  private latencyMsValue: number | null = null;
  private connectPromise: Promise<void> | null = null;
  private readonly pending = new Set<PendingReject>();
  private observedHostKeyValue: HostKeyInfo | null = null;
  private hostKeyVerdictValue: "trusted" | "unknown" | "mismatch" | null = null;
  /* T7b: disconnect listeners + remote-forward listener bookkeeping. */
  private readonly disconnectListeners = new Set<() => void>();
  private disconnectNotified = false;
  private readonly forwardListeners = new Map<
    TcpConnectionHandler,
    TcpConnectionListener
  >();
  /* Session-channel accounting (T9b): exec/execStream/shell/sftp channels
   * currently open (forwardOut/forwardIn channels are not counted). */
  private sessionCountValue = 0;
  private channelOpenFailureHandler: ((openSessions: number) => void) | null = null;

  constructor(deps: SshConnectionDeps) {
    this.server = deps.server;
    this.resolveServer = deps.resolveServer;
    this.resolveProxy = deps.resolveProxy;
    this.resolveSecret = deps.resolveSecret;
    this.knownHostsState = deps.knownHostsState;
    this.logger = deps.logger;
    this.connectTimeoutMs = deps.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.authPromptBroker = deps.authPromptBroker ?? null;
  }

  /** T12b: attach/replace the prompt broker (connection-manager wiring). */
  setAuthPromptBroker(broker: AuthPromptBroker): void {
    this.authPromptBroker = broker;
  }

  get status(): SshConnectionStatus {
    return this.statusValue;
  }

  /** Method (not inline) so TS narrowing after `"connecting"` assignments
   *  doesn't hide a racing close() during awaits. */
  private isClosed(): boolean {
    return this.statusValue === "closed";
  }

  get lastError(): MeridianError | null {
    return this.lastErrorValue;
  }

  get latencyMs(): number | null {
    return this.latencyMsValue;
  }

  /** Number of session channels (exec, streaming exec, shell, SFTP) open. */
  get openSessionCount(): number {
    return this.sessionCountValue;
  }

  /**
   * Register a callback invoked when a session channel fails to open
   * (e.g. server `MaxSessions` exhausted). Receives the count of other
   * session channels open on this connection at that moment. Returns an
   * unsubscribe function.
   */
  onChannelOpenFailure(handler: (openSessions: number) => void): () => void {
    this.channelOpenFailureHandler = handler;
    return () => {
      if (this.channelOpenFailureHandler === handler) {
        this.channelOpenFailureHandler = null;
      }
    };
  }

  private incSession(): void {
    this.sessionCountValue += 1;
  }

  private decSession(): void {
    this.sessionCountValue = Math.max(0, this.sessionCountValue - 1);
  }

  /** Normalize a channel-open error and tag channel-open failures so the
   *  connection manager can learn the server's session limit and retry on
   *  another connection. The command never started in this case. */
  private channelError(error: unknown, context: SshErrorContext): MeridianError {
    const normalized = normalizeSshError(error, context);
    if (!isChannelOpenFailure(error)) return normalized;
    try {
      this.channelOpenFailureHandler?.(this.sessionCountValue);
    } catch {
      // best effort
    }
    const causeMessage = error instanceof Error ? error.message : String(error ?? "");
    return new MeridianError(normalized.code, normalized.message, {
      channelOpenFailure: true,
      causeMessage,
    });
  }

  /** Host key observed on the wire during verification, if any. */
  get observedHostKey(): HostKeyInfo | null {
    return this.observedHostKeyValue;
  }

  /** Last host-key verification verdict. */
  get hostKeyVerdict(): "trusted" | "unknown" | "mismatch" | null {
    return this.hostKeyVerdictValue;
  }

  /**
   * When the user answered a sign-in prompt and the server still refused the
   * login, say so plainly instead of the generic credentials hint. Logins
   * where no prompt was answered keep the existing AUTH_FAILED message.
   */
  private promptRejectionError(normalized: MeridianError): MeridianError {
    if (!this.promptAnswered || normalized.code !== "AUTH_FAILED") return normalized;
    return new MeridianError(
      "AUTH_FAILED",
      `${this.server.name} did not accept the answer to its sign-in question. Check the code and try again.`,
      normalized.details,
    );
  }

  /** Connect. Resolves transport, verifies host key, authenticates. */
  async connect(options: ConnectOptions = {}): Promise<void> {
    if (this.statusValue === "ready") return;
    if (this.statusValue === "closed") {
      throw new MeridianError("CANCELLED", "Connection is closed");
    }
    // Concurrent callers share the single in-flight attempt; a second
    // attempt would overwrite `this.client` and leak the first socket.
    if (this.connectPromise) return this.connectPromise;
    const attempt = this.attemptConnect(options);
    this.connectPromise = attempt;
    try {
      await attempt;
    } finally {
      if (this.connectPromise === attempt) this.connectPromise = null;
    }
  }

  private async attemptConnect(options: ConnectOptions = {}): Promise<void> {
    this.activeInteractive = options.interactive === true;
    this.promptAnswered = false;
    this.statusValue = "connecting";
    this.lastErrorValue = null;
    this.observedHostKeyValue = null;
    this.hostKeyVerdictValue = null;
    // Retrying after a failure: drop the previous attempt's client/jumps
    // instead of leaking them under the new attempt.
    await this.teardownClient();
    await this.closeJumpConnections();
    const startedAt = Date.now();
    const errorContext: SshErrorContext = {
      operation: "connect",
      host: this.server.host,
      port: this.server.port,
      serverName: this.server.name,
    };

    const chain = [this.server.id].filter((id) => id.length > 0);

    try {
      const primary: ConnectTarget = {
        host: this.server.host,
        port: this.server.port,
        ...(this.server.jumpServerId ? { jumpServerId: this.server.jumpServerId } : {}),
      };
      try {
        await this.establish(primary, chain, 0);
      } catch (error) {
        const normalized = normalizeSshError(error, errorContext);
        const failover = this.server.failover;
        if (
          failover &&
          (normalized.code === "NETWORK" || normalized.code === "TIMEOUT")
        ) {
          this.logger.warn("Primary target failed; trying failover", {
            host: failover.host,
            port: failover.port,
            code: normalized.code,
          });
          // Tear down the failed primary attempt (client + any jump hops
          // it opened) before retrying, or those sockets leak.
          await this.teardownClient();
          await this.closeJumpConnections();
          // Failover target retried exactly once; never retried itself.
          await this.establish(
            {
              host: failover.host,
              port: failover.port,
              ...(failover.jumpServerId ? { jumpServerId: failover.jumpServerId } : {}),
            },
            chain,
            0,
          );
        } else {
          throw error;
        }
      }
      if (this.isClosed()) throw new MeridianError("CANCELLED", "Connection is closed");
      this.statusValue = "ready";
      this.disconnectNotified = false;
      this.latencyMsValue = Date.now() - startedAt;
    } catch (error) {
      const normalized = this.promptRejectionError(
        this.hostKeyError() ?? normalizeSshError(error, errorContext),
      );
      // A close() racing this attempt wins: never resurrect "closed" to "error".
      if (!this.isClosed()) this.statusValue = "error";
      this.lastErrorValue = normalized;
      await this.teardownClient();
      await this.closeJumpConnections();
      throw normalized;
    }
  }

  /* ------------------------------------------------------------------ */
  /* exec                                                                */
  /* ------------------------------------------------------------------ */

  async exec(command: string, options: ExecOptions = {}): Promise<ExecResult> {
    const client = this.assertReady("exec");
    const timeoutMs = options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS;
    const maxBytes = options.maxBytes ?? DEFAULT_EXEC_MAX_BYTES;

    return new Promise<ExecResult>((resolve, reject) => {
      let settled = false;
      let stream: ClientChannel | null = null;
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let exitCode: number | null = null;

      let counted = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        this.pending.delete(rejectOnce);
        if (counted) {
          counted = false;
          this.decSession();
        }
      };

      const rejectOnce = (error: MeridianError): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      const resolveOnce = (result: ExecResult): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };

      const timer = setTimeout(() => {
        try {
          stream?.close();
        } catch {
          // best effort
        }
        rejectOnce(
          new MeridianError(
            "TIMEOUT",
            `Command timed out after ${timeoutMs} ms on ${this.server.name}`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      this.pending.add(rejectOnce);

      const quotaFail = (kind: string): void => {
        try {
          stream?.close();
        } catch {
          // best effort
        }
        try {
          stream?.destroy();
        } catch {
          // best effort
        }
        rejectOnce(
          new MeridianError(
            "QUOTA",
            `Command output exceeded ${maxBytes} byte cap (${kind}) on ${this.server.name}`,
          ),
        );
      };

      try {
        client.exec(command, (err, s) => {
          if (err) {
            rejectOnce(
              this.channelError(err, { operation: "exec", host: this.server.host }),
            );
            return;
          }
          counted = true;
          this.incSession();
          try {
            options.onChannelOpen?.();
          } catch {
            // accounting hook only; never affects the command
          }
          stream = s;
          s.on("data", (chunk: Buffer) => {
            if (settled) return;
            stdoutBytes += chunk.length;
            if (stdoutBytes > maxBytes) {
              quotaFail("stdout");
              return;
            }
            stdoutChunks.push(chunk);
          });
          s.stderr.on("data", (chunk: Buffer) => {
            if (settled) return;
            stderrBytes += chunk.length;
            if (stderrBytes > maxBytes) {
              quotaFail("stderr");
              return;
            }
            stderrChunks.push(chunk);
          });
          s.on("error", (streamError: unknown) => {
            rejectOnce(
              normalizeSshError(streamError, {
                operation: "exec",
                host: this.server.host,
              }),
            );
          });
          s.on("exit", (code: number | null) => {
            exitCode = typeof code === "number" ? code : null;
          });
          s.on("close", () => {
            resolveOnce({
              stdout: Buffer.concat(stdoutChunks).toString("utf8"),
              stderr: Buffer.concat(stderrChunks).toString("utf8"),
              code: exitCode,
            });
          });
        });
      } catch (error) {
        rejectOnce(
          this.channelError(error, { operation: "exec", host: this.server.host }),
        );
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* Streaming exec (Containers T6a)                                     */
  /* ------------------------------------------------------------------ */

  /**
   * Open a streaming remote command. The returned handle buffers any output
   * produced before a data listener is attached, fires close exactly once
   * (natural exit, channel error, connection failure, or stop()), and —
   * while open — stays registered as a pending operation so a dropped
   * connection ends the stream with an error instead of hanging.
   */
  async execStream(command: string): Promise<ExecStreamHandle> {
    const client = this.assertReady("execStream");
    const handle = new ExecStreamHandleImpl();
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const failWhileOpening = (error: MeridianError): void => {
        if (settled) return;
        settled = true;
        this.pending.delete(failWhileOpening);
        reject(error);
      };
      let counted = false;
      const onEnded = (): void => {
        this.pending.delete(failHandler);
        if (counted) {
          counted = false;
          this.decSession();
        }
      };
      const failHandler = (error: MeridianError): void => {
        if (!settled) {
          failWhileOpening(error);
          return;
        }
        handle.fail(error, onEnded);
      };
      handle.setOnEnded(onEnded);
      this.pending.add(failHandler);
      try {
        client.exec(command, (err, stream) => {
          if (err) {
            failWhileOpening(
              this.channelError(err, {
                operation: "execStream",
                host: this.server.host,
              }),
            );
            return;
          }
          if (settled) {
            // Connection failed while opening: the handler above already
            // rejected; close the late channel instead of leaking it.
            try {
              stream.close();
            } catch {
              // best effort
            }
            return;
          }
          settled = true;
          this.pending.delete(failWhileOpening);
          counted = true;
          this.incSession();
          handle.attach(stream, onEnded);
          resolve();
        });
      } catch (error) {
        failWhileOpening(
          this.channelError(error, { operation: "execStream", host: this.server.host }),
        );
      }
    });
    return handle;
  }

  /* ------------------------------------------------------------------ */
  /* Shell / SFTP / forwarding (thin wrappers for later tasks)           */
  /* ------------------------------------------------------------------ */

  async openShell(options: ShellOptions = {}): Promise<ClientChannel> {
    const client = this.assertReady("openShell");
    const {
      cols,
      rows,
      term,
      height,
      width,
      interactive: _interactive,
      ...rest
    } = options;
    const window = {
      ...rest,
      term: term ?? "xterm-256color",
      cols: cols ?? 80,
      rows: rows ?? 24,
      ...(height !== undefined ? { height } : {}),
      ...(width !== undefined ? { width } : {}),
    };
    return new Promise<ClientChannel>((resolve, reject) => {
      let settled = false;
      let counted = false;
      const decOnce = (): void => {
        if (!counted) return;
        counted = false;
        this.decSession();
      };
      const rejectOnce = (error: MeridianError): void => {
        if (settled) return;
        settled = true;
        this.pending.delete(rejectOnce);
        decOnce();
        reject(error);
      };
      this.pending.add(rejectOnce);
      try {
        client.shell(window, (err, stream) => {
          if (err) {
            rejectOnce(
              this.channelError(err, {
                operation: "openShell",
                host: this.server.host,
              }),
            );
            return;
          }
          if (settled) {
            try {
              stream.close();
            } catch {
              // best effort
            }
            return;
          }
          settled = true;
          this.pending.delete(rejectOnce);
          counted = true;
          this.incSession();
          stream.on("close", decOnce);
          stream.on("error", decOnce);
          resolve(stream);
        });
      } catch (error) {
        rejectOnce(
          this.channelError(error, { operation: "openShell", host: this.server.host }),
        );
      }
    });
  }

  async openSftp(): Promise<SFTPWrapper> {
    const client = this.assertReady("openSftp");
    return new Promise<SFTPWrapper>((resolve, reject) => {
      let settled = false;
      let counted = false;
      const decOnce = (): void => {
        if (!counted) return;
        counted = false;
        this.decSession();
      };
      const rejectOnce = (error: MeridianError): void => {
        if (settled) return;
        settled = true;
        this.pending.delete(rejectOnce);
        decOnce();
        reject(error);
      };
      this.pending.add(rejectOnce);
      try {
        client.sftp((err, sftp) => {
          if (err) {
            rejectOnce(
              this.channelError(err, { operation: "openSftp", host: this.server.host }),
            );
            return;
          }
          if (settled) return;
          settled = true;
          this.pending.delete(rejectOnce);
          counted = true;
          this.incSession();
          sftp.on("close", decOnce);
          sftp.on("error", decOnce);
          resolve(sftp);
        });
      } catch (error) {
        rejectOnce(
          this.channelError(error, { operation: "openSftp", host: this.server.host }),
        );
      }
    });
  }

  async forwardOut(dstHost: string, dstPort: number): Promise<ClientChannel> {
    const client = this.assertReady("forwardOut");
    return new Promise<ClientChannel>((resolve, reject) => {
      let settled = false;
      const rejectOnce = (error: MeridianError): void => {
        if (settled) return;
        settled = true;
        this.pending.delete(rejectOnce);
        reject(error);
      };
      this.pending.add(rejectOnce);
      try {
        client.forwardOut("127.0.0.1", 0, dstHost, dstPort, (err, stream) => {
          if (err) {
            rejectOnce(
              normalizeSshError(err, {
                operation: "forwardOut",
                host: dstHost,
                port: dstPort,
              }),
            );
            return;
          }
          if (settled) return;
          settled = true;
          this.pending.delete(rejectOnce);
          resolve(stream);
        });
      } catch (error) {
        rejectOnce(
          normalizeSshError(error, { operation: "forwardOut", host: dstHost }),
        );
      }
    });
  }

  /**
   * Remote forwarding (T7b): bind `bindHost:bindPort` on the server via
   * ssh2 `forwardIn` and route accepted channels to `onConnection`.
   * Resolves with the actual bound port. Pair with {@link unforwardIn}
   * using the same handler reference.
   */
  async forwardIn(
    bindHost: string,
    bindPort: number,
    onConnection: TcpConnectionHandler,
  ): Promise<number> {
    const client = this.assertReady("forwardIn");
    return new Promise<number>((resolve, reject) => {
      let settled = false;
      const listener: TcpConnectionListener = (details, accept, rejectFn) => {
        try {
          onConnection(details, accept, rejectFn);
        } catch {
          try {
            rejectFn();
          } catch {
            // best effort
          }
        }
      };
      const rejectOnce = (error: MeridianError): void => {
        if (settled) return;
        settled = true;
        this.pending.delete(rejectOnce);
        client.removeListener("tcp connection", listener);
        this.forwardListeners.delete(onConnection);
        reject(error);
      };
      this.pending.add(rejectOnce);
      this.forwardListeners.set(onConnection, listener);
      client.on("tcp connection", listener);
      try {
        client.forwardIn(bindHost, bindPort, (err, port) => {
          if (err) {
            rejectOnce(
              normalizeSshError(err, {
                operation: "forwardIn",
                host: bindHost,
                port: bindPort,
              }),
            );
            return;
          }
          if (settled) return;
          settled = true;
          this.pending.delete(rejectOnce);
          resolve(port);
        });
      } catch (error) {
        rejectOnce(
          normalizeSshError(error, { operation: "forwardIn", host: bindHost }),
        );
      }
    });
  }

  /** Undo {@link forwardIn}: drop the listener and unbind on the server. */
  async unforwardIn(
    bindHost: string,
    bindPort: number,
    onConnection: TcpConnectionHandler,
  ): Promise<void> {
    const client = this.client;
    const listener = this.forwardListeners.get(onConnection);
    if (listener) {
      this.forwardListeners.delete(onConnection);
      client?.removeListener("tcp connection", listener);
    }
    if (!client || this.statusValue !== "ready") return;
    await new Promise<void>((resolve) => {
      try {
        client.unforwardIn(bindHost, bindPort, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  /**
   * T7b: subscribe to post-ready disconnects (drop or close()). The
   * listener fires at most once per ready→down transition; subscribing
   * again after a reconnect re-arms it. Returns an unsubscribe function.
   */
  onDisconnect(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  private notifyDisconnect(): void {
    if (this.disconnectNotified) return;
    this.disconnectNotified = true;
    for (const listener of [...this.disconnectListeners]) {
      try {
        listener();
      } catch {
        // A broken listener must not break connection teardown.
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* close                                                               */
  /* ------------------------------------------------------------------ */

  async close(): Promise<void> {
    if (this.statusValue === "closed") return;
    this.statusValue = "closed";
    // Reject everything still in flight.
    const pending = [...this.pending];
    this.pending.clear();
    const cancelled = new MeridianError(
      "CANCELLED",
      `Connection to ${this.server.name} closed`,
    );
    this.sessionCountValue = 0;
    this.notifyDisconnect();
    for (const reject of pending) reject(cancelled);
    await this.teardownClient();
    await this.closeJumpConnections();
  }

  private async closeJumpConnections(): Promise<void> {
    const jumps = this.jumpConnections;
    this.jumpConnections = [];
    for (const jump of jumps) {
      try {
        await jump.close();
      } catch {
        // best effort
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Transport                                                           */
  /* ------------------------------------------------------------------ */

  private async establish(
    target: ConnectTarget,
    chain: string[],
    depth: number,
  ): Promise<void> {
    // Per-target verdict reset: a failover attempt must not inherit the
    // primary target's unknown/mismatch verdict (wrong host in errors).
    this.observedHostKeyValue = null;
    this.hostKeyVerdictValue = null;
    const sock = await this.resolveSocket(target, chain, depth);
    let config;
    try {
      config = this.buildConnectConfig(target);
    } catch (error) {
      // Auth resolution failed after a socket/jump was opened: don't leak it.
      try {
        sock?.destroy();
      } catch {
        // best effort
      }
      throw error;
    }
    if (sock) config.sock = sock;
    await this.openClient(config, target);
  }

  private async resolveSocket(
    target: ConnectTarget,
    chain: string[],
    depth: number,
  ): Promise<Duplex | undefined> {
    // Jump host (recursive) takes precedence; else SOCKS5 proxy; else direct.
    if (target.jumpServerId) {
      return this.connectViaJump(target, chain, depth);
    }
    if (this.server.proxyId) {
      return this.connectViaSocks(target);
    }
    return undefined;
  }

  private async connectViaJump(
    target: ConnectTarget,
    chain: string[],
    depth: number,
  ): Promise<Duplex> {
    const jumpId = target.jumpServerId;
    if (!jumpId) {
      throw new MeridianError("VALIDATION", "Jump host id is missing");
    }
    if (chain.includes(jumpId)) {
      throw new MeridianError(
        "CONFLICT",
        `Jump host cycle detected involving server '${jumpId}'; ` +
          `chain: ${[...chain, jumpId].join(" -> ")}`,
      );
    }
    if (depth + 1 > MAX_JUMP_DEPTH) {
      throw new MeridianError(
        "CONFLICT",
        `Jump host chain exceeds maximum depth of ${MAX_JUMP_DEPTH}`,
      );
    }
    const jumpServer = this.resolveServer(jumpId);
    if (!jumpServer) {
      throw new MeridianError(
        "NOT_FOUND",
        `Jump host server '${jumpId}' was not found`,
      );
    }

    const jumpConnection = new SshConnection({
      server: jumpServer,
      resolveServer: this.resolveServer,
      resolveProxy: this.resolveProxy,
      resolveSecret: this.resolveSecret,
      knownHostsState: this.knownHostsState,
      logger: this.logger,
      connectTimeoutMs: this.connectTimeoutMs,
      ...(this.authPromptBroker ? { authPromptBroker: this.authPromptBroker } : {}),
    });
    this.jumpConnections.push(jumpConnection);
    // Note: recursion is bounded by MAX_JUMP_DEPTH + cycle detection.
    await jumpConnection.connectWithChain([...chain, jumpId], depth + 1, {
      interactive: this.activeInteractive,
    });

    try {
      return await jumpConnection.forwardOut(target.host, target.port);
    } catch (error) {
      try {
        await jumpConnection.close();
      } catch {
        // best effort
      }
      throw error;
    }
  }

  /** Internal connect with an explicit jump chain for cycle/depth guarding. */
  async connectWithChain(
    chain: string[],
    depth: number,
    options: ConnectOptions = {},
  ): Promise<void> {
    if (this.statusValue === "ready") return;
    if (this.connectPromise) return this.connectPromise;
    const attempt = this.attemptConnectWithChain(chain, depth, options);
    this.connectPromise = attempt;
    try {
      await attempt;
    } finally {
      if (this.connectPromise === attempt) this.connectPromise = null;
    }
  }

  private async attemptConnectWithChain(
    chain: string[],
    depth: number,
    options: ConnectOptions = {},
  ): Promise<void> {
    this.activeInteractive = options.interactive === true;
    this.promptAnswered = false;
    this.statusValue = "connecting";
    this.lastErrorValue = null;
    this.observedHostKeyValue = null;
    this.hostKeyVerdictValue = null;
    await this.teardownClient();
    await this.closeJumpConnections();
    const errorContext: SshErrorContext = {
      operation: "connect",
      host: this.server.host,
      port: this.server.port,
      serverName: this.server.name,
    };
    try {
      const target: ConnectTarget = {
        host: this.server.host,
        port: this.server.port,
        ...(this.server.jumpServerId ? { jumpServerId: this.server.jumpServerId } : {}),
      };
      await this.establish(target, chain, depth);
      if (this.isClosed()) throw new MeridianError("CANCELLED", "Connection is closed");
      this.statusValue = "ready";
      this.disconnectNotified = false;
    } catch (error) {
      const normalized = this.promptRejectionError(
        this.hostKeyError() ?? normalizeSshError(error, errorContext),
      );
      if (!this.isClosed()) this.statusValue = "error";
      this.lastErrorValue = normalized;
      await this.teardownClient();
      await this.closeJumpConnections();
      throw normalized;
    }
  }

  private async connectViaSocks(target: ConnectTarget): Promise<Duplex> {
    const proxyId = this.server.proxyId;
    if (!proxyId) throw new MeridianError("VALIDATION", "Proxy id is missing");
    const proxy = this.resolveProxy(proxyId);
    if (!proxy) {
      throw new MeridianError("NOT_FOUND", `Proxy profile '${proxyId}' was not found`);
    }
    // SOCKS5 only.
    if (proxy.authType === "key") {
      throw new MeridianError(
        "UNSUPPORTED",
        `Proxy '${proxy.name}' uses key authentication, which is not supported for SOCKS5 proxies.`,
      );
    }
    let password: string | undefined;
    if (proxy.passwordRef) {
      password = this.resolveSecret(proxy.passwordRef) ?? undefined;
    }
    try {
      const { socket } = await SocksClient.createConnection({
        command: "connect",
        destination: { host: target.host, port: target.port },
        proxy: {
          host: proxy.host,
          port: proxy.port,
          type: 5,
          ...(proxy.authType === "password" && proxy.username
            ? { userId: proxy.username }
            : {}),
          ...(password !== undefined ? { password } : {}),
        },
        timeout: this.connectTimeoutMs,
      });
      return socket;
    } catch (error) {
      throw normalizeSshError(error, {
        operation: "socks5",
        host: proxy.host,
        port: proxy.port,
      });
    }
  }

  /* ------------------------------------------------------------------ */
  /* ssh2 client                                                         */
  /* ------------------------------------------------------------------ */

  private buildConnectConfig(target: ConnectTarget): ConnectConfig {
    const auth = this.buildAuth();
    return {
      host: target.host,
      port: target.port,
      username: auth.username,
      tryKeyboard: true,
      keepaliveInterval: Math.max(0, this.server.keepaliveSeconds) * 1000,
      // T12b: ssh2's readyTimeout cannot pause while the user answers a
      // prompt, so it is disabled and openClient enforces the same budget
      // with a pausable timer.
      readyTimeout: 0,
      // ssh2 refuses to connect with agentForward set and no agent, so the
      // option is only sent when a local agent socket exists.
      ...(this.server.agentForwarding && process.env.SSH_AUTH_SOCK
        ? { agent: process.env.SSH_AUTH_SOCK, agentForward: true }
        : {}),
      ...(auth.password !== undefined ? { password: auth.password } : {}),
      ...(auth.privateKey !== undefined ? { privateKey: auth.privateKey } : {}),
      ...(auth.passphrase !== undefined ? { passphrase: auth.passphrase } : {}),
      hostVerifier: (key: Buffer, verify: (permitted: boolean) => void) => {
        let verdict: { status: "trusted" | "unknown" | "mismatch"; info: HostKeyInfo };
        try {
          verdict = verifyHostKey(this.knownHostsState, target.host, target.port, key);
        } catch (error) {
          this.logger.warn("Host key parsing failed", {
            host: target.host,
            error: error instanceof Error ? error.message : String(error),
          });
          this.hostKeyVerdictValue = "mismatch";
          verify(false);
          return;
        }
        this.observedHostKeyValue = verdict.info;
        this.hostKeyVerdictValue = verdict.status;
        // Never accept an unknown key silently; never auto-replace a mismatch.
        verify(verdict.status === "trusted");
      },
    };
  }

  private buildAuth(): {
    username: string;
    password?: string;
    privateKey?: string;
    passphrase?: string;
  } {
    const server = this.server;
    const username = server.username;

    // Password is resolvable regardless of primary auth for keyboard-interactive.
    const password =
      server.passwordRef !== undefined
        ? (this.resolveSecret(server.passwordRef) ?? undefined)
        : undefined;

    if (server.authType === "password") {
      return { username, ...(password !== undefined ? { password } : {}) };
    }

    // Key auth.
    const keyId = server.keyId;
    if (!keyId) {
      throw new MeridianError(
        "VALIDATION",
        `Server '${server.name}' has no keyId for key auth`,
      );
    }
    const privateKey = this.resolveSecret(serverKeySecretRef(keyId));
    if (!privateKey) {
      throw new MeridianError(
        "NOT_FOUND",
        `SSH key '${keyId}' has no stored private key material`,
      );
    }
    const passphraseRef =
      server.keyPassphraseRef ?? serverKeyPassphraseSecretRef(keyId);
    const passphrase = this.resolveSecret(passphraseRef) ?? undefined;
    return {
      username,
      ...(password !== undefined ? { password } : {}),
      privateKey,
      ...(passphrase !== undefined ? { passphrase } : {}),
    };
  }

  private async openClient(
    config: ConnectConfig,
    target: ConnectTarget,
  ): Promise<void> {
    const client = new Client();
    this.client = client;

    // SSH traffic here is many small request/response writes. With Nagle's
    // algorithm enabled every round trip can stall about 40 ms on the peer's
    // delayed ACK (measured in the Electron main process: 44 ms per SFTP
    // batch versus under 1 ms with TCP_NODELAY). ssh2 leaves Nagle on by
    // default. Sockets that are not TCP (a jump-host channel) have no
    // setNoDelay and are skipped by ssh2.
    client.on("connect", () => {
      client.setNoDelay(true);
    });

    const keyboardPassword =
      config.password !== undefined ? String(config.password) : undefined;

    /* T12b: pausable connect timer. The budget counts only time not spent
     * waiting for the user to answer a prompt (broker has its own limit). */
    let rejectActive: ((error: MeridianError) => void) | null = null;
    let connectTimer: NodeJS.Timeout | null = null;
    let connectBudgetMs = this.connectTimeoutMs;
    let segmentStartedAt = Date.now();
    let connectPaused = false;
    let connectTimerDone = false;
    const clearConnectTimer = (): void => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
    };
    const stopConnectTimer = (): void => {
      connectTimerDone = true;
      clearConnectTimer();
    };
    const onConnectTimeout = (): void => {
      connectTimer = null;
      if (connectTimerDone) return;
      connectTimerDone = true;
      const error = new MeridianError(
        "TIMEOUT",
        sshErrorMessage("TIMEOUT", {
          operation: "connect",
          host: target.host,
          port: target.port,
          serverName: this.server.name,
        }),
      );
      try {
        client.end();
      } catch {
        // best effort
      }
      rejectActive?.(error);
    };
    const armConnectTimer = (): void => {
      // A zero budget disables the timeout entirely (ssh2 readyTimeout: 0).
      if (connectTimerDone || connectPaused || this.connectTimeoutMs <= 0) return;
      clearConnectTimer();
      segmentStartedAt = Date.now();
      connectTimer = setTimeout(onConnectTimeout, Math.max(0, connectBudgetMs));
      connectTimer.unref?.();
    };
    const pauseConnectTimer = (): void => {
      if (connectPaused || connectTimerDone) return;
      connectPaused = true;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
        connectBudgetMs = Math.max(
          0,
          connectBudgetMs - (Date.now() - segmentStartedAt),
        );
      }
    };
    const resumeConnectTimer = (): void => {
      if (!connectPaused || connectTimerDone) return;
      connectPaused = false;
      armConnectTimer();
    };
    const failAuth = (error: MeridianError): void => {
      stopConnectTimer();
      try {
        client.end();
      } catch {
        // best effort
      }
      rejectActive?.(error);
    };

    client.on("keyboard-interactive", (name, instructions, _lang, prompts, finish) => {
      void (async (): Promise<void> => {
        const saved = keyboardPassword;
        const needsUser = prompts
          .map((prompt, index) => ({ prompt, index }))
          .filter(
            ({ prompt }) => !(saved !== undefined && isPasswordPrompt(prompt.prompt)),
          );
        if (needsUser.length === 0) {
          finish(prompts.map(() => saved ?? ""));
          return;
        }
        pauseConnectTimer();
        try {
          const broker = this.authPromptBroker;
          if (!broker) {
            throw new MeridianError(
              "AUTH_FAILED",
              `Authentication for ${this.server.name} ${NEEDS_SIGN_IN_MARKER}: the server asked a question that must be answered interactively.`,
            );
          }
          const userAnswers = await broker.ask({
            serverId: this.server.id,
            serverName: this.server.name,
            username: this.server.username,
            host: target.host,
            ...(name ? { name } : {}),
            ...(instructions ? { instructions } : {}),
            prompts: needsUser.map(({ prompt: p }) => ({
              text: p.prompt,
              echo: p.echo === true,
            })),
            interactive: this.activeInteractive,
          });
          this.promptAnswered = true;
          const answers = prompts.map(() => saved ?? "");
          needsUser.forEach(({ index }, idx) => {
            answers[index] = userAnswers[idx] ?? "";
          });
          finish(answers);
        } catch (error) {
          failAuth(
            error instanceof MeridianError
              ? error
              : normalizeSshError(error, {
                  operation: "connect",
                  host: target.host,
                  port: target.port,
                  serverName: this.server.name,
                }),
          );
        } finally {
          resumeConnectTimer();
        }
      })();
    });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const settleReject = (error: MeridianError): void => {
        if (settled) return;
        settled = true;
        stopConnectTimer();
        this.pending.delete(settleReject);
        reject(error);
      };
      const settleResolve = (): void => {
        if (settled) return;
        settled = true;
        stopConnectTimer();
        this.pending.delete(settleReject);
        resolve();
      };
      rejectActive = settleReject;
      this.pending.add(settleReject);
      armConnectTimer();

      client.on("error", (error: unknown) => {
        const normalized =
          this.hostKeyError() ??
          normalizeSshError(error, {
            operation: "connect",
            host: target.host,
            port: target.port,
            serverName: this.server.name,
          });
        if (!settled) {
          settleReject(normalized);
          return;
        }
        // Post-ready errors: mark state and reject in-flight operations.
        if (this.statusValue === "closed") return;
        this.statusValue = "error";
        this.lastErrorValue = normalized;
        this.notifyDisconnect();
        this.failPending(normalized);
      });

      client.on("close", () => {
        if (!settled) {
          settleReject(
            normalizeSshError(new Error("Connection closed before ready"), {
              operation: "connect",
              host: target.host,
              port: target.port,
            }),
          );
          return;
        }
        if (this.statusValue !== "closed") {
          this.statusValue = "error";
          this.notifyDisconnect();
          this.failPending(
            new MeridianError(
              "NETWORK",
              `Connection to ${this.server.name} was closed`,
            ),
          );
        }
      });

      try {
        client.connect(config);
        // 'ready' event resolves.
        client.on("ready", () => settleResolve());
      } catch (error) {
        settleReject(
          normalizeSshError(error, { operation: "connect", host: target.host }),
        );
      }
    });
  }

  /* ------------------------------------------------------------------ */
  /* Helpers                                                             */
  /* ------------------------------------------------------------------ */

  private hostKeyError(): MeridianError | null {
    if (this.hostKeyVerdictValue === "unknown" && this.observedHostKeyValue) {
      return new MeridianError(
        "HOST_KEY_UNKNOWN",
        sshErrorMessage("HOST_KEY_UNKNOWN", {
          host: this.observedHostKeyValue.host,
          port: this.observedHostKeyValue.port,
        }) + ` Fingerprint ${this.observedHostKeyValue.fingerprint}.`,
        { hostKey: this.observedHostKeyValue },
      );
    }
    if (this.hostKeyVerdictValue === "mismatch" && this.observedHostKeyValue) {
      return new MeridianError(
        "HOST_KEY_MISMATCH",
        sshErrorMessage("HOST_KEY_MISMATCH", {
          host: this.observedHostKeyValue.host,
          port: this.observedHostKeyValue.port,
        }) + ` Got fingerprint ${this.observedHostKeyValue.fingerprint}.`,
        { hostKey: this.observedHostKeyValue },
      );
    }
    return null;
  }

  private failPending(error: MeridianError): void {
    const pending = [...this.pending];
    this.pending.clear();
    this.sessionCountValue = 0;
    for (const reject of pending) reject(error);
  }

  private async teardownClient(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (!client) return;
    try {
      client.removeAllListeners();
      client.end();
      // Give ssh2 a tick to close the socket; never throw from teardown.
      await Promise.resolve();
    } catch {
      // best effort
    }
  }

  private assertReady(operation: string): Client {
    if (this.statusValue !== "ready" || !this.client) {
      throw new MeridianError(
        "NETWORK",
        `Cannot ${operation}: connection to ${this.server.name} is ${this.statusValue}`,
      );
    }
    return this.client;
  }
}
