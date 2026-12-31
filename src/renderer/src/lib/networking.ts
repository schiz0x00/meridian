import type { ServerInput, TunnelInput } from "@shared/schemas";
import type { Tunnel, TunnelType } from "@shared/types";

/**
 * Pure helpers for tunnels, discovery and Wake-on-LAN. No React, no IPC —
 * mirrors backend validation (src/main/tunnels, discovery, wol) so the UI
 * can show inline errors before any IPC call. Safe to unit test.
 */

/* -------------------------------------------------------------------------- */
/* Tunnels                                                                     */
/* -------------------------------------------------------------------------- */

export const TUNNEL_BIND_HOSTS = ["127.0.0.1", "::1", "localhost", "0.0.0.0"] as const;
export type TunnelBindHost = (typeof TUNNEL_BIND_HOSTS)[number];

export const TUNNEL_TYPES: readonly TunnelType[] = ["local", "remote", "dynamic"];

export interface TunnelTypeInfo {
  label: string;
  explanation: string;
  example: string;
}

export const TUNNEL_TYPE_INFO: Record<TunnelType, TunnelTypeInfo> = {
  local: {
    label: "Local",
    explanation:
      "Listen on this computer and forward through the server to a destination the server can reach (e.g. a database on the server's network).",
    example: "localhost:5433 on this computer → db.internal:5432 via the server",
  },
  remote: {
    label: "Remote",
    explanation:
      "Listen on the server and forward connections back to an address reachable from this computer (e.g. expose a local dev server to the server's network).",
    example: "server:8080 → localhost:3000 on this computer",
  },
  dynamic: {
    label: "Dynamic (SOCKS5)",
    explanation:
      "Run a SOCKS5 proxy on this computer; anything that can reach the proxy is routed through the server to its destination.",
    example: "Apps use socks5://127.0.0.1:1080 and pick their own destinations",
  },
};

/** Ports that usually serve a web UI — offered as "Open in browser". */
export const HTTP_PORTS: readonly number[] = [
  80, 443, 3000, 5000, 8000, 8080, 8443, 8888, 9000, 9090,
];

export interface TunnelFormState {
  name: string;
  serverId: string;
  type: TunnelType;
  bindHost: string;
  /** Text so an empty/invalid field can surface a field error. */
  localPort: string;
  remoteHost: string;
  /** Text; for `dynamic` the stored value is always a valid port (22). */
  remotePort: string;
  autoStart: boolean;
}

export type TunnelFormErrors = Partial<Record<string, string>>;

export function createDefaultTunnelForm(
  overrides: Partial<TunnelFormState> = {},
): TunnelFormState {
  return {
    name: "",
    serverId: "",
    type: "local",
    bindHost: "127.0.0.1",
    localPort: "8080",
    remoteHost: "",
    remotePort: "",
    autoStart: false,
    ...overrides,
  };
}

export function tunnelFormFromSnapshot(t: Tunnel): TunnelFormState {
  return {
    name: t.name,
    serverId: t.serverId,
    type: t.type,
    bindHost: t.bindHost,
    localPort: String(t.localPort),
    remoteHost: t.remoteHost,
    remotePort: String(t.remotePort),
    autoStart: t.autoStart,
  };
}

function parsePortField(
  value: string,
  label: string,
  errors: TunnelFormErrors,
  key: string,
): void {
  const trimmed = value.trim();
  if (!trimmed) {
    errors[key] = `${label} is required`;
    return;
  }
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    errors[key] = `${label} must be a whole number between 1 and 65535`;
  }
}

