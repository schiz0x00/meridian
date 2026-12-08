import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import { networkInterfaces } from "node:os";
import type { NetworkInterfaceInfo } from "node:os";
import { MeridianError } from "../../shared/ipc";
import type { MeridianEvent } from "../../shared/ipc";
import type {
  DiscoveredHost,
  DiscoveryInterface,
  PersistedState,
} from "../../shared/types";
import type { JsonStore } from "../store/store";
import type { SshLogger } from "../ssh/connection";

/* -------------------------------------------------------------------------- */
/* Discovery (T7b) — pure CIDR helpers + injectable connector                    */
/* -------------------------------------------------------------------------- */

export const DISCOVERY_DEFAULT_PORT = 22;
export const DISCOVERY_CONCURRENCY = 64;
export const DISCOVERY_CONNECT_TIMEOUT_MS = 800;
export const DISCOVERY_BANNER_TIMEOUT_MS = 500;
export const DISCOVERY_BANNER_MAX_BYTES = 255;
export const DISCOVERY_PROGRESS_INTERVAL_MS = 250;
/** At most /22 (1024 addresses). */
export const DISCOVERY_MAX_PREFIX_HOSTS = 1024;
export const DISCOVERY_MIN_PREFIX = 22;

/** Result of one probe: a reachable host, or null when unreachable. */
export interface ProbeResult {
  banner?: string;
  latencyMs: number;
}

/**
 * Connect probe. The real implementation opens a TCP socket; tests inject a
 * fake. `signal` aborts the probe (real sockets are destroyed on abort).
 */
export type DiscoveryConnector = (
  host: string,
  port: number,
  signal: AbortSignal,
) => Promise<ProbeResult | null>;

export type NetworkInterfacesFn = () => Record<
  string,
  NetworkInterfaceInfo[] | undefined
>;

/** Parse a dotted IPv4 string to an unsigned 32-bit number, or null. */
export function parseIPv4(value: string): number | null {
  if (typeof value !== "string") return null;
  const parts = value.trim().split(".");
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    // Reject leading zeros ("010") — octal ambiguity, never produced by us.
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number(part);
    if (n > 255) return null;
    result = result * 256 + n;
  }
  return result >>> 0;
}

export function formatIPv4(value: number): string {
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ].join(".");
}

