import { MeridianError } from "../../shared/ipc";
import type { ErrorCode } from "../../shared/ipc";

/* -------------------------------------------------------------------------- */
/* Context                                                                     */
/* -------------------------------------------------------------------------- */

export interface SshErrorContext {
  /** What was being attempted, e.g. "connect", "exec", "sftp", "forward". */
  operation?: string;
  host?: string;
  port?: number;
  /** Server display name; never a secret. */
  serverName?: string;
}

/* -------------------------------------------------------------------------- */
/* ssh2 error shape                                                            */
/* -------------------------------------------------------------------------- */

interface Ssh2LikeError {
  message?: unknown;
  level?: unknown;
  code?: unknown;
  name?: unknown;
  /** Some libraries nest the underlying error. */
  cause?: unknown;
  details?: unknown;
  channelOpenFailure?: unknown;
  causeMessage?: unknown;
}

const TIMEOUT_MESSAGE_PATTERN =
  /timed?\s*out|timeout|ETIMEDOUT|handshake timed out|keepalive timeout/i;
const AUTH_MESSAGE_PATTERN =
  /all configured authentication methods failed|authentication failed|permission denied \(publickey|no supported authentication|unable to authenticate|auth.*fail/i;
const HOST_KEY_MESSAGE_PATTERN =
  /host key verification failed|host denied \(verification failed\)/i;
const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EPROTO",
  "ERR_SOCKET_CLOSED",
  "ERR_STREAM_DESTROYED",
  "ESHUTDOWN",
  "UND_ERR_CONNECT_TIMEOUT",
]);
const TIMEOUT_CODES = new Set(["ETIMEDOUT", "ESOCKETTIMEDOUT"]);
const UNSUPPORTED_MESSAGE_PATTERN =
  /unsupported|not supported|unknown cipher|no matching|key exchange failed/i;

function asRecord(error: unknown): Ssh2LikeError | null {
  if (typeof error !== "object" || error === null) return null;
  return error as Ssh2LikeError;
}

function messageOf(error: unknown): string {
  if (typeof error === "string") return error;
  const record = asRecord(error);
  if (record && typeof record.message === "string") return record.message;
  return String(error ?? "unknown error");
}

function describeContext(context: SshErrorContext): string {
  const where =
    context.host !== undefined
      ? ` (${context.host}${context.port !== undefined ? `:${context.port}` : ""})`
      : "";
  const op = context.operation ? ` ${context.operation}` : "";
  return `${op}${where}`.trim();
}

/**
 * Classify an error thrown by ssh2, the SOCKS layer, Node networking or our own
 * code into a {@link MeridianError} with a stable code and an actionable
 * message. Secret values are never included in messages or details.
 */
export function normalizeSshError(
  error: unknown,
  context: SshErrorContext = {},
): MeridianError {
  if (error instanceof MeridianError) return error;

  const message = messageOf(error).trim() || "unknown error";
  const record = asRecord(error);
  const level = typeof record?.level === "string" ? record.level : "";
  const rawCode = typeof record?.code === "string" ? record.code : "";
  const name = typeof record?.name === "string" ? record.name : "";
  const causeMessage = record?.cause !== undefined ? messageOf(record.cause) : "";

  // Host-key verdicts are our own and always win.
  if (HOST_KEY_MESSAGE_PATTERN.test(message)) {
    return new MeridianError(
      "HOST_KEY_MISMATCH",
      sshErrorMessage("HOST_KEY_MISMATCH", context),
    );
  }

  // Timeout detection: ssh2 'client-timeout', Node ETIMEDOUT, message text.
  if (
    level === "client-timeout" ||
    TIMEOUT_CODES.has(rawCode) ||
    TIMEOUT_MESSAGE_PATTERN.test(message) ||
    TIMEOUT_MESSAGE_PATTERN.test(causeMessage)
  ) {
    return new MeridianError("TIMEOUT", sshErrorMessage("TIMEOUT", context));
  }

  // Authentication failures: ssh2 'client-authentication' level or message.
  if (
    level === "client-authentication" ||
    AUTH_MESSAGE_PATTERN.test(message) ||
    AUTH_MESSAGE_PATTERN.test(causeMessage)
  ) {
    return new MeridianError("AUTH_FAILED", sshErrorMessage("AUTH_FAILED", context));
  }

  // Unsupported algorithms / features.
  if (
    level === "protocol" ||
    UNSUPPORTED_MESSAGE_PATTERN.test(message) ||
    name === "Unsupported" ||
    rawCode === "ERR_UNSUPPORTED"
  ) {
    return new MeridianError("UNSUPPORTED", sshErrorMessage("UNSUPPORTED", context));
  }

  // Network-level failures: ssh2 'client-socket' level, Node syscall codes,
  // SOCKS negotiation failures, connection closed/reset.
  if (
    level === "client-socket" ||
    NETWORK_CODES.has(rawCode) ||
    /socket|network|ECONN|ENET|EHOST|ENOTFOUND|EAI_|getaddrinfo|closed|reset/i.test(
      message,
    )
  ) {
    return new MeridianError("NETWORK", sshErrorMessage("NETWORK", context));
  }

  return new MeridianError("INTERNAL", sshErrorMessage("INTERNAL", context));
}

/**
 * True when an error is an SSH channel-open failure (e.g. the server
 * rejected a new session channel because `MaxSessions` is exhausted:
 * ssh2 reports "Channel open failure: open failed"). The raw ssh2 error
 * carries that message; normalized errors carry it in
 * `details.causeMessage` (see SshConnection tagging).
 */
export function isChannelOpenFailure(error: unknown): boolean {
  if (typeof error === "string") return /channel open failure|open failed/i.test(error);
  const record = asRecord(error);
  if (!record) return false;
  const details = asRecord(record.details);
  if (details && details.channelOpenFailure === true) return true;
  return (
    /channel open failure|open failed/i.test(messageOf(error)) ||
    /channel open failure|open failed/i.test(
      typeof details?.causeMessage === "string" ? details.causeMessage : "",
    )
  );
}

export function sshErrorMessage(code: ErrorCode, context: SshErrorContext): string {
  const where = describeContext(context);
  const suffix = where.length > 0 ? ` [${where}]` : "";
  switch (code) {
    case "AUTH_FAILED":
      return `Authentication failed${suffix} — check the username, key and passphrase.`;
    case "TIMEOUT":
      return `Connection timed out${suffix} — check the host, port and network reachability.`;
    case "NETWORK":
      return `Network error${suffix} — check the host, port and network reachability.`;
    case "HOST_KEY_UNKNOWN":
      return `Unknown host key${suffix} — verify the fingerprint and accept it explicitly.`;
    case "HOST_KEY_MISMATCH":
      return `Host key mismatch${suffix} — the server's key changed; verify before reconnecting.`;
    case "UNSUPPORTED":
      return `Unsupported operation or algorithm${suffix}.`;
    default:
      return `Unexpected SSH error${suffix}.`;
  }
}