/** Validate a tunnel form. Mirrors the backend's `validateTunnelInput`. */
export function validateTunnelForm(state: TunnelFormState): TunnelFormErrors {
  const errors: TunnelFormErrors = {};
  const name = state.name.trim();
  if (!name) errors.name = "Name is required";
  else if (name.length > 120) errors.name = "Name must be 120 characters or fewer";
  if (!state.serverId.trim()) errors.serverId = "Select a server";
  if (!(TUNNEL_TYPES as readonly string[]).includes(state.type)) {
    errors.type = "Select a tunnel type";
  }
  const bind = state.bindHost.trim();
  if (!(TUNNEL_BIND_HOSTS as readonly string[]).includes(bind)) {
    errors.bindHost = `Bind address must be one of ${TUNNEL_BIND_HOSTS.join(", ")}`;
  }
  parsePortField(state.localPort, "Local port", errors, "localPort");
  if (state.type === "dynamic") {
    // remotePort is ignored by the backend for SOCKS but must still be valid.
    if (state.remotePort.trim()) {
      parsePortField(state.remotePort, "Remote port", errors, "remotePort");
    }
  } else {
    parsePortField(state.remotePort, "Remote port", errors, "remotePort");
  }
  const remoteHost = state.remoteHost.trim();
  if (state.type !== "dynamic") {
    if (!remoteHost) {
      errors.remoteHost = "Destination host is required";
    } else if (remoteHost.length > 255 || /[\s\p{Cc}]/u.test(remoteHost)) {
      errors.remoteHost = "Destination host must not contain whitespace";
    }
  } else if (remoteHost.length > 255 || /[\s\p{Cc}]/u.test(remoteHost)) {
    errors.remoteHost = "Destination host must not contain whitespace";
  }
  return errors;
}

/** Map a validated form to `TunnelInput` (dynamic defaults: remotePort 22). */
export function tunnelFormToInput(state: TunnelFormState): TunnelInput {
  const remotePort =
    state.type === "dynamic" && !state.remotePort.trim()
      ? 22
      : Number(state.remotePort.trim() || "22");
  return {
    name: state.name.trim(),
    serverId: state.serverId.trim(),
    type: state.type,
    bindHost:
      state.bindHost.trim().toLowerCase() === "localhost"
        ? "localhost"
        : state.bindHost.trim(),
    localPort: Number(state.localPort),
    remoteHost: state.remoteHost.trim(),
    remotePort,
    autoStart: state.autoStart,
  };
}

export function buildTunnelInput(state: TunnelFormState): {
  input: TunnelInput | null;
  errors: TunnelFormErrors;
} {
  const errors = validateTunnelForm(state);
  if (Object.keys(errors).length > 0) return { input: null, errors };
  return { input: tunnelFormToInput(state), errors };
}

/** A tunnel definition is the part of a snapshot the describers need. */
export type TunnelLike = Pick<
  Tunnel,
  "name" | "type" | "bindHost" | "localPort" | "remoteHost" | "remotePort"
>;

/** One-line human description, e.g. "localhost:8080 → db.internal:5432 via web-1". */
export function describeTunnel(t: TunnelLike, serverName?: string): string {
  const via = serverName ? ` via ${serverName}` : "";
  switch (t.type) {
    case "dynamic":
      return `SOCKS5 ${t.bindHost}:${t.localPort}${via}`;
    case "remote":
      return serverName
        ? `${serverName}:${t.bindHost}:${t.localPort} → ${t.remoteHost}:${t.remotePort} (this computer)`
        : `${t.bindHost}:${t.localPort} on server → ${t.remoteHost}:${t.remotePort}`;
    case "local":
    default:
      return `${t.bindHost}:${t.localPort} → ${t.remoteHost}:${t.remotePort}${via}`;
  }
}

function formatBindForSsh(bindHost: string): string {
  return bindHost.includes(":") ? `[${bindHost}]` : bindHost;
}

export interface TunnelSshServer {
  host: string;
  username: string;
  port: number;
}

/** Equivalent `ssh -L/-R/-D` command line (with `-p` / `user@host` when known). */
export function sshCommandForTunnel(t: TunnelLike, server?: TunnelSshServer): string {
  const bind = formatBindForSsh(t.bindHost);
  let flag: string;
  switch (t.type) {
    case "dynamic":
      flag = `-D ${bind}:${t.localPort}`;
      break;
    case "remote":
      flag = `-R ${bind}:${t.localPort}:${t.remoteHost}:${t.remotePort}`;
      break;
    case "local":
    default:
      flag = `-L ${bind}:${t.localPort}:${t.remoteHost}:${t.remotePort}`;
      break;
  }
  const parts = ["ssh"];
  if (server && server.port && server.port !== 22)
    parts.push("-p", String(server.port));
  parts.push(flag);
  if (server) parts.push(`${server.username}@${server.host}`);
  return parts.join(" ");
}

