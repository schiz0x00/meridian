import { randomUUID } from "node:crypto";
import { MeridianError } from "../../shared/ipc";
import type { MeridianEvent } from "../../shared/ipc";
import { snippetSchema } from "../../shared/schemas";
import type { SnippetInput } from "../../shared/schemas";
import type {
  Group,
  PersistedState,
  ScriptBatch,
  ScriptRun,
  ScriptRunStatus,
  ScriptRunSummary,
  ServerProfile,
  Snippet,
} from "../../shared/types";
import type { SecretStore } from "../store/secrets";
import type { JsonStore } from "../store/store";
import type {
  ExecStreamCloseInfo,
  ExecStreamHandle,
  SshLogger,
} from "../ssh/connection";
import { ConnectionManager } from "../ssh/connection-manager";
import { LogChunkCoalescer } from "../containers/service";

/* -------------------------------------------------------------------------- */
/* Scripts (T7a) — snippet library + batch runner                              */
/*                                                                             */
/* Delivery & cancellation design (read before changing):                      */
/* - The user's command text is NEVER interpolated into a remote command      */
/*   line. Normally it is fed verbatim on the exec channel's stdin to a       */
/*   fixed wrapper (see buildStdinWrapperCommand) which saves it to a temp    */
/*   file and runs it with the shebang interpreter if present, else `sh`.     */
/*   Fallback for handles without stdin support: the text is embedded         */
/*   through a quoted heredoc fed to `cat` (see buildHeredocWrapperCommand).  */
/*   Either way multi-line scripts, quotes, heredocs and `set -e` behave      */
/*   exactly as typed.                                                        */
/* - The temp script and pidfile live in a private `mktemp -d` directory      */
/*   (mode 700, `$TMPDIR` honoured, `umask 077` for the files inside) named   */
/*   with the server-generated run id as a prefix, so the kill command can    */
/*   find the pidfile by globbing that prefix — no control lines are mixed    */
/*   into user-visible output. The directory is removed on every exit path    */
/*   (success, failure, failed save, cancel/timeout kill).                    */
/* - Cancellation/timeout/shutdown must kill the remote PROCESS TREE, not     */
/*   just close the channel (closing does not reap e.g. `sleep 600`). The      */
/*   wrapper starts the script under `setsid` (when available) so the script  */
/*   shell is a session/process-group leader whose pid == pgid; that pid is   */
/*   written to the pidfile. Cancel/timeout then issues a SECOND exec on the  */
/*   same server (buildKillCommand) which reads the pid, TERM/KILLs the       */
/*   whole process group (`kill -TERM -$pid`), and only then is the local     */
/*   channel stopped.                                                         */
/* - If the SSH connection itself is lost mid-run, no second exec is          */
/*   possible: the remote script KEEPS RUNNING until it finishes (the         */
/*   wrapper then reaps and cleans up), and the run is marked failed with     */
/*   an error saying the script may still be running on the server.           */
/* -------------------------------------------------------------------------- */

export const MAX_OUTPUT_BYTES = 1024 * 1024;
export const STORED_OUTPUT_BYTES = 64 * 1024;
export const MAX_BATCHES_HISTORY = 200;
export const MAX_RUNNING_BATCHES = 4;
export const DEFAULT_CONCURRENCY = 4;
export const DEFAULT_TIMEOUT_SECONDS = 300;
export const MAX_TARGETS = 200;
export const MAX_COMMAND_CHARS = 100_000;
export const OUTPUT_FLUSH_MS = 50;
export const OUTPUT_CHUNK_MAX_BYTES = 64 * 1024;

const MARKER_RESERVE_BYTES = 64;
const KILL_EXEC_TIMEOUT_MS = 8_000;
const KILL_HTTP_TIMEOUT_MS = 8_000;

export type ScriptsEventEmitter = (event: MeridianEvent) => void;

export interface ScriptsServiceDeps {
  store: JsonStore<PersistedState>;
  secrets?: SecretStore;
  connectionManager?: ConnectionManager;
  logger: SshLogger;
  emit: ScriptsEventEmitter;
  /** T10d (M4): called once when a batch reaches a terminal state. */
  onBatchFinished?: (batch: ScriptBatch) => void;
}

export interface ScriptRunRequest {
  command?: string;
  /** T10d (M5): with `command`, only a history label/link (must exist);
   * without `command`, the snippet's text is executed. */
  snippetId?: string;
  serverIds: string[];
  groupIds?: string[];
  concurrency?: number;
  timeoutSeconds?: number;
}

/* -------------------------------------------------------------------------- */
/* Pure helpers (unit-tested)                                                  */
/* -------------------------------------------------------------------------- */

export function isTerminalRunStatus(status: ScriptRunStatus): boolean {
  return status === "succeeded" || status === "failed" || status === "cancelled";
}

