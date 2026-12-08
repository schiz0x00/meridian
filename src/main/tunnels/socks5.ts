import { MeridianError } from "../../shared/ipc";

/* -------------------------------------------------------------------------- */
/* SOCKS5 (T7b) — pure greeting/request parsing + reply builders               */
/*                                                                             */
/* Minimal server subset: no-auth method, CONNECT only. Address types        */
/* IPv4 (0x01), domain (0x03) and IPv6 (0x04). Parsers return null while the  */
/* buffer is incomplete and throw VALIDATION on malformed input, so callers   */
/* can accumulate socket chunks incrementally.                                */
/* -------------------------------------------------------------------------- */

export const SOCKS_VERSION = 0x05;
export const SOCKS_CMD_CONNECT = 0x01;
export const SOCKS_METHOD_NO_AUTH = 0x00;
export const SOCKS_METHOD_NONE_ACCEPTABLE = 0xff;

export const SOCKS_REP_SUCCESS = 0x00;
export const SOCKS_REP_GENERAL_FAILURE = 0x01;
export const SOCKS_REP_NOT_ALLOWED = 0x02;
export const SOCKS_REP_HOST_UNREACHABLE = 0x04;
export const SOCKS_REP_CONNECTION_REFUSED = 0x05;
export const SOCKS_REP_COMMAND_NOT_SUPPORTED = 0x07;
export const SOCKS_REP_ADDRESS_TYPE_NOT_SUPPORTED = 0x08;

export interface SocksGreeting {
  methods: number[];
  consumed: number;
}

export interface SocksRequest {
  command: number;
  host: string;
  port: number;
  addressType: number;
  consumed: number;
}

function validation(message: string): MeridianError {
  return new MeridianError("VALIDATION", message);
}

/** Parse `VER NMETHODS METHODS…`. Null while incomplete. */
export function parseSocksGreeting(buf: Buffer): SocksGreeting | null {
  if (buf.length === 0) return null;
  if (buf[0] !== SOCKS_VERSION) {
    throw validation(`Invalid SOCKS version: ${String(buf[0])}`);
  }
  if (buf.length < 2) return null;
  const nmethods = buf[1]!;
  const consumed = 2 + nmethods;
  if (buf.length < consumed) return null;
  return { methods: [...buf.subarray(2, consumed)], consumed };
}

/** Parse `VER CMD RSV ATYP … PORT`. Null while incomplete. */
export function parseSocksRequest(buf: Buffer): SocksRequest | null {
  if (buf.length === 0) return null;
  if (buf[0] !== SOCKS_VERSION) {
    throw validation(`Invalid SOCKS version: ${String(buf[0])}`);
  }
  if (buf.length < 4) return null;
  const command = buf[1]!;
  const addressType = buf[3]!;
  let offset = 4;
  let host: string;
  if (addressType === 0x01) {
    if (buf.length < offset + 4 + 2) return null;
    host = [...buf.subarray(offset, offset + 4)].join(".");
    offset += 4;
  } else if (addressType === 0x03) {
    if (buf.length < offset + 1) return null;
    const len = buf[offset]!;
    if (buf.length < offset + 1 + len + 2) return null;
    host = buf.toString("utf8", offset + 1, offset + 1 + len);
    if (host.length === 0) throw validation("SOCKS domain address must not be empty");
    offset += 1 + len;
  } else if (addressType === 0x04) {
    if (buf.length < offset + 16 + 2) return null;
    host = formatIPv6(buf.subarray(offset, offset + 16));
    offset += 16;
  } else {
    throw validation(`Unsupported SOCKS address type: ${String(addressType)}`);
  }
  const port = buf.readUInt16BE(offset);
  return { command, host, port, addressType, consumed: offset + 2 };
}

/** Format 16 raw bytes as a canonical-ish IPv6 string (no `::` compression). */
export function formatIPv6(bytes: Buffer): string {
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) {
    groups.push((((bytes[i] ?? 0) << 8) | (bytes[i + 1] ?? 0)).toString(16));
  }
  return groups.join(":");
}

/** `[VER, METHOD]` greeting reply. */
export function buildSocksGreetingReply(method: number): Buffer {
  return Buffer.from([SOCKS_VERSION, method]);
}

/** `[VER, REP, RSV, ATYP=IPv4, 127.0.0.1, boundPort]` reply. */
export function buildSocksReply(rep: number, boundPort = 0): Buffer {
  const buf = Buffer.alloc(10);
  buf[0] = SOCKS_VERSION;
  buf[1] = rep;
  buf[2] = 0x00;
  buf[3] = 0x01;
  buf.set([127, 0, 0, 1], 4);
  buf.writeUInt16BE(boundPort, 8);
  return buf;
}