/** Address to copy: `127.0.0.1:port`, `[::1]:port`, or a `socks5://` URL. */
export function tunnelCopyAddress(t: TunnelLike): string {
  const host = t.bindHost === "0.0.0.0" ? "127.0.0.1" : t.bindHost;
  const display = host.includes(":") ? `[${host}]` : host;
  if (t.type === "dynamic") return `socks5://${display}:${t.localPort}`;
  return `${display}:${t.localPort}`;
}

/**
 * URL to open in a browser for a `local` tunnel on an http-looking port,
 * or null when it should not be offered.
 */
export function tunnelBrowserUrl(t: TunnelLike): string | null {
  if (t.type !== "local") return null;
  if (!HTTP_PORTS.includes(t.remotePort)) return null;
  const scheme = t.remotePort === 443 || t.remotePort === 8443 ? "https" : "http";
  const host = t.bindHost === "0.0.0.0" ? "127.0.0.1" : t.bindHost;
  const display = host.includes(":") ? `[${host}]` : host;
  return `${scheme}://${display}:${t.localPort}/`;
}

export function isExposedBind(bindHost: string): boolean {
  return bindHost === "0.0.0.0";
}

/* -------------------------------------------------------------------------- */
/* Traffic rates                                                               */
/* -------------------------------------------------------------------------- */

export interface TrafficCounters {
  bytesIn: number;
  bytesOut: number;
}

export interface TrafficRates {
  /** bytes/s received from the target (bytesOut counter direction) */
  inPerSec: number;
  /** bytes/s sent to the target (bytesIn counter direction) */
  outPerSec: number;
}

export interface CounterSample extends TrafficCounters {
  atMs: number;
}

/**
 * Rate from successive counters. Counter resets (tunnel restart) and
 * non-advancing time yield 0 rather than negative/garbage rates.
 */
export function trafficRates(prev: CounterSample, next: CounterSample): TrafficRates {
  const elapsedSec = (next.atMs - prev.atMs) / 1000;
  if (!(elapsedSec > 0)) return { inPerSec: 0, outPerSec: 0 };
  const delta = (a: number, b: number): number => (b >= a ? b - a : 0);
  return {
    outPerSec: delta(prev.bytesIn, next.bytesIn) / elapsedSec,
    inPerSec: delta(prev.bytesOut, next.bytesOut) / elapsedSec,
  };
}

/* -------------------------------------------------------------------------- */
/* CIDR (mirrors src/main/discovery/service.ts limits)                         */
/* -------------------------------------------------------------------------- */

export const DISCOVERY_MIN_PREFIX = 22;
export const DISCOVERY_MAX_HOSTS = 1024;

export type CidrResult =
  | { ok: true; network: string; prefix: number; total: number; normalized: string }
  | { ok: false; error: string };

function parseIPv4(value: string): number | null {
  const parts = value.trim().split(".");
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number(part);
    if (n > 255) return null;
    result = result * 256 + n;
  }
  return result >>> 0;
}

function formatIPv4(value: number): string {
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ].join(".");
}