const RUN_TRANSITIONS: Record<ScriptRunStatus, ScriptRunStatus[]> = {
  queued: ["running", "cancelled"],
  running: ["succeeded", "failed", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
};

/** State machine for a single run. Terminal states never transition out. */
export function canTransitionRun(from: ScriptRunStatus, to: ScriptRunStatus): boolean {
  return RUN_TRANSITIONS[from].includes(to);
}

/** First `maxBytes` UTF-8 bytes of `text`, never splitting a code point. */
export function sliceBytesStart(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

/** Last `maxBytes` UTF-8 bytes of `text`, never splitting a code point. */
export function sliceBytesEnd(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let start = buf.length - Math.max(0, maxBytes);
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString("utf8");
}

/**
 * Retained output capped at `capBytes`: when the total exceeds the cap, the
 * head and tail are kept with a `[... N bytes omitted ...]` marker between
 * them (N = bytes not retained). The rendered text never exceeds the cap.
 */
export class CappedOutputBuffer {
  private readonly capBytes: number;
  private readonly headLimit: number;
  private readonly tailLimit: number;
  private head = "";
  private buf = "";
  private overflowed = false;
  private total = 0;

  constructor(capBytes: number = MAX_OUTPUT_BYTES) {
    this.capBytes = capBytes;
    this.headLimit = Math.floor(capBytes / 2);
    this.tailLimit = Math.max(0, capBytes - this.headLimit - MARKER_RESERVE_BYTES);
  }

  get totalBytes(): number {
    return this.total;
  }

  get truncated(): boolean {
    return this.total > this.capBytes;
  }

  append(text: string): void {
    if (text.length === 0) return;
    this.total += Buffer.byteLength(text, "utf8");
    if (!this.overflowed) {
      if (this.total <= this.capBytes) {
        this.buf += text;
        return;
      }
      const combined = this.buf + text;
      this.head = sliceBytesStart(combined, this.headLimit);
      this.buf = sliceBytesEnd(combined, this.tailLimit);
      this.overflowed = true;
      return;
    }
    this.buf = sliceBytesEnd(this.buf + text, this.tailLimit);
  }

  /** Full retained text (head + marker + tail when truncated). */
  get text(): string {
    if (!this.overflowed) return this.buf;
    const omitted =
      this.total -
      Buffer.byteLength(this.head, "utf8") -
      Buffer.byteLength(this.buf, "utf8");
    return `${this.head}\n[... ${omitted} bytes omitted ...]\n${this.buf}`;
  }

  /**
   * A further-capped snapshot (e.g. the 64 KiB persisted form) derived from
   * the retained head/tail without duplicating the 1 MiB marker.
   */
  snapshotForCap(maxBytes: number): string {
    if (this.total <= maxBytes) return this.text;
    const headLimit = Math.floor(maxBytes / 2);
    const tailLimit = Math.max(0, maxBytes - headLimit - MARKER_RESERVE_BYTES);
    const headSource = this.overflowed ? this.head : this.buf;
    const headPart = sliceBytesStart(headSource, headLimit);
    const tailPart = sliceBytesEnd(this.buf, tailLimit);
    const omitted =
      this.total -
      Buffer.byteLength(headPart, "utf8") -
      Buffer.byteLength(tailPart, "utf8");
    return `${headPart}\n[... ${omitted} bytes omitted ...]\n${tailPart}`;
  }
}

export function validateScriptCommand(command: unknown): string {
  if (typeof command !== "string") {
    throw new MeridianError("VALIDATION", "Command must be a string");
  }
  if (command.length < 1) {
    throw new MeridianError("VALIDATION", "Command must not be empty");
  }
  if (command.length > MAX_COMMAND_CHARS) {
    throw new MeridianError(
      "VALIDATION",
      `Command exceeds ${MAX_COMMAND_CHARS} characters`,
    );
  }
  if (command.includes("\0")) {
    throw new MeridianError("VALIDATION", "Command must not contain NUL");
  }
  return command;
}

export function normalizeConcurrency(value: number | undefined): number {
  if (value === undefined) return DEFAULT_CONCURRENCY;
  if (!Number.isInteger(value) || value < 1 || value > 16) {
    throw new MeridianError(
      "VALIDATION",
      "Concurrency must be an integer between 1 and 16",
    );
  }
  return value;
}

export function normalizeTimeoutSeconds(value: number | undefined): number {
  if (value === undefined) return DEFAULT_TIMEOUT_SECONDS;
  if (!Number.isInteger(value) || value < 1 || value > 86_400) {
    throw new MeridianError(
      "VALIDATION",
      "timeoutSeconds must be an integer between 1 and 86400",
    );
  }
  return value;
}

/**
 * Targets = `serverIds` ∪ members of `groupIds`, de-duplicated (explicit
 * servers first, in caller order, then group members in store order).
 * Unknown servers/groups are NOT_FOUND; the union must hold 1–200 ids.
 */
export function resolveTargetServerIds(
  servers: ServerProfile[],
  groups: Group[],
  serverIds: unknown,
  groupIds: unknown,
): string[] {
  if (!Array.isArray(serverIds) || serverIds.some((s) => typeof s !== "string")) {
    throw new MeridianError("VALIDATION", "serverIds must be an array of strings");
  }
  const groupList =
    groupIds === undefined
      ? []
      : Array.isArray(groupIds) && groupIds.every((g) => typeof g === "string")
        ? (groupIds as string[])
        : null;
  if (groupList === null) {
    throw new MeridianError("VALIDATION", "groupIds must be an array of strings");
  }
  const knownServers = new Set(servers.map((s) => s.id));
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (id: string): void => {
    if (!seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  };
  for (const id of serverIds as string[]) {
    if (!knownServers.has(id)) {
      throw new MeridianError("NOT_FOUND", `Server '${id}' was not found`);
    }
    add(id);
  }
  for (const groupId of groupList) {
    const group = groups.find((g) => g.id === groupId);
    if (!group) {
      throw new MeridianError("NOT_FOUND", `Group '${groupId}' was not found`);
    }
    for (const server of servers) {
      if (server.groupIds.includes(groupId)) add(server.id);
    }
  }
  if (result.length < 1 || result.length > MAX_TARGETS) {
    throw new MeridianError(
      "VALIDATION",
      `A run must target between 1 and ${MAX_TARGETS} servers (got ${result.length})`,
    );
  }
  return result;
}

/**
 * Keep the newest `limit` batches (by startedAt, then input order) and only
 * the runs belonging to them (legacy runs without a batchId are kept).
 */
export function pruneBatchHistory(
  batches: ScriptBatch[],
  runs: ScriptRun[],
  limit: number = MAX_BATCHES_HISTORY,
): { batches: ScriptBatch[]; runs: ScriptRun[] } {
  const sorted = batches
    .map((batch, index) => ({ batch, index }))
    .sort((a, b) => {
      const byTime = Date.parse(b.batch.startedAt) - Date.parse(a.batch.startedAt);
      return byTime !== 0 ? byTime : b.index - a.index;
    })
    .map((entry) => entry.batch);
  const kept = sorted.slice(0, Math.max(0, limit));
  const keptIds = new Set(kept.map((b) => b.id));
  return {
    batches: kept,
    runs: runs.filter((r) => r.batchId === undefined || keptIds.has(r.batchId)),
  };
}

/* -------------------------------------------------------------------------- */
/* Remote command construction (fixed templates; only the server-generated   */
/* run id — validated below — is ever interpolated).                           */
/* -------------------------------------------------------------------------- */

function assertSafeRunId(runId: string): string {
  if (!/^[A-Za-z0-9-]+$/.test(runId)) {
    throw new MeridianError("VALIDATION", "Invalid script run id");
  }
  return runId;
}

/**
 * Remote temp locations for a run. The wrapper creates the actual directory
 * with `mktemp -d` using this run-id prefix under `${TMPDIR:-/tmp}`; `dir`
 * is therefore a shell glob fragment (quoted base + unquoted pattern) that
 * the kill command uses to locate the pidfile. Files inside are `script.sh`
 * and `pid`, created under `umask 077` in the mode-700 directory.
 */
export function scriptRemotePaths(runId: string): {
  dir: string;
  script: string;
  pid: string;
} {
  const safe = assertSafeRunId(runId);
  const dir = '"${TMPDIR:-/tmp}"/meridian-script-' + safe + ".*";
  return {
    dir,
    script: `${dir}/script.sh`,
    pid: `${dir}/pid`,
  };
}

/** Single-quote a value for safe embedding in a remote shell command. */
export function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

export interface ScriptInterpreter {
  interpreter: string;
  /** Optional single argument, as the kernel passes it (one argv entry). */
  argument?: string;
}

/**
 * Parse a `#!` first line: interpreter token plus the remainder of the line
 * as ONE optional argument (kernel semantics). Returns null when there is
 * no shebang. A bare `#!` yields an empty interpreter, which the shell will
 * fail to exec (127) just like a missing interpreter path.
 */
export function parseShebang(scriptText: string): ScriptInterpreter | null {
  const newline = scriptText.indexOf("\n");
  let firstLine = newline === -1 ? scriptText : scriptText.slice(0, newline);
  if (firstLine.endsWith("\r")) firstLine = firstLine.slice(0, -1);
  if (!firstLine.startsWith("#!")) return null;
  const rest = firstLine
    .slice(2)
    .replace(/^[ \t]+/, "")
    .replace(/[ \t]+$/, "");
  if (rest.length === 0) return { interpreter: "" };
  const splitAt = rest.search(/[ \t]/);
  if (splitAt === -1) return { interpreter: rest };
  const interpreter = rest.slice(0, splitAt);
  const argument = rest.slice(splitAt).replace(/^[ \t]+/, "");
  const hasForbiddenControl = (value: string): boolean =>
    [...value].some((ch) => {
      const code = ch.charCodeAt(0);
      return (code < 0x20 && code !== 0x09) || code === 0x7f;
    });
  if (hasForbiddenControl(interpreter) || hasForbiddenControl(argument)) {
    return null;
  }
  return argument.length > 0 ? { interpreter, argument } : { interpreter };
}

/** Interpreter for a script: its shebang if present, otherwise `sh`. */
export function resolveScriptInterpreter(scriptText: string): ScriptInterpreter {
  return parseShebang(scriptText) ?? { interpreter: "sh" };
}

/**
 * Convert CRLF line endings to LF only when EVERY line ending in the script
 * is CRLF (at least one CRLF present and no bare LF). Mixed or LF-only
 * scripts are returned untouched, as are lone CRs inside a line.
 */
export function normalizeScriptLineEndings(text: string): string {
  if (!text.includes("\r\n")) return text;
  // A bare LF is an LF not immediately preceded by CR.
  if (/(^|[^\r])\n/.test(text)) return text;
  return text.replace(/\r\n/g, "\n");
}

// Inner shell: record $1's pid (= its pgid under setsid) to the pidfile,
// then exec the interpreter ($3, with optional single arg $4) on the script
// file ($2). The script's stderr is redirected onto its stdout (`2>&1`) so
// both streams share ONE pipe: ssh2 delivers stdout/stderr as separate
// buffered streams whose data events can bunch up out of order, while a
// single pipe preserves the script's exact write order. The interpreter is
// invoked BY PATH/NAME with the file as an argument — never by executing
// the file itself — so a `noexec` temp mount does not matter, and a missing
// interpreter fails with the shell's 127 "not found" message.
const INNER_EXEC =
  'printf "%s\\n" "$$" >"$1"; ' +
  'if [ -n "${4-}" ]; then exec "$3" "$4" "$2" 2>&1; else exec "$3" "$2" 2>&1; fi';

function buildWrapperSetup(runId: string): string {
  const safe = assertSafeRunId(runId);
  return (
    "umask 077; " +
    `D=$(mktemp -d "\${TMPDIR:-/tmp}/meridian-script-${safe}.XXXXXX") || exit 99; ` +
    '[ -n "$D" ] || exit 99; TMP=$D/script.sh; PIDF=$D/pid; '
  );
}

function buildWrapperTail(scriptText: string): string {
  const { interpreter, argument } = resolveScriptInterpreter(scriptText);
  const args = `${shellQuote(interpreter)} ${shellQuote(argument ?? "")}`;
  return (
    "if command -v setsid >/dev/null 2>&1; then " +
    `setsid sh -c '${INNER_EXEC}' meridian "$PIDF" "$TMP" ${args} & ` +
    `else sh -c '${INNER_EXEC}' meridian "$PIDF" "$TMP" ${args} & fi; ` +
    'WP=$!; wait $WP; C=$?; rm -rf "$D"; exit $C'
  );
}

/**
 * Primary delivery: the command text arrives on stdin and is saved verbatim
 * to a private temp file which is then run with its shebang interpreter (or
 * `sh`). Exit code is the script's. The private directory is removed on
 * every exit path, including a failed save.
 */
export function buildStdinWrapperCommand(runId: string, scriptText = ""): string {
  return (
    buildWrapperSetup(runId) +
    'cat >"$TMP"; C=$?; if [ $C -ne 0 ]; then rm -rf "$D"; exit $C; fi; ' +
    buildWrapperTail(scriptText)
  );
}

/**
 * Fallback delivery for exec handles without stdin: the command text is
 * embedded after a quoted heredoc marker (its unique delimiter is chosen so
 * no line of the script equals it) and saved with `cat`, exactly as typed.
 */
export function buildHeredocWrapperCommand(runId: string, scriptText: string): string {
  let delimiter = `MERIDIAN_EOF_${runId.replace(/-/g, "_")}`;
  const lines = scriptText.split("\n");
  while (lines.some((line) => line === delimiter)) {
    delimiter = `${delimiter}_X`;
  }
  const body = scriptText.endsWith("\n") ? scriptText : `${scriptText}\n`;
  return (
    buildWrapperSetup(runId) +
    `cat >"$TMP" <<'${delimiter}'\n${body}${delimiter}\n` +
    `C=$?; if [ $C -ne 0 ]; then rm -rf "$D"; exit $C; fi; ` +
    buildWrapperTail(scriptText)
  );
}

/**
 * Second-exec kill: locate the run's pidfile by globbing its deterministic
 * run-id prefix (the directory is created by `mktemp -d` at run start),
 * wait briefly for the pid to appear, TERM the process group, give it a
 * short grace period, then KILL the group. Falls back to killing the pid
 * itself when it is not a group leader (no-setsid hosts).
 */
export function buildKillCommand(runId: string): string {
  const paths = scriptRemotePaths(runId);
  return (
    `PIDF=''; n=0; ` +
    `while [ $n -lt 20 ]; do for f in ${paths.pid}; do [ -f "$f" ] && PIDF=$f; done; ` +
    `[ -n "$PIDF" ] && break; sleep 0.1; n=$((n+1)); done; ` +
    `[ -n "$PIDF" ] || exit 0; ` +
    `P=$(cat "$PIDF" 2>/dev/null); ` +
    `case "$P" in ''|*[!0-9]*) exit 0;; esac; ` +
    `kill -TERM -$P 2>/dev/null || kill -TERM $P 2>/dev/null || true; ` +
    `n=0; while kill -0 -$P 2>/dev/null && [ $n -lt 10 ]; do sleep 0.1; n=$((n+1)); done; ` +
    `kill -KILL -$P 2>/dev/null || kill -KILL $P 2>/dev/null || true; exit 0`
  );
}

/* -------------------------------------------------------------------------- */
/* Snapshot helpers                                                            */
/* -------------------------------------------------------------------------- */

function cloneRunSummary(run: ScriptRunSummary): ScriptRunSummary {
  return {
    ...run,
    ...(run.error !== undefined ? { error: { ...run.error } } : {}),
  };
}

function cloneBatch(batch: ScriptBatch): ScriptBatch {
  return {
    ...batch,
    serverIds: [...batch.serverIds],
    runs: batch.runs.map(cloneRunSummary),
  };
}

function cloneSnippet(snippet: Snippet): Snippet {
  return { ...snippet, tags: [...snippet.tags] };
}

function nowIso(): string {
  return new Date().toISOString();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/* -------------------------------------------------------------------------- */
/* Internal entries                                                            */
/* -------------------------------------------------------------------------- */

interface RunEntry {
  summary: ScriptRunSummary;
  buffer: CappedOutputBuffer;
  coalescer: LogChunkCoalescer | null;
  handle: ExecStreamHandle | null;
  createdMs: number;
  startedMs: number | null;
  timeoutTimer: NodeJS.Timeout | null;
  cancelRequested: boolean;
  timedOut: boolean;
  finalized: boolean;
  killPromise: Promise<void> | null;
  finalizedPromise: Promise<void>;
  resolveFinalized: () => void;
}

interface BatchEntry {
  batch: ScriptBatch;
  commandText: string;
  concurrency: number;
  timeoutSeconds: number;
  runEntries: RunEntry[];
  batchCancelRequested: boolean;
  finished: boolean;
  nextIndex: number;
  seq: number;
  done: Promise<void>;
}

/* -------------------------------------------------------------------------- */
/* ScriptsService                                                              */
/* -------------------------------------------------------------------------- */

export class ScriptsService {
  readonly store: JsonStore<PersistedState>;
  readonly logger: SshLogger;
  readonly emit: ScriptsEventEmitter;
  readonly connectionManager: ConnectionManager;
  private readonly onBatchFinished?: (batch: ScriptBatch) => void;

  private readonly batchesById = new Map<string, BatchEntry>();
  private readonly runsById = new Map<string, { entry: BatchEntry; run: RunEntry }>();
  private closed = false;
  private seqCounter = 0;

  constructor(deps: ScriptsServiceDeps) {
    this.store = deps.store;
    this.logger = deps.logger;
    this.emit = deps.emit;
    this.onBatchFinished = deps.onBatchFinished;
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
        "ScriptsService requires a connectionManager (or secrets to build one)",
      );
    }
    this.recoverPersistedHistory();
  }

  /* ---------------------------------------------------------------------- */
  /* Helpers                                                                 */
  /* ---------------------------------------------------------------------- */

  private assertOpen(): void {
    if (this.closed) {
      throw new MeridianError("CANCELLED", "Scripts service is closed");
    }
  }

  private emitSafe(event: MeridianEvent): void {
    try {
      this.emit(event);
    } catch {
      // A broken listener must not break script operations.
    }
  }

  private emitBatch(entry: BatchEntry): void {
    this.emitSafe({ type: "scripts:batch", batch: cloneBatch(entry.batch) });
  }

  private emitSnippets(): void {
    this.emitSafe({ type: "scripts:snippets", snippets: this.listSnippets() });
  }

  private activeBatchCount(): number {
    let count = 0;
    for (const entry of this.batchesById.values()) {
      if (!entry.finished) count += 1;
    }
    return count;
  }

  /* ---------------------------------------------------------------------- */
  /* Restart recovery                                                        */
  /* ---------------------------------------------------------------------- */

  private recoverPersistedHistory(): void {
    try {
      const storedBatches = this.store.data.scriptBatches ?? [];
      const storedRuns = this.store.data.scriptRuns ?? [];
      const recoveryTime = nowIso();
      let changed = false;

      let batches = storedBatches.map((batch) => cloneBatch(batch));
      if (batches.length === 0 && storedRuns.some((r) => r.batchId !== undefined)) {
        batches = this.reconstructBatches(storedRuns);
        changed = true;
      }

      const runById = new Map(storedRuns.map((r) => [r.id, r]));
      const recoveredRuns = storedRuns.map((r) => ({ ...r }));
      const recoveredRunById = new Map(recoveredRuns.map((r) => [r.id, r]));

      for (const batch of batches) {
        for (const run of batch.runs) {
          const stored = runById.get(run.id);
          // Stored output may be capped at 64 KiB even when the live summary
          // was not truncated at 1 MiB; surface that after a restart.
          if (stored?.truncated === true && !run.truncated) {
            run.truncated = true;
            changed = true;
          }
        }
        if (batch.status !== "running") continue;
        changed = true;
        const finishedAt = batch.finishedAt ?? recoveryTime;
        batch.status = "cancelled";
        batch.finishedAt = finishedAt;
        for (const run of batch.runs) {
          if (run.status === "queued" || run.status === "running") {
            run.status = "cancelled";
            run.finishedAt ??= finishedAt;
            run.durationMs ??= Math.max(
              0,
              Date.parse(finishedAt) - Date.parse(run.startedAt),
            );
          }
          const storedRun = recoveredRunById.get(run.id);
          if (
            storedRun &&
            (storedRun.status === "queued" || storedRun.status === "running")
          ) {
            storedRun.status = "cancelled";
            storedRun.finishedAt ??= finishedAt;
            storedRun.durationMs ??= run.durationMs;
          }
        }
      }

      if (changed) {
        this.store.update((draft) => {
          draft.scriptBatches = batches;
          draft.scriptRuns = recoveredRuns;
        });
      }
    } catch (error) {
      this.logger.warn("Scripts history recovery failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private reconstructBatches(runs: ScriptRun[]): ScriptBatch[] {
    const byBatch = new Map<string, ScriptRun[]>();
    for (const run of runs) {
      if (run.batchId === undefined) continue;
      const list = byBatch.get(run.batchId) ?? [];
      list.push(run);
      byBatch.set(run.batchId, list);
    }
    const batches: ScriptBatch[] = [];
    for (const [batchId, batchRuns] of byBatch) {
      const first = batchRuns[0]!;
      const startedAt = batchRuns.reduce(
        (min, r) => (Date.parse(r.startedAt) < Date.parse(min) ? r.startedAt : min),
        first.startedAt,
      );
      const finishedCandidates = batchRuns
        .map((r) => r.finishedAt)
        .filter((v): v is string => v !== undefined)
        .sort();
      const summaries: ScriptRunSummary[] = batchRuns.map((r) => ({
        id: r.id,
        batchId,
        ...(r.snippetId !== undefined ? { snippetId: r.snippetId } : {}),
        serverId: r.serverId,
        command: r.command,
        status: r.status,
        exitCode: r.exitCode,
        startedAt: r.startedAt,
        ...(r.finishedAt !== undefined ? { finishedAt: r.finishedAt } : {}),
        ...(r.durationMs !== undefined ? { durationMs: r.durationMs } : {}),
        outputBytes: r.outputBytes ?? Buffer.byteLength(r.output, "utf8"),
        truncated: r.truncated ?? false,
        ...(r.error !== undefined ? { error: { ...r.error } } : {}),
      }));
      batches.push({
        id: batchId,
        ...(first.snippetId !== undefined ? { snippetId: first.snippetId } : {}),
        name: first.snippetId !== undefined ? "Snippet" : "Ad-hoc command",
        command: first.command,
        serverIds: batchRuns.map((r) => r.serverId),
        status: summaries.some((r) => r.status === "cancelled")
          ? "cancelled"
          : summaries.every((r) => isTerminalRunStatus(r.status))
            ? "completed"
            : "cancelled",
        startedAt,
        ...(finishedCandidates.length > 0
          ? { finishedAt: finishedCandidates[finishedCandidates.length - 1] }
          : {}),
        runs: summaries,
      });
    }
    return batches;
  }

  /* ---------------------------------------------------------------------- */
  /* Snippets (M1)                                                           */
  /* ---------------------------------------------------------------------- */

  listSnippets(): Snippet[] {
    this.assertOpen();
    return (this.store.data.snippets ?? []).map(cloneSnippet);
  }

  async saveSnippet(input: SnippetInput, id?: string): Promise<Snippet> {
    this.assertOpen();
    if (typeof input !== "object" || input === null) {
      throw new MeridianError("VALIDATION", "Snippet must be an object");
    }
    const parsed = snippetSchema.safeParse(input);
    if (!parsed.success) {
      throw new MeridianError(
        "VALIDATION",
        "Invalid snippet",
        parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      );
    }
    const value = parsed.data;
    validateScriptCommand(value.command);
    if (value.name.includes("\0") || value.description.includes("\0")) {
      throw new MeridianError("VALIDATION", "Snippet fields must not contain NUL");
    }
    const effectiveId = id ?? value.id;
    const now = nowIso();
    let saved: Snippet | null = null;
    this.store.update((draft) => {
      draft.snippets ??= [];
      const conflict = draft.snippets.find(
        (s) => s.name === value.name && s.id !== effectiveId,
      );
      if (conflict) {
        throw new MeridianError(
          "CONFLICT",
          `A snippet named '${value.name}' already exists`,
        );
      }
      if (effectiveId !== undefined) {
        const index = draft.snippets.findIndex((s) => s.id === effectiveId);
        if (index === -1) {
          throw new MeridianError(
            "NOT_FOUND",
            `Snippet '${effectiveId}' was not found`,
          );
        }
        const existing = draft.snippets[index]!;
        saved = {
          ...existing,
          name: value.name,
          command: value.command,
          description: value.description,
          tags: [...value.tags],
          id: existing.id,
          createdAt: existing.createdAt,
          updatedAt: now,
        };
        draft.snippets[index] = saved;
      } else {
        saved = {
          id: randomUUID(),
          name: value.name,
          command: value.command,
          description: value.description,
          tags: [...value.tags],
          createdAt: now,
          updatedAt: now,
        };
        draft.snippets.push(saved);
      }
    });
    this.store.flush();
    this.emitSnippets();
    return cloneSnippet(saved!);
  }

  async deleteSnippet(id: string): Promise<void> {
    this.assertOpen();
    if (typeof id !== "string" || id.length === 0) {
      throw new MeridianError("VALIDATION", "Snippet id must not be empty");
    }
    const existing = (this.store.data.snippets ?? []).find((s) => s.id === id);
    if (!existing) {
      throw new MeridianError("NOT_FOUND", `Snippet '${id}' was not found`);
    }
    // Past runs keep their snippetId/command snapshot; nothing else to clean.
    this.store.update((draft) => {
      draft.snippets = (draft.snippets ?? []).filter((s) => s.id !== id);
    });
    this.store.flush();
    this.emitSnippets();
  }

  /* ---------------------------------------------------------------------- */
  /* Batch runner (M2)                                                       */
  /* ---------------------------------------------------------------------- */

  async run(input: ScriptRunRequest): Promise<ScriptBatch> {
    this.assertOpen();
    if (typeof input !== "object" || input === null) {
      throw new MeridianError("VALIDATION", "Run input must be an object");
    }
    const hasCommand = input.command !== undefined;
    const hasSnippet = input.snippetId !== undefined;
    if (!hasCommand && !hasSnippet) {
      throw new MeridianError("VALIDATION", "A command or snippetId must be provided");
    }

    let commandText: string;
    let snippetId: string | undefined;
    let name: string;
    if (hasSnippet) {
      if (typeof input.snippetId !== "string" || input.snippetId.length === 0) {
        throw new MeridianError("VALIDATION", "snippetId must not be empty");
      }
      const snippet = (this.store.data.snippets ?? []).find(
        (s) => s.id === input.snippetId,
      );
      if (!snippet) {
        throw new MeridianError(
          "NOT_FOUND",
          `Snippet '${input.snippetId}' was not found`,
        );
      }
      snippetId = snippet.id;
      name = snippet.name;
      // T10d M5: with an explicit command, snippetId is only the label —
      // the substituted command text is what executes.
      commandText = validateScriptCommand(
        hasCommand ? (input.command as string) : snippet.command,
      );
    } else {
      commandText = validateScriptCommand(input.command);
      name = "Ad-hoc command";
    }
    // All-CRLF scripts (pasted from Windows editors) are normalized to LF
    // before delivery; mixed/LF scripts are untouched. The stored snippet
    // (if any) keeps its original text — only this run's copy is converted.
    commandText = normalizeScriptLineEndings(commandText);

    const targets = resolveTargetServerIds(
      this.store.data.servers ?? [],
      this.store.data.groups ?? [],
      input.serverIds,
      input.groupIds,
    );
    const concurrency = normalizeConcurrency(input.concurrency);
    const timeoutSeconds = normalizeTimeoutSeconds(input.timeoutSeconds);

    if (this.activeBatchCount() >= MAX_RUNNING_BATCHES) {
      throw new MeridianError(
        "QUOTA",
        `At most ${MAX_RUNNING_BATCHES} batches may run at once`,
      );
    }

    const batchId = randomUUID();
    const startedAt = nowIso();
    const createdMs = Date.now();
    const runs: ScriptRunSummary[] = targets.map((serverId) => {
      const runId = randomUUID();
      return {
        id: runId,
        batchId,
        ...(snippetId !== undefined ? { snippetId } : {}),
        serverId,
        command: commandText,
        status: "queued" as ScriptRunStatus,
        exitCode: null,
        startedAt,
        outputBytes: 0,
        truncated: false,
      };
    });
    const batch: ScriptBatch = {
      id: batchId,
      ...(snippetId !== undefined ? { snippetId } : {}),
      name,
      command: commandText,
      serverIds: [...targets],
      status: "running",
      startedAt,
      runs,
    };
    const runEntries: RunEntry[] = runs.map((summary) => {
      let resolveFinalized: () => void = () => {};
      const finalizedPromise = new Promise<void>((resolve) => {
        resolveFinalized = resolve;
      });
      return {
        summary,
        buffer: new CappedOutputBuffer(MAX_OUTPUT_BYTES),
        coalescer: null,
        handle: null,
        createdMs,
        startedMs: null,
        timeoutTimer: null,
        cancelRequested: false,
        timedOut: false,
        finalized: false,
        killPromise: null,
        finalizedPromise,
        resolveFinalized,
      };
    });

    const entry: BatchEntry = {
      batch,
      commandText,
      concurrency,
      timeoutSeconds,
      runEntries,
      batchCancelRequested: false,
      finished: false,
      nextIndex: 0,
      seq: (this.seqCounter += 1),
      done: Promise.resolve(),
    };
    this.batchesById.set(batchId, entry);
    runEntries.forEach((run) => {
      this.runsById.set(run.summary.id, { entry, run });
    });

    const snapshot = cloneBatch(batch);
    this.emitBatch(entry);
    this.persistBatch(entry, false);

    // Workers run in the background; run() resolves as soon as the batch
    // has been created and started.
    entry.done = Promise.all(
      Array.from({ length: Math.min(concurrency, runEntries.length) }, () =>
        this.workerLoop(entry),
      ),
    ).then(
      () => undefined,
      (error: unknown) => {
        this.logger.error("Scripts batch worker failed", {
          batchId,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
    void entry.done;
    return snapshot;
  }

  private async workerLoop(entry: BatchEntry): Promise<void> {
    for (;;) {
      const index = entry.nextIndex;
      entry.nextIndex += 1;
      if (index >= entry.runEntries.length) return;
      const run = entry.runEntries[index]!;
      if (run.finalized || run.summary.status !== "queued") continue;
      if (run.cancelRequested) continue;
      await this.executeRun(entry, run);
    }
  }

  private wireHandle(
    entry: BatchEntry,
    run: RunEntry,
    handle: ExecStreamHandle,
  ): Promise<ExecStreamCloseInfo> {
    run.handle = handle;
    run.coalescer = new LogChunkCoalescer(
      (chunk) => {
        run.buffer.append(chunk);
        run.summary.outputBytes = run.buffer.totalBytes;
        run.summary.truncated = run.buffer.truncated;
        this.emitSafe({
          type: "scripts:output",
          runId: run.summary.id,
          batchId: entry.batch.id,
          chunk,
        });
      },
      { flushMs: OUTPUT_FLUSH_MS, maxChunkBytes: OUTPUT_CHUNK_MAX_BYTES },
    );
    const coalescer = run.coalescer;
    handle.onData((chunk) => {
      coalescer.push(chunk);
    });
    return new Promise<ExecStreamCloseInfo>((resolve) => {
      handle.onClose((info) => resolve(info));
    });
  }

  private async executeRun(entry: BatchEntry, run: RunEntry): Promise<void> {
    const summary = run.summary;
    summary.status = "running";
    summary.startedAt = nowIso();
    run.startedMs = Date.now();
    this.emitBatch(entry);
    this.persistBatch(entry, false);

    run.timeoutTimer = setTimeout(() => {
      run.timedOut = true;
      void this.killAndStop(entry, run);
    }, entry.timeoutSeconds * 1000);
    run.timeoutTimer.unref?.();

    let handle: ExecStreamHandle;
    try {
      handle = await this.connectionManager.execStream(
        summary.serverId,
        buildStdinWrapperCommand(summary.id, entry.commandText),
        { interactive: true },
      );
    } catch (error) {
      this.finishRunWithError(entry, run, error);
      return;
    }

    let closedPromise = this.wireHandle(entry, run, handle);
    if (typeof handle.write === "function") {
      try {
        handle.write(entry.commandText);
        handle.end?.();
      } catch {
        // The close path below still finalizes the run.
      }
    } else {
      // Handle without stdin support: stop it and reopen with the script
      // embedded through a quoted heredoc instead.
      try {
        handle.stop();
      } catch {
        // best effort
      }
      await closedPromise.catch(() => undefined);
      try {
        handle = await this.connectionManager.execStream(
          summary.serverId,
          buildHeredocWrapperCommand(summary.id, entry.commandText),
          { interactive: true },
        );
      } catch (error) {
        this.finishRunWithError(entry, run, error);
        return;
      }
      closedPromise = this.wireHandle(entry, run, handle);
    }

    if (run.cancelRequested || run.timedOut || this.closed) {
      if (this.closed) run.cancelRequested = true;
      void this.killAndStop(entry, run);
    }

    const info = await closedPromise;
    this.finishRun(entry, run, info);
  }

  private finishRunWithError(entry: BatchEntry, run: RunEntry, error: unknown): void {
    if (run.finalized) return;
    const summary = run.summary;
    this.clearRunTimer(run);
    const finishedAt = nowIso();
    summary.finishedAt = finishedAt;
    summary.durationMs = Math.max(
      0,
      run.startedMs !== null ? Date.now() - run.startedMs : Date.now() - run.createdMs,
    );
    summary.outputBytes = run.buffer.totalBytes;
    summary.truncated = run.buffer.truncated;
    summary.exitCode = null;
    if (run.cancelRequested) {
      summary.status = "cancelled";
      delete summary.error;
    } else if (run.timedOut) {
      summary.status = "failed";
      summary.error = {
        code: "TIMEOUT",
        message: `Timed out after ${entry.timeoutSeconds} seconds`,
      };
    } else if (error instanceof MeridianError) {
      summary.status = "failed";
      summary.error = { code: error.code, message: error.message.slice(0, 1000) };
    } else {
      summary.status = "failed";
      summary.error = {
        code: "NETWORK",
        message: (error instanceof Error ? error.message : String(error)).slice(
          0,
          1000,
        ),
      };
    }
    this.finalizeRunTail(entry, run);
  }

  private finishRun(entry: BatchEntry, run: RunEntry, info: ExecStreamCloseInfo): void {
    if (run.finalized) return;
    const summary = run.summary;
    this.clearRunTimer(run);
    // Flush any coalesced remainder into the buffer before recording state.
    try {
      run.coalescer?.dispose();
    } catch {
      // best effort
    }
    run.coalescer = null;
    const finishedAt = nowIso();
    summary.finishedAt = finishedAt;
    summary.durationMs = Math.max(
      0,
      run.startedMs !== null ? Date.now() - run.startedMs : Date.now() - run.createdMs,
    );
    summary.outputBytes = run.buffer.totalBytes;
    summary.truncated = run.buffer.truncated;
    delete summary.error;
    if (run.cancelRequested) {
      summary.status = "cancelled";
      summary.exitCode = info.code;
    } else if (run.timedOut) {
      summary.status = "failed";
      summary.exitCode = info.code;
      summary.error = {
        code: "TIMEOUT",
        message: `Timed out after ${entry.timeoutSeconds} seconds`,
      };
    } else if (info.error) {
      // The stream ended because the connection dropped (or the channel
      // errored) while the script was running. Nothing can stop the remote
      // process now — a kill would need a fresh exec on a dead connection —
      // so it keeps running on the server until it finishes on its own.
      summary.status = "failed";
      summary.exitCode = info.code;
      summary.error = {
        code: info.error.code,
        message:
          `${info.error.message} The script may still be running on the server.`.slice(
            0,
            1000,
          ),
      };
    } else if (info.code === 0) {
      summary.status = "succeeded";
      summary.exitCode = 0;
    } else if (info.code !== null) {
      summary.status = "failed";
      summary.exitCode = info.code;
    } else {
      summary.status = "failed";
      summary.exitCode = null;
      summary.error = {
        code: "INTERNAL",
        message:
          "Command ended without an exit code (the connection may have been lost). " +
          "The script may still be running on the server.",
      };
    }
    this.finalizeRunTail(entry, run);
  }

  private finalizeQueuedCancelled(entry: BatchEntry, run: RunEntry): void {
    if (run.finalized) return;
    const summary = run.summary;
    this.clearRunTimer(run);
    summary.status = "cancelled";
    summary.exitCode = null;
    summary.finishedAt = nowIso();
    summary.durationMs = Math.max(0, Date.now() - run.createdMs);
    summary.outputBytes = run.buffer.totalBytes;
    summary.truncated = run.buffer.truncated;
    delete summary.error;
    this.finalizeRunTail(entry, run);
  }

  private finalizeRunTail(entry: BatchEntry, run: RunEntry): void {
    run.finalized = true;
    run.handle = null;
    run.resolveFinalized();
    this.emitBatch(entry);
    this.persistBatch(entry, false);
    this.checkBatchComplete(entry);
  }

  private clearRunTimer(run: RunEntry): void {
    if (run.timeoutTimer) {
      clearTimeout(run.timeoutTimer);
      run.timeoutTimer = null;
    }
  }

  private checkBatchComplete(entry: BatchEntry): void {
    if (entry.finished) return;
    if (!entry.runEntries.every((r) => r.finalized)) return;
    entry.finished = true;
    entry.batch.status = entry.batchCancelRequested ? "cancelled" : "completed";
    entry.batch.finishedAt = nowIso();
    try {
      this.onBatchFinished?.({ ...entry.batch });
    } catch {
      // Notification hook must never break batch completion.
    }
    this.emitBatch(entry);
    this.persistBatch(entry, true);
    this.pruneMemoryEntries();
  }

  /** Drop in-memory buffers for finished batches beyond the history cap. */
  private pruneMemoryEntries(): void {
    const finished = [...this.batchesById.values()]
      .filter((e) => e.finished)
      .sort((a, b) => b.seq - a.seq);
    for (const entry of finished.slice(MAX_BATCHES_HISTORY)) {
      this.batchesById.delete(entry.batch.id);
      for (const run of entry.runEntries) this.runsById.delete(run.summary.id);
    }
  }

  /**
   * Kill the remote process group over a second exec, then stop the local
   * channel so the run finalizes even if the group somehow survived.
   */
  private killAndStop(entry: BatchEntry, run: RunEntry): Promise<void> {
    if (run.killPromise) return run.killPromise;
    const serverId = run.summary.serverId;
    run.killPromise = (async () => {
      try {
        await this.connectionManager.exec(serverId, buildKillCommand(run.summary.id), {
          timeoutMs: KILL_EXEC_TIMEOUT_MS,
          maxBytes: 64 * 1024,
        });
      } catch {
        // Connection may already be gone; stopping the channel is the fallback.
      }
      try {
        run.handle?.stop();
      } catch {
        // best effort
      }
      void entry;
    })();
    return run.killPromise;
  }

  private async cancelRun(entry: BatchEntry, run: RunEntry): Promise<void> {
    if (run.finalized) return;
    run.cancelRequested = true;
    if (run.summary.status === "queued") {
      this.finalizeQueuedCancelled(entry, run);
      return;
    }
    if (run.summary.status === "running") {
      if (run.handle) {
        await this.killAndStop(entry, run);
      }
      // Wait briefly for the execute loop to finalize; never hang cancel()
      // on a run still connecting (its finish checks cancelRequested).
      await Promise.race([run.finalizedPromise, delay(KILL_HTTP_TIMEOUT_MS)]);
    }
  }

  async cancel(batchId: string, serverId?: string): Promise<void> {
    this.assertOpen();
    if (typeof batchId !== "string" || batchId.length === 0) {
      throw new MeridianError("VALIDATION", "batchId must not be empty");
    }
    const entry = this.batchesById.get(batchId);
    if (!entry) {
      const stored = (this.store.data.scriptBatches ?? []).find(
        (b) => b.id === batchId,
      );
      if (stored) return; // already finished: idempotent no-op
      throw new MeridianError("NOT_FOUND", `Script batch '${batchId}' was not found`);
    }
    if (entry.finished) return;
    if (serverId !== undefined) {
      const run = entry.runEntries.find((r) => r.summary.serverId === serverId);
      if (!run) {
        throw new MeridianError(
          "NOT_FOUND",
          `Server '${serverId}' has no run in batch '${batchId}'`,
        );
      }
      await this.cancelRun(entry, run);
      return;
    }
    entry.batchCancelRequested = true;
    await Promise.all(entry.runEntries.map((run) => this.cancelRun(entry, run)));
  }

  /* ---------------------------------------------------------------------- */
  /* History                                                                 */
  /* ---------------------------------------------------------------------- */

  async batches(): Promise<ScriptBatch[]> {
    this.assertOpen();
    const merged = new Map<string, ScriptBatch>();
    for (const batch of this.store.data.scriptBatches ?? []) {
      merged.set(batch.id, cloneBatch(batch));
    }
    for (const entry of this.batchesById.values()) {
      merged.set(entry.batch.id, cloneBatch(entry.batch));
    }
    return [...merged.values()].sort((a, b) => {
      const byTime = Date.parse(b.startedAt) - Date.parse(a.startedAt);
      if (byTime !== 0) return byTime;
      return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
    });
  }

  async output(runId: string): Promise<{ output: string; truncated: boolean }> {
    this.assertOpen();
    if (typeof runId !== "string" || runId.length === 0) {
      throw new MeridianError("VALIDATION", "runId must not be empty");
    }
    const live = this.runsById.get(runId);
    if (live) {
      return { output: live.run.buffer.text, truncated: live.run.buffer.truncated };
    }
    const stored = (this.store.data.scriptRuns ?? []).find((r) => r.id === runId);
    if (!stored) {
      throw new MeridianError("NOT_FOUND", `Script run '${runId}' was not found`);
    }
    return { output: stored.output ?? "", truncated: stored.truncated ?? false };
  }

  async deleteBatch(batchId: string): Promise<void> {
    this.assertOpen();
    if (typeof batchId !== "string" || batchId.length === 0) {
      throw new MeridianError("VALIDATION", "batchId must not be empty");
    }
    const entry = this.batchesById.get(batchId);
    if (entry && !entry.finished) {
      throw new MeridianError("CONFLICT", "Cannot delete a running batch");
    }
    const stored = (this.store.data.scriptBatches ?? []).find((b) => b.id === batchId);
    if (!entry && !stored) {
      throw new MeridianError("NOT_FOUND", `Script batch '${batchId}' was not found`);
    }
    if (stored?.status === "running") {
      throw new MeridianError("CONFLICT", "Cannot delete a running batch");
    }
    this.store.update((draft) => {
      draft.scriptBatches = (draft.scriptBatches ?? []).filter((b) => b.id !== batchId);
      draft.scriptRuns = (draft.scriptRuns ?? []).filter((r) => r.batchId !== batchId);
    });
    this.store.flush();
    if (entry) {
      this.batchesById.delete(batchId);
      for (const run of entry.runEntries) this.runsById.delete(run.summary.id);
    }
  }

  async clearHistory(): Promise<{ removed: number }> {
    this.assertOpen();
    const runningIds = new Set<string>();
    for (const entry of this.batchesById.values()) {
      if (!entry.finished) runningIds.add(entry.batch.id);
    }
    for (const batch of this.store.data.scriptBatches ?? []) {
      if (batch.status === "running") runningIds.add(batch.id);
    }
    const removedIds = new Set<string>();
    for (const batch of this.store.data.scriptBatches ?? []) {
      if (!runningIds.has(batch.id)) removedIds.add(batch.id);
    }
    for (const entry of this.batchesById.values()) {
      if (entry.finished) removedIds.add(entry.batch.id);
    }
    const removed = removedIds.size;
    this.store.update((draft) => {
      draft.scriptBatches = (draft.scriptBatches ?? []).filter((b) =>
        runningIds.has(b.id),
      );
      draft.scriptRuns = (draft.scriptRuns ?? []).filter(
        (r) => r.batchId !== undefined && runningIds.has(r.batchId),
      );
      const pruned = pruneBatchHistory(draft.scriptBatches, draft.scriptRuns);
      draft.scriptBatches = pruned.batches;
      draft.scriptRuns = pruned.runs;
    });
    this.store.flush();
    for (const entry of [...this.batchesById.values()]) {
      if (entry.finished) {
        this.batchesById.delete(entry.batch.id);
        for (const run of entry.runEntries) this.runsById.delete(run.summary.id);
      }
    }
    return { removed };
  }

  /* ---------------------------------------------------------------------- */
  /* Persistence                                                             */
  /* ---------------------------------------------------------------------- */

  private persistBatch(entry: BatchEntry, flush: boolean): void {
    const batchSnapshot = cloneBatch(entry.batch);
    const storedRuns: ScriptRun[] = entry.runEntries.map((run) => {
      const summary = run.summary;
      const storedRun: ScriptRun = {
        id: summary.id,
        batchId: entry.batch.id,
        ...(summary.snippetId !== undefined ? { snippetId: summary.snippetId } : {}),
        serverId: summary.serverId,
        command: summary.command,
        status: summary.status,
        exitCode: summary.exitCode,
        startedAt: summary.startedAt,
        ...(summary.finishedAt !== undefined ? { finishedAt: summary.finishedAt } : {}),
        output: run.buffer.snapshotForCap(STORED_OUTPUT_BYTES),
        ...(summary.durationMs !== undefined ? { durationMs: summary.durationMs } : {}),
        outputBytes: run.buffer.totalBytes,
        truncated: run.buffer.totalBytes > STORED_OUTPUT_BYTES,
        ...(summary.error !== undefined ? { error: { ...summary.error } } : {}),
      };
      return storedRun;
    });
    try {
      this.store.update((draft) => {
        draft.scriptBatches ??= [];
        draft.scriptRuns ??= [];
        draft.scriptBatches = draft.scriptBatches.filter(
          (b) => b.id !== entry.batch.id,
        );
        draft.scriptBatches.unshift(batchSnapshot);
        for (const storedRun of storedRuns) {
          const index = draft.scriptRuns.findIndex((r) => r.id === storedRun.id);
          if (index === -1) draft.scriptRuns.push(storedRun);
          else draft.scriptRuns[index] = storedRun;
        }
        const pruned = pruneBatchHistory(
          draft.scriptBatches,
          draft.scriptRuns,
          MAX_BATCHES_HISTORY,
        );
        draft.scriptBatches = pruned.batches;
        draft.scriptRuns = pruned.runs;
      });
      if (flush) this.store.flush();
    } catch (error) {
      this.logger.warn("Failed to persist script batch", {
        batchId: entry.batch.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Shutdown                                                                */
  /* ---------------------------------------------------------------------- */

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const active = [...this.batchesById.values()].filter((e) => !e.finished);
    for (const entry of active) entry.batchCancelRequested = true;
    const cancels = active.flatMap((entry) =>
      entry.runEntries
        .filter((r) => !r.finalized)
        .map((run) => this.cancelRun(entry, run)),
    );
    await Promise.race([
      Promise.allSettled([...cancels, ...active.map((e) => e.done)]),
      delay(10_000),
    ]);
    // Last resort: stop every remaining local channel.
    for (const entry of active) {
      for (const run of entry.runEntries) {
        if (!run.finalized) {
          void this.killAndStop(entry, run);
          try {
            run.handle?.stop();
          } catch {
            // best effort
          }
        }
      }
    }
    await Promise.race([Promise.allSettled(active.map((e) => e.done)), delay(3_000)]);
    try {
      this.store.flush();
    } catch {
      // best effort on quit
    }
  }
}
