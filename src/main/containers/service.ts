import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { MeridianError } from "../../shared/ipc";
import type { ErrorCode, MeridianEvent } from "../../shared/ipc";
import { containerTemplateInputSchema } from "../../shared/schemas";
import type { ContainerTemplateInput } from "../../shared/schemas";
import type {
  ComposeProject,
  ContainerAction,
  ContainerLogs,
  ContainerOverview,
  ContainerRunSpec,
  ContainerStats,
  ContainerTemplate,
  ContainerUnavailableReason,
  DockerImage,
  DockerNetwork,
  DockerSystemInfo,
  DockerVolume,
  PersistedState,
  ServerProfile,
  TemplateDeployResult,
} from "../../shared/types";
import type { SecretStore } from "../store/secrets";
import type { JsonStore } from "../store/store";
import type { ExecResult, ExecStreamHandle, SshLogger } from "../ssh/connection";
import { ConnectionManager } from "../ssh/connection-manager";
import {
  buildActionCommand,
  buildComposeActionCommand,
  buildComposeFileCheckCommand,
  buildComposeLsCommand,
  buildImagesCommand,
  buildInfoCommand,
  buildInspectCommand,
  buildListContainersCommand,
  buildLogsCommand,
  buildNetworksCommand,
  buildPullCommand,
  buildRemoveImageCommand,
  buildRunCommand,
  buildStatsCommand,
  buildSystemDfCommand,
  buildVersionCommand,
  buildVolumesCommand,
  normalizeTail,
  tokenizeCommand,
  validateComposeAction,
  validateComposeProject,
  validateContainerAction,
  validateContainerIdOrName,
  validateEnvEntry,
  validateImageReference,
  validateLabel,
  validateMount,
  validateNetworkName,
  validatePortMapping,
  validateRestartPolicy,
} from "./commands";
import type { ComposeAction } from "./commands";
import {
  parseComposeProjects,
  parseContainerList,
  parseImages,
  parseNetworks,
  parseStats,
  parseSystemDf,
  parseSystemInfo,
  parseVersion,
  parseVolumes,
} from "./parse";

/* -------------------------------------------------------------------------- */
/* Containers (T6a) — ContainerService                                         */
/*                                                                             */
/* Drives the remote `docker`/`podman` CLI over the shared SSH connection     */
/* pool. No Electron imports: events go through the injected `emit`.          */
/* -------------------------------------------------------------------------- */

export const LIST_TIMEOUT_MS = 20_000;
export const ACTION_TIMEOUT_MS = 60_000;
export const PULL_TIMEOUT_MS = 10 * 60_000;
export const COMPOSE_TIMEOUT_MS = 10 * 60_000;
export const RUN_TIMEOUT_MS = 10 * 60_000;

export const MAX_LOG_TEXT_BYTES = 1024 * 1024;
export const MAX_CONCURRENT_LOG_STREAMS = 8;
export const LOG_FLUSH_MS = 50;
export const LOG_CHUNK_MAX_BYTES = 64 * 1024;

const LIST_MAX_BYTES = 4 * 1024 * 1024;
const INSPECT_MAX_BYTES = 8 * 1024 * 1024;
const LOGS_EXEC_MAX_BYTES = 16 * 1024 * 1024;
const PULL_MAX_BYTES = 8 * 1024 * 1024;
const OUTPUT_TEXT_MAX_BYTES = 1024 * 1024;

export type ContainerEventEmitter = (event: MeridianEvent) => void;

export interface ContainerServiceDeps {
  store: JsonStore<PersistedState>;
  secrets?: SecretStore;
  connectionManager?: ConnectionManager;
  logger: SshLogger;
  emit: ContainerEventEmitter;
}

/* -------------------------------------------------------------------------- */
/* Error mapping (pure, unit-tested)                                           */
/* -------------------------------------------------------------------------- */

function firstLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed.slice(0, 500);
  }
  return "";
}

/** First few non-empty lines of CLI output, capped at 500 chars. */
export function cliErrorDetail(stdout: string, stderr: string): string {
  const source = stderr.trim().length > 0 ? stderr : stdout;
  const lines: string[] = [];
  for (const line of source.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) lines.push(trimmed);
    if (lines.length >= 3) break;
  }
  return lines.join("\n").slice(0, 500);
}

export interface UnavailableDetection {
  reason: Exclude<ContainerUnavailableReason, "disabled">;
  message: string;
}

/**
 * Classify a failed runtime probe: exit 127 / "command not found" →
 * not-installed; socket permission errors → permission-denied; daemon
 * connection failures → daemon-unavailable. Null when nothing matches.
 */