function isPrivateOrLoopback(value: number): boolean {
  const a = (value >>> 24) & 0xff;
  const b = (value >>> 16) & 0xff;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

/**
 * Parse + validate a scan CIDR: private/loopback only, /22 or smaller.
 * `total` is the address count (2^(32-prefix)), network+broadcast included.
 */
export function parseCidr(value: string): CidrResult {
  const trimmed = value.trim();
  if (!trimmed) return { ok: false, error: "CIDR must not be empty" };
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash !== trimmed.lastIndexOf("/")) {
    return { ok: false, error: `Invalid CIDR: ${value}` };
  }
  const ipPart = trimmed.slice(0, slash);
  const prefixPart = trimmed.slice(slash + 1);
  if (!/^\d{1,2}$/.test(prefixPart)) {
    return { ok: false, error: `Invalid CIDR prefix in: ${value}` };
  }
  const prefix = Number(prefixPart);
  if (prefix > 32) return { ok: false, error: `Invalid CIDR prefix in: ${value}` };
  if (prefix < DISCOVERY_MIN_PREFIX) {
    return {
      ok: false,
      error: `CIDR must be /${DISCOVERY_MIN_PREFIX} or smaller (at most ${DISCOVERY_MAX_HOSTS} hosts)`,
    };
  }
  const ip = parseIPv4(ipPart);
  if (ip === null) {
    return { ok: false, error: `Invalid IPv4 address in CIDR: ${value}` };
  }
  const hostBits = 32 - prefix;
  const total = 2 ** hostBits;
  const mask = prefix === 0 ? 0 : (0xffffffff << hostBits) >>> 0;
  const networkAddr = (ip & mask) >>> 0;
  const lastAddr = (networkAddr + total - 1) >>> 0;
  if (!isPrivateOrLoopback(networkAddr) || !isPrivateOrLoopback(lastAddr)) {
    return { ok: false, error: `CIDR must be a private or loopback range: ${value}` };
  }
  const network = formatIPv4(networkAddr);
  return { ok: true, network, prefix, total, normalized: `${network}/${prefix}` };
}

/** Host count for a CIDR string, or null when invalid. */
export function cidrHostCount(value: string): number | null {
  const r = parseCidr(value);
  return r.ok ? r.total : null;
}