/** 10/8, 172.16/12, 192.168/16, 169.254/16, 127/8. */
export function isPrivateOrLoopbackIPv4(value: number): boolean {
  const a = (value >>> 24) & 0xff;
  const b = (value >>> 16) & 0xff;
  if (a === 10) return true;
  if (a === 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

export interface ParsedCidr {
  /** Normalised network address (host bits masked off). */
  network: string;
  prefix: number;
  /** Total addresses in the range (2^(32-prefix)), network+broadcast included. */
  total: number;
  hosts: string[];
}

/**
 * Parse + validate a scan CIDR. Limits: private/loopback ranges only and at
 * most /22 (1024 hosts). Throws VALIDATION otherwise.
 */
export function parseCidr(cidr: string): ParsedCidr {
  if (typeof cidr !== "string" || cidr.trim().length === 0) {
    throw new MeridianError("VALIDATION", "CIDR must not be empty");
  }
  const trimmed = cidr.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash !== trimmed.lastIndexOf("/")) {
    throw new MeridianError("VALIDATION", `Invalid CIDR: ${cidr}`);
  }
  const ipPart = trimmed.slice(0, slash);
  const prefixPart = trimmed.slice(slash + 1);
  if (!/^\d{1,2}$/.test(prefixPart)) {
    throw new MeridianError("VALIDATION", `Invalid CIDR prefix in: ${cidr}`);
  }
  const prefix = Number(prefixPart);
  if (prefix > 32) {
    throw new MeridianError("VALIDATION", `Invalid CIDR prefix in: ${cidr}`);
  }
  if (prefix < DISCOVERY_MIN_PREFIX) {
    throw new MeridianError(
      "VALIDATION",
      `CIDR must be /${DISCOVERY_MIN_PREFIX} or smaller (at most ${DISCOVERY_MAX_PREFIX_HOSTS} hosts): ${cidr}`,
    );
  }
  const ip = parseIPv4(ipPart);
  if (ip === null) {
    throw new MeridianError("VALIDATION", `Invalid IPv4 address in CIDR: ${cidr}`);
  }
  const hostBits = 32 - prefix;
  const total = 2 ** hostBits;
  const mask = prefix === 0 ? 0 : (0xffffffff << hostBits) >>> 0;
  const networkAddr = (ip & mask) >>> 0;
  const lastAddr = (networkAddr + total - 1) >>> 0;
  if (!isPrivateOrLoopbackIPv4(networkAddr) || !isPrivateOrLoopbackIPv4(lastAddr)) {
    throw new MeridianError(
      "VALIDATION",
      `CIDR must be a private or loopback range: ${cidr}`,
    );
  }
  const hosts: string[] = [];
  for (let i = 0; i < total; i += 1) {
    hosts.push(formatIPv4((networkAddr + i) >>> 0));
  }
  return { network: formatIPv4(networkAddr), prefix, total, hosts };
}

/**
 * Real connector: TCP connect (800 ms), then read up to 255 bytes of banner
 * for up to 500 ms. Resolves null when the connect fails/times out. The
 * socket is destroyed on abort.
 */
export function tcpProbe(
  host: string,
  port: number,
  signal: AbortSignal,
): Promise<ProbeResult | null> {
  return new Promise<ProbeResult | null>((resolve) => {
    const started = Date.now();
    const socket = connect({ host, port });
    let settled = false;
    let connected = false;
    let latency = 0;
    const chunks: Buffer[] = [];
    let received = 0;
    let connectTimer: NodeJS.Timeout | null = null;
    let bannerTimer: NodeJS.Timeout | null = null;

    const banner = (): string | undefined => {
      if (received === 0) return undefined;
      return Buffer.concat(chunks).toString(
        "utf8",
        0,
        Math.min(received, DISCOVERY_BANNER_MAX_BYTES),
      );
    };

    const finish = (result: ProbeResult | null): void => {
      if (settled) return;
      settled = true;
      if (connectTimer) clearTimeout(connectTimer);
      if (bannerTimer) clearTimeout(bannerTimer);
      signal.removeEventListener("abort", onAbort);
      try {
        socket.destroy();
      } catch {
        // best effort
      }
      resolve(result);
    };
    const onAbort = (): void => finish(null);
    const found = (): ProbeResult => ({ latencyMs: latency, banner: banner() });

    if (signal.aborted) {
      finish(null);
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    connectTimer = setTimeout(() => {
      if (!connected) finish(null);
    }, DISCOVERY_CONNECT_TIMEOUT_MS);
    connectTimer.unref?.();

    socket.once("connect", () => {
      connected = true;
      latency = Date.now() - started;
      if (connectTimer) clearTimeout(connectTimer);
      bannerTimer = setTimeout(() => finish(found()), DISCOVERY_BANNER_TIMEOUT_MS);
      bannerTimer.unref?.();
    });
    socket.on("data", (chunk: Buffer) => {
      if (!connected || settled) return;
      const take = chunk.subarray(0, DISCOVERY_BANNER_MAX_BYTES - received);
      if (take.length > 0) {
        chunks.push(Buffer.from(take));
        received += take.length;
      }
      if (received >= DISCOVERY_BANNER_MAX_BYTES) {
        finish(found());
      }
    });
    socket.once("error", () => {
      finish(connected ? found() : null);
    });
    socket.once("close", () => {
      finish(connected ? found() : null);
    });
  });
}

/* -------------------------------------------------------------------------- */
/* Discovery service                                                           */
/* -------------------------------------------------------------------------- */

export type DiscoveryEventEmitter = (event: MeridianEvent) => void;

export interface DiscoveryServiceDeps {
  store?: JsonStore<PersistedState>;
  logger?: Pick<SshLogger, "debug" | "info" | "warn" | "error">;
  emit: DiscoveryEventEmitter;
  connector?: DiscoveryConnector;
  networkInterfacesFn?: NetworkInterfacesFn;
}

interface ActiveScan {
  scanId: string;
  controller: AbortController;
  promise: Promise<DiscoveredHost[]>;
  cancelled: boolean;
}

export class DiscoveryService {
  private readonly store?: JsonStore<PersistedState>;
  private readonly logger?: DiscoveryServiceDeps["logger"];
  private readonly emit: DiscoveryEventEmitter;
  private readonly connector: DiscoveryConnector;
  private readonly interfacesFn: NetworkInterfacesFn;
  private active: ActiveScan | null = null;
  private closed = false;

  constructor(deps: DiscoveryServiceDeps) {
    this.store = deps.store;
    this.logger = deps.logger;
    this.emit = deps.emit;
    this.connector = deps.connector ?? tcpProbe;
    this.interfacesFn = deps.networkInterfacesFn ?? networkInterfaces;
  }

  /** Local non-internal IPv4 interfaces. */
  interfaces(): DiscoveryInterface[] {
    const all = this.interfacesFn();
    const result: DiscoveryInterface[] = [];
    for (const [name, infos] of Object.entries(all)) {
      for (const info of infos ?? []) {
        if (info.family !== "IPv4" || info.internal) continue;
        result.push({
          name,
          address: info.address,
          ...(info.netmask ? { netmask: info.netmask } : {}),
          ...(info.cidr ? { cidr: info.cidr } : {}),
        });
      }
    }
    return result;
  }

  /**
   * Start a scan and return its id immediately. Progress/done arrive as
   * `discovery:progress` / `discovery:done` events. At most one scan runs.
   */
  async scan(input: { cidr: string; port?: number }): Promise<{ scanId: string }> {
    if (this.closed) {
      throw new MeridianError("CANCELLED", "Discovery service is closed");
    }
    const parsed = parseCidr(input.cidr);
    const port = input.port ?? DISCOVERY_DEFAULT_PORT;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new MeridianError(
        "VALIDATION",
        `Scan port must be an integer between 1 and 65535: ${String(input.port)}`,
      );
    }
    if (this.active) {
      throw new MeridianError("CONFLICT", "A discovery scan is already running");
    }
    const scanId = randomUUID();
    const controller = new AbortController();
    const record: ActiveScan = {
      scanId,
      controller,
      cancelled: false,
      // Placeholder replaced below; runScan never throws (errors become done).
      promise: Promise.resolve([]),
    };
    this.active = record;
    record.promise = this.runScan(record, parsed.hosts, port);
    return { scanId };
  }

  /** Await a scan's final sorted host list (tests / UI convenience). */
  async whenDone(scanId: string): Promise<DiscoveredHost[]> {
    if (this.active?.scanId === scanId) return this.active.promise;
    throw new MeridianError("NOT_FOUND", `Scan '${scanId}' was not found`);
  }

  async cancel(scanId: string): Promise<void> {
    if (!this.active || this.active.scanId !== scanId) {
      throw new MeridianError("NOT_FOUND", `Scan '${scanId}' was not found`);
    }
    this.active.cancelled = true;
    this.active.controller.abort();
    // The scan settles promptly: workers race the abort signal even when a
    // connector ignores it, and the real connector destroys its sockets.
    await this.active.promise.catch(() => undefined);
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.active) {
      this.active.cancelled = true;
      this.active.controller.abort();
      await this.active.promise.catch(() => undefined);
      this.active = null;
    }
  }

  private knownServerId(host: string, port: number): string | undefined {
    const server = this.store?.data.servers.find(
      (s) => s.host === host && s.port === port,
    );
    return server?.id;
  }

  private async runScan(
    record: ActiveScan,
    hosts: string[],
    port: number,
  ): Promise<DiscoveredHost[]> {
    const { scanId, controller } = record;
    const signal = controller.signal;
    const found: DiscoveredHost[] = [];
    let scanned = 0;
    let nextIndex = 0;
    let lastProgressAt = 0;

    const emitProgress = (force = false): void => {
      const now = Date.now();
      if (!force && now - lastProgressAt < DISCOVERY_PROGRESS_INTERVAL_MS) return;
      lastProgressAt = now;
      try {
        this.emit({
          type: "discovery:progress",
          scanId,
          scanned,
          total: hosts.length,
          found: found.map((h) => ({ ...h })),
        });
      } catch {
        // A broken listener must not abort the scan.
      }
    };

    const probe = async (host: string): Promise<void> => {
      let result: ProbeResult | null = null;
      try {
        const connectorPromise = this.connector(host, port, signal);
        // Guard the losing side of the race against unhandled rejections.
        connectorPromise.catch(() => undefined);
        result = await Promise.race([
          connectorPromise,
          new Promise<null>((resolve) => {
            if (signal.aborted) resolve(null);
            else signal.addEventListener("abort", () => resolve(null), { once: true });
          }),
        ]);
      } catch {
        result = null;
      }
      scanned += 1;
      if (result && !signal.aborted) {
        const banner =
          result.banner && result.banner.startsWith("SSH-")
            ? result.banner.slice(0, DISCOVERY_BANNER_MAX_BYTES)
            : undefined;
        const knownServerId = this.knownServerId(host, port);
        found.push({
          host,
          port,
          ...(banner !== undefined ? { banner } : {}),
          latencyMs: result.latencyMs,
          ...(knownServerId !== undefined ? { knownServerId } : {}),
        });
      }
      emitProgress();
    };

    const worker = async (): Promise<void> => {
      while (!signal.aborted) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= hosts.length) return;
        await probe(hosts[index]!);
      }
    };

    const workers: Promise<void>[] = [];
    const workerCount = Math.min(DISCOVERY_CONCURRENCY, hosts.length);
    for (let i = 0; i < workerCount; i += 1) workers.push(worker());
    await Promise.all(workers);

    found.sort((a, b) => {
      const av = parseIPv4(a.host) ?? 0;
      const bv = parseIPv4(b.host) ?? 0;
      return av - bv;
    });
    const cancelled = record.cancelled || signal.aborted;
    if (this.active === record) this.active = null;
    try {
      this.emit({
        type: "discovery:done",
        scanId,
        found: found.map((h) => ({ ...h })),
        cancelled,
      });
    } catch {
      // best effort
    }
    if (cancelled) {
      this.logger?.debug("Discovery scan cancelled", { scanId, scanned });
    }
    return found;
  }
}