export function detectUnavailable(
  code: number | null,
  stdout: string,
  stderr: string,
): UnavailableDetection | null {
  const combined = `${stderr}\n${stdout}`;
  if (code === 127) {
    return {
      reason: "not-installed",
      message: firstLine(combined) || "Container runtime is not installed",
    };
  }
  if (
    /command not found/i.test(combined) ||
    /\b(?:docker|podman)(?:\.exe)?:\s*(?:command\s+)?not found/i.test(combined) ||
    /executable file not found/i.test(combined) ||
    /\bno such file or directory\b.*\b(?:docker|podman)\b/i.test(combined)
  ) {
    return {
      reason: "not-installed",
      message: firstLine(combined) || "Container runtime is not installed",
    };
  }
  if (
    /permission denied/i.test(combined) &&
    /(?:socket|docker|podman|dial unix|connect)/i.test(combined)
  ) {
    return {
      reason: "permission-denied",
      message:
        firstLine(combined) ||
        "Permission denied connecting to the container runtime socket",
    };
  }
  if (
    /cannot connect to the docker daemon/i.test(combined) ||
    /failed to connect to the docker api/i.test(combined) ||
    /is the docker daemon running/i.test(combined) ||
    /dial unix [^\n]*(?:docker|podman)[^\n]*\.sock/i.test(combined) ||
    /no such file or directory[^\n]*(?:docker|podman)\.sock/i.test(combined) ||
    /cannot connect[^\n]*(?:podman|docker|daemon|socket)/i.test(combined) ||
    /\bdaemon is not running\b/i.test(combined) ||
    (/connection refused/i.test(combined) &&
      /(?:docker|podman|daemon|api|socket)/i.test(combined))
  ) {
    return {
      reason: "daemon-unavailable",
      message: firstLine(combined) || "Container daemon is unavailable",
    };
  }
  return null;
}

const UNAVAILABLE_ERROR_CODES: Record<
  Exclude<ContainerUnavailableReason, "disabled">,
  ErrorCode
> = {
  "not-installed": "UNSUPPORTED",
  "permission-denied": "PERMISSION_DENIED",
  "daemon-unavailable": "DOCKER_UNAVAILABLE",
};

/** Map a failed CLI invocation (non-zero exit) to a normalised error. */
export function mapContainerCliError(
  result: ExecResult,
  context?: string,
): MeridianError {
  const where = context ? ` (${context})` : "";
  const unavailable = detectUnavailable(result.code, result.stdout, result.stderr);
  if (unavailable) {
    return new MeridianError(
      UNAVAILABLE_ERROR_CODES[unavailable.reason],
      unavailable.message,
    );
  }
  const combined = `${result.stderr}\n${result.stdout}`;
  const detail = cliErrorDetail(result.stdout, result.stderr);
  if (
    /no such (container|image|object|network|volume)/i.test(combined) ||
    /\bno such container\b/i.test(combined) ||
    /no such\b[^\n]*(?:compose|project)/i.test(combined)
  ) {
    return new MeridianError("NOT_FOUND", detail || `No such container/object${where}`);
  }
  if (
    /already in use|name is already|already exists|already running|is already/i.test(
      combined,
    ) ||
    /is not running/i.test(combined) ||
    /\bis paused\b/i.test(combined) ||
    /\bconflict\b[^\n]*(?:name|container)/i.test(combined)
  ) {
    return new MeridianError(
      "CONFLICT",
      detail || `Container operation conflicts with current state${where}`,
    );
  }
  if (
    /invalid (?:image )?reference|invalid argument/i.test(combined) &&
    !/unknown flag|unknown shorthand/i.test(combined)
  ) {
    return new MeridianError("VALIDATION", detail || `Invalid argument${where}`);
  }
  return new MeridianError(
    "INTERNAL",
    detail
      ? `Container command failed${where}: ${detail}`
      : `Container command failed${where} (exit ${result.code ?? "unknown"})`,
  );
}

function toMeridianError(error: unknown): MeridianError {
  if (error instanceof MeridianError) return error;
  const message = error instanceof Error ? error.message : String(error);
  return new MeridianError("INTERNAL", message.slice(0, 500));
}

/** Truncate text to at most `maxBytes` UTF-8 bytes (codepoint-safe). */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (bytes + size > maxBytes) break;
    out += ch;
    bytes += size;
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Log coalescing (pure, unit-tested)                                          */
/* -------------------------------------------------------------------------- */

export interface LogCoalescerOptions {
  flushMs?: number;
  maxChunkBytes?: number;
}

/**
 * Coalesces streamed log bytes into renderer events: at most one flush per
 * `flushMs` (default 50 ms), chunks of at most `maxChunkBytes` (64 KiB),
 * UTF-8 safe across chunk boundaries (StringDecoder holds partial
 * multi-byte sequences between pushes).
 */
