import { createSocket } from "node:dgram";
import { isIPv4 } from "node:net";
import { MeridianError } from "../../shared/ipc";
import type { WolWakeInput, WolWakeResult } from "../../shared/types";
import type { PersistedState } from "../../shared/types";
import type { JsonStore } from "../store/store";
import type { SshLogger } from "../ssh/connection";

/* -------------------------------------------------------------------------- */
/* Wake-on-LAN (T7b) — pure packet builder + injectable sender                 */
/* -------------------------------------------------------------------------- */

export const WOL_DEFAULT_BROADCAST = "255.255.255.255";
export const WOL_DEFAULT_PORT = 9;
export const WOL_SEND_COUNT = 3;

/** Sends one magic packet copy. Injected in tests so no real packet leaves. */
export type WolSendFn = (
  packet: Buffer,
  broadcast: string,
  port: number,
) => Promise<void>;

/**
 * Parse a MAC address in any common notation to 6 bytes:
 * `aa:bb:cc:dd:ee:ff`, `AA-BB-CC-DD-EE-FF`, `aabb.ccdd.eeff`, bare hex.
 * Anything else throws VALIDATION.
 */
export function parseMac(mac: string): Buffer {
  if (typeof mac !== "string") {
    throw new MeridianError("VALIDATION", "MAC address must be a string");
  }
  const value = mac.trim();
  let hex: string | null = null;
  if (/^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/.test(value)) {
    hex = value.replace(/:/g, "");
  } else if (/^([0-9a-fA-F]{2}-){5}[0-9a-fA-F]{2}$/.test(value)) {
    hex = value.replace(/-/g, "");
  } else if (/^[0-9a-fA-F]{4}(\.[0-9a-fA-F]{4}){2}$/.test(value)) {
    hex = value.replace(/\./g, "");
  } else if (/^[0-9a-fA-F]{12}$/.test(value)) {
    hex = value;
  }
  if (hex === null || hex.length !== 12) {
    throw new MeridianError("VALIDATION", `Invalid MAC address: ${mac}`);
  }
  const bytes = Buffer.from(hex, "hex");
  if (bytes.length !== 6) {
    throw new MeridianError("VALIDATION", `Invalid MAC address: ${mac}`);
  }
  return bytes;
}

/** 6×0xFF followed by the MAC repeated 16 times (102 bytes). */
export function buildMagicPacket(mac: string): Buffer {
  const macBytes = parseMac(mac);
  const packet = Buffer.alloc(102);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i += 1) {
    macBytes.copy(packet, 6 + i * 6);
  }
  return packet;
}

export function validateWolBroadcast(broadcast: string): string {
  if (typeof broadcast !== "string" || !isIPv4(broadcast)) {
    throw new MeridianError(
      "VALIDATION",
      `Broadcast address must be an IPv4 address: ${String(broadcast)}`,
    );
  }
  return broadcast;
}

/** Ports 1–65535 (the conventional WoL ports 7 and 9 are inside this range). */
export function validateWolPort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new MeridianError(
      "VALIDATION",
      `Wake-on-LAN port must be an integer between 1 and 65535: ${String(port)}`,
    );
  }
  return port;
}

/** Default sender: one UDP copy, socket always closed in `finally`. */
export function sendMagicPacketUdp(
  packet: Buffer,
  broadcast: string,
  port: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const socket = createSocket("udp4");
    const finish = (error?: Error): void => {
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      if (error) reject(error);
      else resolve();
    };
    socket.once("error", finish);
    try {
      socket.setBroadcast(true);
    } catch (error) {
      finish(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    socket.send(packet, 0, packet.length, port, broadcast, (error) => {
      finish(error ?? undefined);
    });
  });
}

export interface WolServiceDeps {
  store?: JsonStore<PersistedState>;
  send?: WolSendFn;
  logger?: Pick<SshLogger, "debug" | "info" | "warn" | "error">;
}

export class WolService {
  private readonly store?: JsonStore<PersistedState>;
  private readonly send: WolSendFn;
  private readonly logger?: WolServiceDeps["logger"];

  constructor(deps: WolServiceDeps = {}) {
    this.store = deps.store;
    this.send = deps.send ?? sendMagicPacketUdp;
    this.logger = deps.logger;
  }

  async wake(input: WolWakeInput): Promise<WolWakeResult> {
    const packet = buildMagicPacket(input.mac);
    const broadcast =
      input.broadcast !== undefined
        ? validateWolBroadcast(input.broadcast)
        : WOL_DEFAULT_BROADCAST;
    const port =
      input.port !== undefined ? validateWolPort(input.port) : WOL_DEFAULT_PORT;
    let sent = 0;
    for (let i = 0; i < WOL_SEND_COUNT; i += 1) {
      await this.send(packet, broadcast, port);
      sent += 1;
    }
    this.logger?.debug("Wake-on-LAN packet sent", { broadcast, port, sent });
    return { sent };
  }

  async wakeServer(serverId: string): Promise<WolWakeResult> {
    if (!this.store) {
      throw new MeridianError("INTERNAL", "Wake-on-LAN service has no store");
    }
    const server = this.store.data.servers.find((s) => s.id === serverId);
    if (!server) {
      throw new MeridianError("NOT_FOUND", `Server '${serverId}' was not found`);
    }
    if (!server.wolMac) {
      throw new MeridianError(
        "VALIDATION",
        `Server '${server.name}' has no Wake-on-LAN MAC address configured`,
      );
    }
    return this.wake({
      mac: server.wolMac,
      ...(server.wolBroadcast !== undefined ? { broadcast: server.wolBroadcast } : {}),
    });
  }
}