/** Dotted-quad IPv4 validation (octets 0-255), as used for WoL broadcast. */
export function isValidIPv4(value: string): boolean {
  const parts = value.trim().split(".");
  if (parts.length !== 4) return false;
  return parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

/* -------------------------------------------------------------------------- */
/* MAC addresses (mirrors src/main/wol/wol.ts parseMac)                        */
/* -------------------------------------------------------------------------- */

/**
 * Normalise a MAC in any common notation (`aa:bb:…`, `AA-BB-…`,
 * `aabb.ccdd.eeff`, bare hex) to the stored upper-case colon format.
 * Returns null when invalid.
 */
export function normalizeMac(value: string): string | null {
  const v = value.trim();
  let hex: string | null = null;
  if (/^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/.test(v)) hex = v.replace(/:/g, "");
  else if (/^([0-9a-fA-F]{2}-){5}[0-9a-fA-F]{2}$/.test(v)) hex = v.replace(/-/g, "");
  else if (/^[0-9a-fA-F]{4}(\.[0-9a-fA-F]{4}){2}$/.test(v)) hex = v.replace(/\./g, "");
  else if (/^[0-9a-fA-F]{12}$/.test(v)) hex = v;
  if (hex === null || hex.length !== 12) return null;
  return hex.toUpperCase().replace(/(..)/g, "$1:").replace(/:$/, "");
}

/** Error message for a MAC field (empty allowed), or null when valid. */
export function macFieldError(value: string): string | null {
  if (!value.trim()) return null;
  if (normalizeMac(value) === null) {
    return "Expected a MAC address (AA:BB:CC:DD:EE:FF)";
  }
  return null;
}

/** Error message for a WoL broadcast field (empty allowed), or null. */
export function broadcastFieldError(value: string): string | null {
  if (!value.trim()) return null;
  if (!isValidIPv4(value)) return "Expected an IPv4 broadcast address";
  return null;
}

/* -------------------------------------------------------------------------- */
/* Batch add lines                                                             */
/* -------------------------------------------------------------------------- */

export interface BatchLine {
  /** 1-based line number in the source text. */
  lineNumber: number;
  raw: string;
  name: string;
  username: string;
  host: string;
  port: number;
  errors: string[];
  ok: boolean;
}

function hasBadChars(v: string): boolean {
  return /[\s\p{Cc}]/u.test(v);
}

export function batchNameError(name: string): string | null {
  if (!name) return "Name is required";
  if (name.length > 120) return "Name must be 120 characters or fewer";
  return null;
}

export function batchUserError(username: string): string | null {
  if (!username) return "User is required";
  if (hasBadChars(username)) return "User must not contain whitespace";
  if (username.length > 128) return "User must be 128 characters or fewer";
  return null;
}

export function batchHostError(host: string): string | null {
  if (!host) return "Host is required";
  if (hasBadChars(host)) return "Host must not contain whitespace";
  if (host.length > 255) return "Host must be 255 characters or fewer";
  return null;
}

export const BATCH_PORT_ERROR = "Port must be a whole number between 1 and 65535";

/** The port written as `text`, or null when it is not a valid port. */
export function parseBatchPort(text: string): number | null {
  const n = Number(text);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

/**
 * Parse `name,user,host,port` lines. Spaces around fields are tolerated,
 * a missing port defaults to 22, blank/comment lines are skipped, and
 * every other line reports its own errors.
 */
export function parseBatchAddLines(text: string): BatchLine[] {
  const lines: BatchLine[] = [];
  const rawLines = text.split(/\r?\n/);
  rawLines.forEach((raw, idx) => {
    const lineNumber = idx + 1;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const fields = raw.split(",").map((f) => f.trim());
    const errors: string[] = [];
    let name = "";
    let username = "";
    let host = "";
    let port = 22;
    if (fields.length < 3) {
      errors.push("Expected name,user,host[,port]");
    } else if (fields.length > 4) {
      errors.push("Too many fields (expected name,user,host[,port])");
    }
    name = fields[0] ?? "";
    username = fields[1] ?? "";
    host = fields[2] ?? "";
    const portText = fields[3] ?? "";
    for (const error of [
      batchNameError(name),
      batchUserError(username),
      batchHostError(host),
    ]) {
      if (error) errors.push(error);
    }
    if (portText) {
      const n = parseBatchPort(portText);
      if (n === null) errors.push(BATCH_PORT_ERROR);
      else port = n;
    }
    lines.push({
      lineNumber,
      raw,
      name,
      username,
      host,
      port,
      errors,
      ok: errors.length === 0,
    });
  });
  return lines;
}

export const BATCH_ADD_MAX_LINES = 200;

/** `user@host:port` identity (host case-insensitive) for duplicate checks. */
export function batchIdentityKey(username: string, host: string, port: number): string {
  return `${username}@${host.trim().toLowerCase()}:${port}`;
}

/**
 * Flag lines duplicating an existing server or an earlier valid line in the
 * same batch. Returns a map lineNumber -> "already exists" reason.
 */
export function batchDuplicateLines(
  lines: BatchLine[],
  existing: { username: string; host: string; port: number }[],
): Map<number, string> {
  const seen = new Set(
    existing.map((s) => batchIdentityKey(s.username, s.host, s.port)),
  );
  const dupes = new Map<number, string>();
  for (const line of lines) {
    if (!line.ok) continue;
    const key = batchIdentityKey(line.username, line.host, line.port);
    if (seen.has(key)) {
      dupes.set(line.lineNumber, "already exists");
    } else {
      seen.add(key);
    }
  }
  return dupes;
}

export interface BatchAuthSettings {
  authType: "password" | "key";
  keyId?: string;
  password?: string;
  groupIds?: string[];
  tags?: string[];
}

/** Build a `ServerInput` for a valid batch line with shared auth settings. */
export function batchLineToServerInput(
  line: BatchLine,
  auth: BatchAuthSettings,
): ServerInput {
  const input: ServerInput = {
    name: line.name,
    host: line.host,
    port: line.port,
    username: line.username,
    authType: auth.authType,
    groupIds: [...(auth.groupIds ?? [])],
    tags: [...(auth.tags ?? [])],
    notes: "",
    terminalType: "ssh",
    sftpDefaultDir: "/",
    metricsEnabled: true,
    containersEnabled: false,
    containerRuntime: "docker",
    agentForwarding: false,
    keepaliveSeconds: 30,
    hiddenDisks: [],
  };
  if (auth.authType === "key" && auth.keyId) input.keyId = auth.keyId;
  if (auth.authType === "password" && auth.password) input.password = auth.password;
  return input;
}