export class LogChunkCoalescer {
  private readonly decoder = new StringDecoder("utf8");
  private readonly onChunk: (chunk: string) => void;
  private readonly flushMs: number;
  private readonly maxChunkBytes: number;
  private pending = "";
  private timer: NodeJS.Timeout | null = null;
  private disposed = false;

  constructor(onChunk: (chunk: string) => void, options: LogCoalescerOptions = {}) {
    this.onChunk = onChunk;
    this.flushMs = options.flushMs ?? LOG_FLUSH_MS;
    this.maxChunkBytes = options.maxChunkBytes ?? LOG_CHUNK_MAX_BYTES;
  }

  push(chunk: Buffer): void {
    if (this.disposed) return;
    const text = this.decoder.write(chunk);
    if (text.length === 0) return;
    const wasEmpty = this.pending.length === 0;
    this.pending += text;
    if (wasEmpty) this.schedule();
  }

  /** Emit any pending text now (also used at stream end via dispose()). */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pending.length === 0) return;
    const text = this.pending;
    this.pending = "";
    this.emitSlices(text);
  }

  /** Flush the decoder remainder and stop accepting input. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    const rest = this.decoder.end();
    if (rest.length > 0) this.pending += rest;
    this.disposed = true;
    this.flush();
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.flushMs);
    this.timer.unref?.();
  }

  private emitSlices(text: string): void {
    let current = "";
    let currentBytes = 0;
    for (const ch of text) {
      const size = Buffer.byteLength(ch, "utf8");
      if (currentBytes + size > this.maxChunkBytes && current.length > 0) {
        this.onChunk(current);
        current = "";
        currentBytes = 0;
      }
      current += ch;
      currentBytes += size;
    }
    if (current.length > 0) this.onChunk(current);
  }
}

/* -------------------------------------------------------------------------- */
/* ContainerService                                                            */
/* -------------------------------------------------------------------------- */

interface LogStreamEntry {
  streamId: string;
  serverId: string;
  containerId: string;
  handle: ExecStreamHandle;
  coalescer: LogChunkCoalescer;
  ended: boolean;
  stopRequested: boolean;
}

export class ContainerService {
  readonly store: JsonStore<PersistedState>;
  readonly logger: SshLogger;
  readonly emit: ContainerEventEmitter;
  readonly connectionManager: ConnectionManager;

  private readonly streams = new Map<string, LogStreamEntry>();
  private closed = false;

  constructor(deps: ContainerServiceDeps) {
    this.store = deps.store;
    this.logger = deps.logger;
    this.emit = deps.emit;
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
        "ContainerService requires a connectionManager (or secrets to build one)",
      );
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Helpers                                                                 */
  /* ---------------------------------------------------------------------- */

  private assertOpen(): void {
    if (this.closed) {
      throw new MeridianError("CANCELLED", "Container service is closed");
    }
  }

  private getServer(serverId: string): ServerProfile {
    this.assertOpen();
    if (typeof serverId !== "string" || serverId.length === 0) {
      throw new MeridianError("VALIDATION", "Server id must not be empty");
    }
    const server = this.store.data.servers.find((s) => s.id === serverId);
    if (!server) {
      throw new MeridianError("NOT_FOUND", `Server '${serverId}' was not found`);
    }
    return server;
  }

  /** Server + runtime, requiring containers to be enabled. */
  private requireEnabledServer(serverId: string): ServerProfile {
    const server = this.getServer(serverId);
    if (!server.containersEnabled) {
      throw new MeridianError(
        "VALIDATION",
        `Containers are disabled for server '${server.name}'`,
      );
    }
    return server;
  }

  private async execChecked(
    serverId: string,
    command: string,
    options: { timeoutMs?: number; maxBytes?: number; context?: string },
  ): Promise<ExecResult> {
    const result = await this.connectionManager.exec(serverId, command, {
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    });
    if (result.code !== 0) {
      throw mapContainerCliError(result, options.context);
    }
    return result;
  }

  private emitSafe(event: MeridianEvent): void {
    try {
      this.emit(event);
    } catch {
      // A broken listener must not break container operations.
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Overview / availability                                                 */
  /* ---------------------------------------------------------------------- */

  async overview(serverId: string): Promise<ContainerOverview> {
    const server = this.getServer(serverId);
    const runtime = server.containerRuntime;
    if (!server.containersEnabled) {
      return {
        runtime,
        available: false,
        unavailableReason: "disabled",
        message: "Containers are disabled for this server",
        containers: [],
      };
    }
    const versionResult = await this.connectionManager.exec(
      serverId,
      buildVersionCommand(runtime),
      { timeoutMs: LIST_TIMEOUT_MS, maxBytes: 1024 * 1024 },
    );
    if (versionResult.code !== 0) {
      const detected = detectUnavailable(
        versionResult.code,
        versionResult.stdout,
        versionResult.stderr,
      );
      return {
        runtime,
        available: false,
        unavailableReason: detected?.reason ?? "daemon-unavailable",
        message:
          detected?.message ||
          cliErrorDetail(versionResult.stdout, versionResult.stderr) ||
          `${runtime} daemon is unavailable`,
        containers: [],
      };
    }
    const version = parseVersion(versionResult.stdout) ?? undefined;
    const psResult = await this.connectionManager.exec(
      serverId,
      buildListContainersCommand(runtime),
      { timeoutMs: LIST_TIMEOUT_MS, maxBytes: LIST_MAX_BYTES },
    );
    if (psResult.code !== 0) {
      const detected = detectUnavailable(
        psResult.code,
        psResult.stdout,
        psResult.stderr,
      );
      return {
        runtime,
        available: false,
        unavailableReason: detected?.reason ?? "daemon-unavailable",
        message:
          detected?.message ||
          cliErrorDetail(psResult.stdout, psResult.stderr) ||
          `${runtime} daemon is unavailable`,
        containers: [],
      };
    }
    const { items, skipped } = parseContainerList(psResult.stdout, runtime);
    if (skipped > 0) {
      this.logger.warn("Skipped unparseable container records", {
        serverId,
        skipped,
      });
    }
    return {
      runtime,
      available: true,
      ...(version !== undefined ? { version } : {}),
      containers: items,
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Container lifecycle                                                     */
  /* ---------------------------------------------------------------------- */

  async action(
    serverId: string,
    containerId: string,
    action: ContainerAction,
    options: { force?: boolean; removeVolumes?: boolean } = {},
  ): Promise<void> {
    const server = this.requireEnabledServer(serverId);
    const validAction = validateContainerAction(action as string);
    const validId = validateContainerIdOrName(containerId);
    await this.execChecked(
      serverId,
      buildActionCommand(server.containerRuntime, validId, validAction, {
        force: options.force === true,
        removeVolumes: options.removeVolumes === true,
      }),
      {
        timeoutMs: ACTION_TIMEOUT_MS,
        maxBytes: 1024 * 1024,
        context: `${validAction} container ${validId}`,
      },
    );
  }

  async inspect(serverId: string, containerId: string): Promise<string> {
    const server = this.requireEnabledServer(serverId);
    const validId = validateContainerIdOrName(containerId);
    const result = await this.execChecked(
      serverId,
      buildInspectCommand(server.containerRuntime, validId),
      {
        timeoutMs: LIST_TIMEOUT_MS,
        maxBytes: INSPECT_MAX_BYTES,
        context: `inspect container ${validId}`,
      },
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout) as unknown;
    } catch {
      throw new MeridianError(
        "INTERNAL",
        `Inspect for container '${validId}' did not return valid JSON`,
      );
    }
    return JSON.stringify(parsed, null, 2);
  }

  async run(
    serverId: string,
    spec: ContainerRunSpec,
  ): Promise<{ containerId: string }> {
    const server = this.requireEnabledServer(serverId);
    const command = buildRunCommand(server.containerRuntime, spec);
    const result = await this.execChecked(serverId, command, {
      timeoutMs: RUN_TIMEOUT_MS,
      maxBytes: LIST_MAX_BYTES,
      context: "run container",
    });
    const containerId = result.stdout.trim().split(/\s+/)[0] ?? "";
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(containerId)) {
      throw new MeridianError(
        "INTERNAL",
        "Container run did not return a container id",
      );
    }
    return { containerId };
  }

  /* ---------------------------------------------------------------------- */
  /* Logs                                                                    */
  /* ---------------------------------------------------------------------- */

  private resolveTail(tail: number | undefined): number {
    return normalizeTail(tail);
  }

  async logs(
    serverId: string,
    containerId: string,
    options: { tail?: number; timestamps?: boolean } = {},
  ): Promise<ContainerLogs> {
    const server = this.requireEnabledServer(serverId);
    const validId = validateContainerIdOrName(containerId);
    const tail = this.resolveTail(options.tail);
    const result = await this.execChecked(
      serverId,
      buildLogsCommand(server.containerRuntime, validId, {
        tail,
        timestamps: options.timestamps === true,
      }),
      {
        timeoutMs: LIST_TIMEOUT_MS,
        maxBytes: LOGS_EXEC_MAX_BYTES,
        context: `logs for container ${validId}`,
      },
    );
    // stdout and stderr are merged remotely (`2>&1`); append anything the
    // transport still separated rather than dropping it.
    const text =
      result.stderr.length > 0 ? `${result.stdout}${result.stderr}` : result.stdout;
    const truncated = Buffer.byteLength(text, "utf8") > MAX_LOG_TEXT_BYTES;
    return {
      text: truncated ? truncateUtf8(text, MAX_LOG_TEXT_BYTES) : text,
      truncated,
    };
  }

  async followLogs(
    serverId: string,
    containerId: string,
    options: { tail?: number; timestamps?: boolean } = {},
  ): Promise<{ streamId: string }> {
    const server = this.requireEnabledServer(serverId);
    const validId = validateContainerIdOrName(containerId);
    const tail = this.resolveTail(options.tail);
    if (this.streams.size >= MAX_CONCURRENT_LOG_STREAMS) {
      throw new MeridianError(
        "QUOTA",
        `At most ${MAX_CONCURRENT_LOG_STREAMS} concurrent log streams are allowed`,
      );
    }
    const command = buildLogsCommand(server.containerRuntime, validId, {
      tail,
      timestamps: options.timestamps === true,
      follow: true,
    });
    const handle = await this.connectionManager.execStream(serverId, command);
    if (this.streams.size >= MAX_CONCURRENT_LOG_STREAMS || this.closed) {
      try {
        handle.stop();
      } catch {
        // best effort
      }
      if (this.closed) {
        throw new MeridianError("CANCELLED", "Container service is closed");
      }
      throw new MeridianError(
        "QUOTA",
        `At most ${MAX_CONCURRENT_LOG_STREAMS} concurrent log streams are allowed`,
      );
    }
    const streamId = randomUUID();
    const entry: LogStreamEntry = {
      streamId,
      serverId,
      containerId: validId,
      handle,
      coalescer: new LogChunkCoalescer((chunk) => {
        this.emitSafe({ type: "containers:log", streamId, chunk });
      }),
      ended: false,
      stopRequested: false,
    };
    this.streams.set(streamId, entry);
    handle.onData((chunk) => {
      entry.coalescer.push(chunk);
    });
    handle.onClose((info) => {
      if (entry.stopRequested || info.stopped === true) {
        this.endStream(entry, "stopped");
      } else if (info.error) {
        this.endStream(entry, "error", info.error.message);
      } else if (info.code !== null && info.code !== 0) {
        this.endStream(entry, "error", `Log stream exited with code ${info.code}`);
      } else {
        this.endStream(entry, "exited");
      }
    });
    return { streamId };
  }

  async stopLogs(streamId: string): Promise<void> {
    const entry = this.streams.get(streamId);
    if (!entry) return; // idempotent, like terminal close
    entry.stopRequested = true;
    try {
      entry.handle.stop();
    } catch {
      // best effort; endStream below guarantees the logEnd event
    }
    this.endStream(entry, "stopped");
  }

  /** Number of currently open follow streams (diagnostics/tests). */
  activeLogStreams(): number {
    return this.streams.size;
  }

  private endStream(
    entry: LogStreamEntry,
    reason: "stopped" | "exited" | "error",
    message?: string,
  ): void {
    if (entry.ended) return;
    entry.ended = true;
    this.streams.delete(entry.streamId);
    try {
      entry.coalescer.dispose();
    } catch {
      // best effort flush
    }
    this.emitSafe({
      type: "containers:logEnd",
      streamId: entry.streamId,
      reason,
      ...(message !== undefined ? { message } : {}),
    });
  }

  /** End every open stream (shutdown / pooled-connection close). */
  async endAllStreams(): Promise<void> {
    const entries = [...this.streams.values()];
    for (const entry of entries) {
      entry.stopRequested = true;
      try {
        entry.handle.stop();
      } catch {
        // best effort
      }
      this.endStream(entry, "stopped");
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Stats / images / volumes / networks / system                            */
  /* ---------------------------------------------------------------------- */

  async stats(serverId: string): Promise<ContainerStats[]> {
    const server = this.requireEnabledServer(serverId);
    const result = await this.execChecked(
      serverId,
      buildStatsCommand(server.containerRuntime),
      { timeoutMs: LIST_TIMEOUT_MS, maxBytes: LIST_MAX_BYTES, context: "stats" },
    );
    const { items, skipped } = parseStats(result.stdout);
    if (skipped > 0) {
      this.logger.warn("Skipped unparseable stats records", { serverId, skipped });
    }
    return items;
  }

  async images(serverId: string): Promise<DockerImage[]> {
    const server = this.requireEnabledServer(serverId);
    const result = await this.execChecked(
      serverId,
      buildImagesCommand(server.containerRuntime),
      { timeoutMs: LIST_TIMEOUT_MS, maxBytes: LIST_MAX_BYTES, context: "images" },
    );
    return parseImages(result.stdout).items;
  }

  async volumes(serverId: string): Promise<DockerVolume[]> {
    const server = this.requireEnabledServer(serverId);
    const result = await this.execChecked(
      serverId,
      buildVolumesCommand(server.containerRuntime),
      { timeoutMs: LIST_TIMEOUT_MS, maxBytes: LIST_MAX_BYTES, context: "volumes" },
    );
    return parseVolumes(result.stdout).items;
  }

  async networks(serverId: string): Promise<DockerNetwork[]> {
    const server = this.requireEnabledServer(serverId);
    const result = await this.execChecked(
      serverId,
      buildNetworksCommand(server.containerRuntime),
      { timeoutMs: LIST_TIMEOUT_MS, maxBytes: LIST_MAX_BYTES, context: "networks" },
    );
    return parseNetworks(result.stdout).items;
  }

  async system(serverId: string): Promise<DockerSystemInfo> {
    const server = this.requireEnabledServer(serverId);
    const runtime = server.containerRuntime;

    const versionResult = await this.execChecked(
      serverId,
      buildVersionCommand(runtime),
      { timeoutMs: LIST_TIMEOUT_MS, maxBytes: 1024 * 1024, context: "version" },
    );
    const version = parseVersion(versionResult.stdout) ?? "";

    // info and df are best-effort individually (e.g. podman builds without
    // `system df`): a hard runtime-availability failure still surfaces.
    let counts: ReturnType<typeof parseSystemInfo> = {};
    const infoResult = await this.connectionManager
      .exec(serverId, buildInfoCommand(runtime), {
        timeoutMs: LIST_TIMEOUT_MS,
        maxBytes: LIST_MAX_BYTES,
      })
      .catch((error: unknown) => {
        throw toMeridianError(error);
      });
    if (infoResult.code === 0) {
      counts = parseSystemInfo(infoResult.stdout);
    } else {
      const detected = detectUnavailable(
        infoResult.code,
        infoResult.stdout,
        infoResult.stderr,
      );
      if (detected) throw mapContainerCliError(infoResult, "info");
    }

    let df: ReturnType<typeof parseSystemDf> = { diskUsed: 0 };
    const dfResult = await this.connectionManager.exec(
      serverId,
      buildSystemDfCommand(runtime),
      { timeoutMs: LIST_TIMEOUT_MS, maxBytes: LIST_MAX_BYTES },
    );
    if (dfResult.code === 0) {
      df = parseSystemDf(dfResult.stdout);
    } else {
      const detected = detectUnavailable(
        dfResult.code,
        dfResult.stdout,
        dfResult.stderr,
      );
      if (detected) throw mapContainerCliError(dfResult, "system df");
    }

    // `info`/`df` carry no network count; take it from the network list
    // when available, defaulting to 0 rather than failing the whole call.
    let networks = 0;
    try {
      const netResult = await this.connectionManager.exec(
        serverId,
        buildNetworksCommand(runtime),
        { timeoutMs: LIST_TIMEOUT_MS, maxBytes: LIST_MAX_BYTES },
      );
      if (netResult.code === 0) {
        networks = parseNetworks(netResult.stdout).items.length;
      }
    } catch {
      networks = 0;
    }

    return {
      runtime,
      version,
      containers: counts.containers ?? df.containers ?? 0,
      containersRunning: counts.containersRunning ?? 0,
      images: counts.images ?? df.images ?? 0,
      volumes: df.volumes ?? 0,
      networks,
      diskUsed: df.diskUsed,
      // The runtime reports no disk total; keep mirroring for
      // compatibility but say so explicitly.
      diskTotal: df.diskUsed,
      diskTotalKnown: false,
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Images: pull / remove                                                   */
  /* ---------------------------------------------------------------------- */

  private mergeOutput(result: ExecResult): string {
    const text =
      result.stderr.length > 0 && !result.stdout.includes(result.stderr)
        ? `${result.stdout}${result.stderr}`
        : result.stdout;
    return truncateUtf8(text, OUTPUT_TEXT_MAX_BYTES);
  }

  async pullImage(serverId: string, reference: string): Promise<{ output: string }> {
    const server = this.requireEnabledServer(serverId);
    const ref = validateImageReference(reference);
    const result = await this.execChecked(
      serverId,
      buildPullCommand(server.containerRuntime, ref),
      {
        timeoutMs: PULL_TIMEOUT_MS,
        maxBytes: PULL_MAX_BYTES,
        context: `pull image ${ref}`,
      },
    );
    return { output: this.mergeOutput(result) };
  }

  async removeImage(serverId: string, imageId: string, force = false): Promise<void> {
    const server = this.requireEnabledServer(serverId);
    const ref = validateImageReference(imageId, "Image id");
    await this.execChecked(
      serverId,
      buildRemoveImageCommand(server.containerRuntime, ref, force === true),
      {
        timeoutMs: ACTION_TIMEOUT_MS,
        maxBytes: 1024 * 1024,
        context: `remove image ${ref}`,
      },
    );
  }

  /* ---------------------------------------------------------------------- */
  /* Compose                                                                 */
  /* ---------------------------------------------------------------------- */

  async composeProjects(serverId: string): Promise<ComposeProject[]> {
    const server = this.requireEnabledServer(serverId);
    const result = await this.execChecked(
      serverId,
      buildComposeLsCommand(server.containerRuntime),
      {
        timeoutMs: LIST_TIMEOUT_MS,
        maxBytes: LIST_MAX_BYTES,
        context: "compose ls",
      },
    );
    return parseComposeProjects(result.stdout).items;
  }

  /** The config files Compose reports for a project, checked to be readable on
   *  the server. Looked up here so no path ever comes from the renderer. */
  private async composeConfigFiles(
    serverId: string,
    project: string,
  ): Promise<string[]> {
    const projects = await this.composeProjects(serverId);
    const listed = projects.find((p) => p.name === project);
    if (!listed) {
      throw new MeridianError(
        "NOT_FOUND",
        `Compose project '${project}' was not found: Compose no longer lists it`,
      );
    }
    const files = listed.configFiles;
    const noFile = `Compose reports no config file for project '${project}'`;
    if (files.length === 0) {
      throw new MeridianError("NOT_FOUND", noFile);
    }
    const relative = files.find((file) => !file.startsWith("/"));
    if (relative !== undefined) {
      throw new MeridianError(
        "NOT_FOUND",
        `${noFile} that can be used: '${relative}' is not an absolute path`,
      );
    }
    for (const file of files) {
      const result = await this.connectionManager.exec(
        serverId,
        buildComposeFileCheckCommand(file),
        { timeoutMs: LIST_TIMEOUT_MS },
      );
      if (result.code === 1) {
        throw new MeridianError(
          "NOT_FOUND",
          `Config file '${file}' of compose project '${project}' was not found on the server or can't be read by the login user`,
        );
      }
      if (result.code !== 0) {
        throw mapContainerCliError(result, `compose up ${project}`);
      }
    }
    return files;
  }

  async composeAction(
    serverId: string,
    project: string,
    action: ComposeAction,
  ): Promise<{ output: string }> {
    const server = this.requireEnabledServer(serverId);
    const validProject = validateComposeProject(project);
    const validAction = validateComposeAction(action as string);
    const configFiles =
      validAction === "up" ? await this.composeConfigFiles(serverId, validProject) : [];
    const result = await this.execChecked(
      serverId,
      buildComposeActionCommand(
        server.containerRuntime,
        validProject,
        validAction,
        configFiles,
      ),
      {
        timeoutMs: COMPOSE_TIMEOUT_MS,
        maxBytes: LIST_MAX_BYTES,
        context: `compose ${validAction} ${validProject}`,
      },
    );
    return { output: this.mergeOutput(result) };
  }

  /* ---------------------------------------------------------------------- */
  /* Templates                                                               */
  /* ---------------------------------------------------------------------- */

  listTemplates(): ContainerTemplate[] {
    this.assertOpen();
    return this.store.data.containerTemplates.map((t) => ({
      ...t,
      ports: [...t.ports],
      env: [...t.env],
      mounts: [...t.mounts],
      labels: [...t.labels],
      serverIds: [...t.serverIds],
    }));
  }

  private emitTemplates(): void {
    this.emitSafe({
      type: "containers:templates",
      templates: this.listTemplates(),
    });
  }

  private validateTemplateInput(input: ContainerTemplateInput): ContainerTemplateInput {
    if (typeof input !== "object" || input === null) {
      throw new MeridianError("VALIDATION", "Container template must be an object");
    }
    const parsed = containerTemplateInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new MeridianError(
        "VALIDATION",
        "Invalid container template",
        parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      );
    }
    const value = parsed.data;
    // Authoritative re-validation with the command-layer validators.
    validateImageReference(value.image);
    for (const p of value.ports) validatePortMapping(p);
    for (const e of value.env) validateEnvEntry(e);
    for (const m of value.mounts) validateMount(m);
    for (const l of value.labels) validateLabel(l);
    if (value.command !== undefined && value.command.length > 0) {
      tokenizeCommand(value.command);
    }
    if (value.network !== undefined) validateNetworkName(value.network);
    if (value.restartPolicy !== undefined) {
      validateRestartPolicy(value.restartPolicy);
    }
    const known = new Set(this.store.data.servers.map((s) => s.id));
    const missing = value.serverIds.filter((id) => !known.has(id));
    if (missing.length > 0) {
      throw new MeridianError(
        "VALIDATION",
        `Template references unknown server(s): ${missing.join(", ")}`,
      );
    }
    return value;
  }

  async saveTemplate(
    input: ContainerTemplateInput,
    id?: string,
  ): Promise<ContainerTemplate> {
    this.assertOpen();
    const value = this.validateTemplateInput(input);
    const now = new Date().toISOString();
    let saved: ContainerTemplate | null = null;
    this.store.update((draft) => {
      const fields = {
        name: value.name,
        image: value.image,
        command: value.command ?? "",
        ports: [...value.ports],
        env: [...value.env],
        mounts: [...value.mounts],
        labels: [...value.labels],
        serverIds: [...value.serverIds],
        ...(value.restartPolicy !== undefined
          ? { restartPolicy: value.restartPolicy }
          : {}),
        ...(value.network !== undefined ? { network: value.network } : {}),
      };
      if (id !== undefined) {
        const index = draft.containerTemplates.findIndex((t) => t.id === id);
        if (index === -1) {
          throw new MeridianError(
            "NOT_FOUND",
            `Container template '${id}' was not found`,
          );
        }
        const existing = draft.containerTemplates[index]!;
        saved = {
          ...existing,
          ...fields,
          id: existing.id,
          createdAt: existing.createdAt,
          updatedAt: now,
        };
        draft.containerTemplates[index] = saved;
      } else {
        saved = {
          ...fields,
          id: randomUUID(),
          createdAt: now,
          updatedAt: now,
        };
        draft.containerTemplates.push(saved);
      }
    });
    this.store.flush();
    this.emitTemplates();
    const result = saved!;
    return {
      ...result,
      ports: [...result.ports],
      env: [...result.env],
      mounts: [...result.mounts],
      labels: [...result.labels],
      serverIds: [...result.serverIds],
    };
  }

  async deleteTemplate(id: string): Promise<void> {
    this.assertOpen();
    const existing = this.store.data.containerTemplates.find((t) => t.id === id);
    if (!existing) {
      throw new MeridianError("NOT_FOUND", `Container template '${id}' was not found`);
    }
    this.store.update((draft) => {
      draft.containerTemplates = draft.containerTemplates.filter((t) => t.id !== id);
    });
    this.store.flush();
    this.emitTemplates();
  }

  async deployTemplate(
    id: string,
    serverIds: string[],
  ): Promise<TemplateDeployResult[]> {
    this.assertOpen();
    if (!Array.isArray(serverIds) || serverIds.some((s) => typeof s !== "string")) {
      throw new MeridianError("VALIDATION", "serverIds must be an array of strings");
    }
    const template = this.store.data.containerTemplates.find((t) => t.id === id);
    if (!template) {
      throw new MeridianError("NOT_FOUND", `Container template '${id}' was not found`);
    }
    // The template has no separate container-name field; reuse the template
    // name as the container name only when it is a valid container name.
    let containerName: string | undefined;
    try {
      containerName = validateContainerIdOrName(template.name, "Container name");
    } catch {
      containerName = undefined;
    }
    const spec: ContainerRunSpec = {
      ...(containerName !== undefined ? { name: containerName } : {}),
      image: template.image,
      ...(template.command.length > 0 ? { command: template.command } : {}),
      ports: [...template.ports],
      env: [...template.env],
      mounts: [...template.mounts],
      labels: [...template.labels],
      ...(template.restartPolicy !== undefined
        ? { restartPolicy: template.restartPolicy }
        : {}),
      ...(template.network !== undefined ? { network: template.network } : {}),
    };

    const results: TemplateDeployResult[] = serverIds.map((serverId) => ({
      serverId,
      ok: false,
    }));
    const concurrency = 4;
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= serverIds.length) return;
        const serverId = serverIds[index]!;
        try {
          const { containerId } = await this.run(serverId, spec);
          let deployedName = containerName;
          if (deployedName === undefined) {
            deployedName = await this.readContainerName(serverId, containerId);
          }
          results[index] = {
            serverId,
            ok: true,
            containerId,
            ...(deployedName !== undefined ? { containerName: deployedName } : {}),
          };
        } catch (error) {
          const normalized = toMeridianError(error);
          results[index] = {
            serverId,
            ok: false,
            error: { code: normalized.code, message: normalized.message },
          };
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, serverIds.length) }, () => worker()),
    );
    return results;
  }

  /** Best-effort read-back of a container's name via inspect (the name
   *  Docker/Podman generated when the run spec gave none). */
  private async readContainerName(
    serverId: string,
    containerId: string,
  ): Promise<string | undefined> {
    try {
      const raw = await this.inspect(serverId, containerId);
      const parsed: unknown = JSON.parse(raw);
      const first = Array.isArray(parsed) ? parsed[0] : parsed;
      if (typeof first !== "object" || first === null || Array.isArray(first)) {
        return undefined;
      }
      const nameValue = (first as Record<string, unknown>).Name;
      if (typeof nameValue !== "string" || nameValue.length === 0) return undefined;
      const stripped = nameValue.startsWith("/") ? nameValue.slice(1) : nameValue;
      return validateContainerIdOrName(stripped, "Container name");
    } catch {
      return undefined;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Shutdown                                                                */
  /* ---------------------------------------------------------------------- */

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.endAllStreams();
  }
}
