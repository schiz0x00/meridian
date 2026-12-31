import type {
  ComposeProject,
  ContainerRuntime,
  ContainerStats,
  DockerContainer,
  DockerImage,
  DockerNetwork,
  DockerPort,
  DockerVolume,
} from "../../shared/types";

/* -------------------------------------------------------------------------- */
/* Containers (T6a) — CLI output parsers                                       */
/*                                                                             */
/* Pure functions over captured CLI stdout. Parsers never throw on unknown   */
/* or missing fields: a bad line/record is skipped and counted in `skipped`. */
/* -------------------------------------------------------------------------- */

export interface ParseResult<T> {
  items: T[];
  skipped: number;
}

type Record_ = Record<string, unknown>;

function asRecord(value: unknown): Record_ | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record_;
}

/** Case-insensitive field lookup across candidate names. */
function pick(record: Record_, names: string[]): unknown {
  for (const name of names) {
    if (name in record) return record[name];
    const wanted = name.toLowerCase();
    for (const key of Object.keys(record)) {
      if (key.toLowerCase() === wanted) return record[key];
    }
  }
  return undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * Split CLI output into records: a top-level JSON array yields its elements;
 * otherwise each non-empty line is parsed as JSON (line-delimited format).
 */
function toRecords(text: string): { records: unknown[]; skipped: number } {
  const trimmed = text.trim();
  if (trimmed.length === 0) return { records: [], skipped: 0 };
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) return { records: parsed, skipped: 0 };
      return { records: [parsed], skipped: 0 };
    } catch {
      return { records: [], skipped: 1 };
    }
  }
  const records: unknown[] = [];
  let skipped = 0;
  for (const line of text.split(/\r?\n/)) {
    const item = line.trim();
    if (item.length === 0) continue;
    try {
      records.push(JSON.parse(item) as unknown);
    } catch {
      skipped += 1;
    }
  }
  return { records, skipped };
}

/* -------------------------------------------------------------------------- */
/* Shared scalar parsing                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Parse a docker/go humanised size ("1.2MiB", "15.6GiB", "123kB", "0B")
 * into bytes. `kB`/`KB`/`MB`/`GB` are decimal (1000-based, as docker
 * prints for network/block IO); `KiB`/`MiB`/... are binary (1024-based).
 * Returns 0 for unparseable input.
 */
export function parseSizeToBytes(text: string): number {
  const m = /^\s*([0-9]*\.?[0-9]+)\s*([A-Za-z]*)\s*$/.exec(text);
  if (!m) return 0;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return 0;
  const unit = (m[2] ?? "").toLowerCase();
  const multipliers: Record<string, number> = {
    "": 1,
    b: 1,
    kb: 1000,
    mb: 1000 ** 2,
    gb: 1000 ** 3,
    tb: 1000 ** 4,
    pb: 1000 ** 5,
    kib: 1024,
    mib: 1024 ** 2,
    gib: 1024 ** 3,
    tib: 1024 ** 4,
    pib: 1024 ** 5,
  };
  const multiplier = multipliers[unit];
  if (multiplier === undefined) return 0;
  return Math.round(value * multiplier);
}

/** Parse a "used / limit" size pair such as `1.2MiB / 15.6GiB`. */
export function parseSizePair(text: string): { used: number; limit: number } {
  const parts = text.split("/").map((p) => p.trim());
  if (parts.length !== 2) return { used: 0, limit: 0 };
  return {
    used: parseSizeToBytes(parts[0]!),
    limit: parseSizeToBytes(parts[1]!),
  };
}

/** Parse a percent string ("1.23%") into a number; 0 when unparseable. */
export function parsePercent(text: string): number {
  const n = Number(text.trim().replace(/%$/, ""));
  return Number.isFinite(n) ? n : 0;
}

/**
 * Parse docker/go timestamps (`2006-01-02 15:04:05.999999999 -0700 MST`),
 * unix seconds (podman), or anything Date.parse understands, into an ISO
 * timestamp. Falls back to the epoch for unparseable input.
 */
export function parseCliTimestamp(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value * 1000).toISOString();
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    return new Date(0).toISOString();
  }
  const raw = value.trim();
  const direct = Date.parse(raw);
  if (!Number.isNaN(direct)) return new Date(direct).toISOString();
  // Go format: "2024-01-02 15:04:05.123456789 +0000 UTC"
  const m =
    /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d+))?\s*([+-]\d{2}):?(\d{2})?\s*[A-Za-z]*$/.exec(
      raw,
    );
  if (m) {
    const frac = (m[3] ?? "").slice(0, 3).padEnd(3, "0");
    const iso = `${m[1]}T${m[2]}.${frac}${m[4]}:${m[5] ?? "00"}`;
    const ms = Date.parse(iso);
    if (!Number.isNaN(ms)) return new Date(ms).toISOString();
  }
  // Bracketed form without offset: "2024-01-02 15:04:05.123 +0000 UTC" with
  // a space before the offset but no colon — handled above; last resort:
  const cleaned = raw.replace(/\s+[A-Za-z]{2,5}$/, "").replace(" ", "T");
  const ms2 = Date.parse(cleaned);
  if (!Number.isNaN(ms2)) return new Date(ms2).toISOString();
  return new Date(0).toISOString();
}

/* -------------------------------------------------------------------------- */
/* Container list (`ps`)                                                       */
/* -------------------------------------------------------------------------- */

function isWildcardHostIp(hostIp: string | undefined): boolean {
  return hostIp === "0.0.0.0" || hostIp === "::";
}

/** De-duplicate ports that differ solely by address-family wildcard
 *  (`0.0.0.0` vs `::`); all other hostIp differences are kept. Appends
 *  `port` to `out` (mutated) when it is not such a duplicate. */
function pushPortDeduped(out: DockerPort[], port: DockerPort): void {
  const duplicate = out.some((existing) => {
    if (
      existing.privatePort !== port.privatePort ||
      existing.publicPort !== port.publicPort ||
      existing.type !== port.type
    ) {
      return false;
    }
    if (existing.hostIp === port.hostIp) return true;
    return isWildcardHostIp(existing.hostIp) && isWildcardHostIp(port.hostIp);
  });
  if (!duplicate) out.push(port);
}

/** Parse docker `ps` Ports text into structured port mappings, keeping
 *  the bind address (`hostIp`) when present. Examples:
 *  `0.0.0.0:8080->80/tcp`, `:::8080->80/tcp`, `[::]:9000->9000/tcp`,
 *  `127.0.0.1:8443->443/tcp`, `8080->80/tcp`, `162/udp`. */
export function parseDockerPorts(text: string): DockerPort[] {
  if (typeof text !== "string" || text.trim().length === 0) return [];
  const ports: DockerPort[] = [];
  for (const segmentRaw of text.split(",")) {
    const segment = segmentRaw.trim();
    if (segment.length === 0) continue;
    const m =
      /^(?:(.+?)\s*->)?(\d+)(?:\/(tcp|udp|sctp))?$/i.exec(segment) ??
      /^(\d+)\/(tcp|udp|sctp)$/i.exec(segment);
    if (!m) continue;
    const privatePort = Number(m[2]);
    const type = ((m[3] as string | undefined) ?? "tcp").toLowerCase();
    if (type !== "tcp" && type !== "udp") continue; // DockerPort is tcp|udp
    if (!Number.isInteger(privatePort) || privatePort < 1 || privatePort > 65535) {
      continue;
    }
    // Left side of `->`: `[host]:port`, `host:port`, `:::port`, or `port`.
    let hostIp: string | undefined;
    let publicPort: number | undefined;
    const lhs = m[1]?.trim();
    if (lhs !== undefined && lhs.length > 0) {
      let hostPart: string | undefined;
      let portPart: string;
      if (lhs.startsWith("[")) {
        const close = lhs.indexOf("]");
        if (close < 0) continue;
        hostPart = lhs.slice(1, close);
        const rest = lhs.slice(close + 1);
        if (!rest.startsWith(":")) continue;
        portPart = rest.slice(1);
      } else {
        const colon = lhs.lastIndexOf(":");
        if (colon >= 0) {
          hostPart = lhs.slice(0, colon);
          portPart = lhs.slice(colon + 1);
        } else {
          portPart = lhs;
        }
      }
      if (!/^\d+$/.test(portPart)) continue;
      publicPort = Number(portPart);
      if (!Number.isInteger(publicPort) || publicPort < 1 || publicPort > 65535) {
        continue;
      }
      if (hostPart !== undefined && hostPart.length > 0) {
        hostIp = hostPart;
      }
    }
    pushPortDeduped(ports, {
      privatePort,
      ...(publicPort !== undefined ? { publicPort } : {}),
      ...(hostIp !== undefined ? { hostIp } : {}),
      type: type as DockerPort["type"],
    });
  }
  return ports;
}

function parsePodmanPorts(value: unknown): DockerPort[] {
  if (!Array.isArray(value)) return [];
  const ports: DockerPort[] = [];
  for (const item of value) {
    const rec = asRecord(item);
    if (!rec) continue;
    const privatePort = asFiniteNumber(
      pick(rec, ["container_port", "ContainerPort", "privatePort"]),
    );
    const publicPort = asFiniteNumber(
      pick(rec, ["host_port", "HostPort", "publicPort"]),
    );
    const rawType = asString(pick(rec, ["protocol", "Protocol", "type"])) ?? "tcp";
    const type = rawType.toLowerCase();
    if (privatePort === undefined) continue;
    if (type !== "tcp" && type !== "udp") continue;
    const hostIp = asString(
      pick(rec, ["host_ip", "HostIP", "hostIp", "HostIp", "host_ip_string"]),
    );
    pushPortDeduped(ports, {
      privatePort,
      ...(publicPort !== undefined ? { publicPort } : {}),
      ...(hostIp !== undefined ? { hostIp } : {}),
      type: type as DockerPort["type"],
    });
  }
  return ports;
}

function mapContainerState(
  stateRaw: unknown,
  statusRaw: unknown,
): DockerContainer["state"] {
  const state = (asString(stateRaw) ?? "").toLowerCase();
  switch (state) {
    case "running":
      return "running";
    case "exited":
      return "exited";
    case "paused":
      return "paused";
    case "created":
    case "configured": // podman
      return "created";
    case "restarting":
      return "restarting";
    case "dead":
      return "dead";
  }
  const status = (asString(statusRaw) ?? "").toLowerCase();
  if (status.includes("paused")) return "paused";
  if (status.startsWith("up")) return "running";
  if (status.startsWith("exited")) return "exited";
  if (status.startsWith("created")) return "created";
  if (status.startsWith("restarting")) return "restarting";
  if (status.startsWith("dead")) return "dead";
  return "created";
}

function recordToContainer(
  record: Record_,
  _runtime: ContainerRuntime,
): DockerContainer | null {
  const id = asString(pick(record, ["ID", "Id", "id"]));
  if (!id) return null;
  const image = asString(pick(record, ["Image", "image"])) ?? "";
  // Name: docker gives "/name" (Names string in table format, but in JSON
  // templating there is a `Names` field); podman gives a Names array.
  let name = "";
  const namesValue = pick(record, ["Names", "Name", "name"]);
  if (Array.isArray(namesValue)) {
    name = asString(namesValue[0]) ?? "";
  } else if (typeof namesValue === "string") {
    name = namesValue.split(",")[0]?.trim() ?? "";
  }
  if (name.startsWith("/")) name = name.slice(1);
  const status = asString(pick(record, ["Status", "status"])) ?? "";
  const portsValue = pick(record, ["Ports", "ports"]);
  const ports =
    typeof portsValue === "string"
      ? parseDockerPorts(portsValue)
      : parsePodmanPorts(portsValue);
  return {
    id,
    name,
    image,
    state: mapContainerState(pick(record, ["State", "state"]), status),
    status,
    ports,
    createdAt: parseCliTimestamp(
      pick(record, ["CreatedAt", "Created", "createdAt", "created"]),
    ),
  };
}

/** Running containers first, then by name (case-insensitive). */
export function sortContainers(containers: DockerContainer[]): DockerContainer[] {
  return [...containers].sort((a, b) => {
    const ar = a.state === "running" ? 0 : 1;
    const br = b.state === "running" ? 0 : 1;
    if (ar !== br) return ar - br;
    const an = a.name.toLowerCase();
    const bn = b.name.toLowerCase();
    if (an < bn) return -1;
    if (an > bn) return 1;
    return 0;
  });
}

export function parseContainerList(
  text: string,
  runtime: ContainerRuntime,
): ParseResult<DockerContainer> {
  const { records, skipped } = toRecords(text);
  const containers: DockerContainer[] = [];
  let bad = skipped;
  for (const raw of records) {
    const record = asRecord(raw);
    if (!record) {
      bad += 1;
      continue;
    }
    const container = recordToContainer(record, runtime);
    if (!container) {
      bad += 1;
      continue;
    }
    containers.push(container);
  }
  return { items: sortContainers(containers), skipped: bad };
}

/* -------------------------------------------------------------------------- */
/* Stats                                                                       */
/* -------------------------------------------------------------------------- */

function recordToStats(record: Record_): ContainerStats | null {
  const id = asString(pick(record, ["ID", "Id", "id"])) ?? "";
  const nameRaw = asString(pick(record, ["Name", "name"])) ?? "";
  const name = nameRaw.startsWith("/") ? nameRaw.slice(1) : nameRaw;
  if (!id && !name) return null;
  const cpuRaw = pick(record, ["CPUPerc", "CPU", "cpuPercent", "CPUPercent"]);
  const memUsage = asString(pick(record, ["MemUsage", "MemoryUsage", "Mem"])) ?? "";
  const memPair = memUsage.includes("/")
    ? parseSizePair(memUsage)
    : {
        used: asFiniteNumber(pick(record, ["memoryUsed", "MemUsed"])) ?? 0,
        limit: asFiniteNumber(pick(record, ["memoryLimit", "MemLimit"])) ?? 0,
      };
  const memPercRaw = pick(record, ["MemPerc", "MemPercent", "memoryPercent"]);
  const netPair = parseSizePair(asString(pick(record, ["NetIO", "NetIo"])) ?? "");
  const blockPair = parseSizePair(asString(pick(record, ["BlockIO", "BlockIo"])) ?? "");
  const memoryPercent =
    memPercRaw !== undefined
      ? typeof memPercRaw === "number"
        ? memPercRaw
        : parsePercent(String(memPercRaw))
      : memPair.limit > 0
        ? (memPair.used / memPair.limit) * 100
        : 0;
  return {
    id,
    name,
    cpuPercent:
      cpuRaw !== undefined
        ? typeof cpuRaw === "number"
          ? cpuRaw
          : parsePercent(String(cpuRaw))
        : 0,
    memoryUsed: memPair.used,
    memoryLimit: memPair.limit,
    memoryPercent,
    netRx: netPair.used,
    netTx: netPair.limit,
    blockRead: blockPair.used,
    blockWrite: blockPair.limit,
    pids: asFiniteNumber(pick(record, ["PIDs", "Pids", "pids"])) ?? 0,
  };
}

export function parseStats(text: string): ParseResult<ContainerStats> {
  const { records, skipped } = toRecords(text);
  const items: ContainerStats[] = [];
  let bad = skipped;
  for (const raw of records) {
    const record = asRecord(raw);
    const stats = record ? recordToStats(record) : null;
    if (!stats) {
      bad += 1;
      continue;
    }
    items.push(stats);
  }
  return { items, skipped: bad };
}

/* -------------------------------------------------------------------------- */
/* Images                                                                      */
/* -------------------------------------------------------------------------- */

function sizeField(record: Record_): number {
  const size = pick(record, ["Size", "size"]);
  if (typeof size === "number" && Number.isFinite(size)) return size;
  if (typeof size === "string") return parseSizeToBytes(size);
  return 0;
}

export function parseImages(text: string): ParseResult<DockerImage> {
  const { records, skipped } = toRecords(text);
  const items: DockerImage[] = [];
  let bad = skipped;
  for (const raw of records) {
    const record = asRecord(raw);
    if (!record) {
      bad += 1;
      continue;
    }
    const id = asString(pick(record, ["ID", "Id", "id"]));
    if (!id) {
      bad += 1;
      continue;
    }
    const createdAt = parseCliTimestamp(
      pick(record, ["CreatedAt", "Created", "createdAt", "created"]),
    );
    const size = sizeField(record);
    const repoTags = pick(record, ["RepoTags", "repoTags"]);
    const repository = asString(pick(record, ["Repository", "repository"]));
    const tag = asString(pick(record, ["Tag", "tag"]));
    if (Array.isArray(repoTags) && repoTags.length > 0) {
      // Podman: one entry per tag reference.
      for (const ref of repoTags) {
        if (typeof ref !== "string" || ref.length === 0) continue;
        const colon = ref.lastIndexOf(":");
        const slash = ref.lastIndexOf("/");
        if (colon > slash) {
          items.push({
            id,
            repository: ref.slice(0, colon),
            tag: ref.slice(colon + 1),
            size,
            createdAt,
          });
        } else {
          items.push({ id, repository: ref, tag: "<none>", size, createdAt });
        }
      }
      continue;
    }
    items.push({
      id,
      repository: repository ?? "<none>",
      tag: tag ?? "<none>",
      size,
      createdAt,
    });
  }
  return { items, skipped: bad };
}

/* -------------------------------------------------------------------------- */
/* Volumes / networks                                                          */
/* -------------------------------------------------------------------------- */

export function parseVolumes(text: string): ParseResult<DockerVolume> {
  const { records, skipped } = toRecords(text);
  const items: DockerVolume[] = [];
  let bad = skipped;
  for (const raw of records) {
    const record = asRecord(raw);
    if (!record) {
      bad += 1;
      continue;
    }
    const name = asString(pick(record, ["Name", "name"]));
    if (!name) {
      bad += 1;
      continue;
    }
    const sizeRaw = pick(record, ["Size", "size"]);
    const volume: DockerVolume = {
      name,
      driver: asString(pick(record, ["Driver", "driver"])) ?? "",
      mountpoint:
        asString(pick(record, ["Mountpoint", "mountpoint", "MountPoint"])) ?? "",
    };
    if (typeof sizeRaw === "number" && Number.isFinite(sizeRaw)) {
      volume.size = sizeRaw;
    } else if (typeof sizeRaw === "string" && sizeRaw.length > 0) {
      volume.size = parseSizeToBytes(sizeRaw);
    }
    items.push(volume);
  }
  return { items, skipped: bad };
}

export function parseNetworks(text: string): ParseResult<DockerNetwork> {
  const { records, skipped } = toRecords(text);
  const items: DockerNetwork[] = [];
  let bad = skipped;
  for (const raw of records) {
    const record = asRecord(raw);
    if (!record) {
      bad += 1;
      continue;
    }
    const name = asString(pick(record, ["Name", "name"]));
    const id = asString(pick(record, ["ID", "Id", "id"])) ?? "";
    if (!name && !id) {
      bad += 1;
      continue;
    }
    items.push({
      id,
      name: name ?? "",
      driver: asString(pick(record, ["Driver", "driver"])) ?? "",
      scope: asString(pick(record, ["Scope", "scope"])) ?? "",
    });
  }
  return { items, skipped: bad };
}

/* -------------------------------------------------------------------------- */
/* Version / info / system df                                                  */
/* -------------------------------------------------------------------------- */

/** Extract a version string from docker or podman `version` JSON. */
export function parseVersion(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const root = asRecord(parsed);
  if (!root) return null;
  const server = asRecord(pick(root, ["Server"]) ?? null);
  const fromServer = server
    ? asString(pick(server, ["Version", "version"]))
    : undefined;
  if (fromServer) return fromServer;
  const direct = asString(pick(root, ["Version", "version"]));
  if (direct) return direct;
  const client = asRecord(pick(root, ["Client"]) ?? null);
  return client ? (asString(pick(client, ["Version", "version"])) ?? null) : null;
}

export interface SystemInfoCounts {
  containers?: number;
  containersRunning?: number;
  images?: number;
}

/** Extract counts from docker `info` JSON (podman info carries none). */
export function parseSystemInfo(text: string): SystemInfoCounts {
  const trimmed = text.trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {};
  }
  const root = asRecord(parsed);
  if (!root) return {};
  const counts: SystemInfoCounts = {};
  const containers = asFiniteNumber(pick(root, ["Containers", "containers"]));
  const running = asFiniteNumber(
    pick(root, ["ContainersRunning", "containersRunning"]),
  );
  const images = asFiniteNumber(pick(root, ["Images", "images"]));
  if (containers !== undefined) counts.containers = containers;
  if (running !== undefined) counts.containersRunning = running;
  if (images !== undefined) counts.images = images;
  return counts;
}

export interface SystemDfSummary {
  images?: number;
  containers?: number;
  volumes?: number;
  diskUsed: number;
}

/** Extract per-type totals/sizes from `system df` line-delimited JSON. */
export function parseSystemDf(text: string): SystemDfSummary {
  const { records } = toRecords(text);
  const summary: SystemDfSummary = { diskUsed: 0 };
  for (const raw of records) {
    const record = asRecord(raw);
    if (!record) continue;
    const type = (asString(pick(record, ["Type", "type"])) ?? "").toLowerCase();
    const total = asFiniteNumber(pick(record, ["Total", "total"]));
    const sizeRaw = pick(record, ["Size", "size"]);
    const size =
      typeof sizeRaw === "number"
        ? sizeRaw
        : typeof sizeRaw === "string"
          ? parseSizeToBytes(sizeRaw)
          : 0;
    if (type === "images") {
      summary.images = total;
      summary.diskUsed += size;
    } else if (type === "containers") {
      summary.containers = total;
      summary.diskUsed += size;
    } else if (type === "volumes") {
      summary.volumes = total;
      summary.diskUsed += size;
    }
    // "build cache" contributes neither counts nor disk usage here.
  }
  return summary;
}

/* -------------------------------------------------------------------------- */
/* Compose                                                                     */
/* -------------------------------------------------------------------------- */

export function parseComposeProjects(text: string): ParseResult<ComposeProject> {
  const { records, skipped } = toRecords(text);
  const items: ComposeProject[] = [];
  let bad = skipped;
  for (const raw of records) {
    const record = asRecord(raw);
    if (!record) {
      bad += 1;
      continue;
    }
    const name = asString(pick(record, ["Name", "name", "Project", "project"]));
    if (!name) {
      bad += 1;
      continue;
    }
    const filesValue = pick(record, ["ConfigFiles", "configFiles", "ConfigFile"]);
    let configFiles: string[] = [];
    // Compose reports "N/A" when the containers carry no config file label.
    if (
      typeof filesValue === "string" &&
      filesValue.length > 0 &&
      filesValue !== "N/A"
    ) {
      configFiles = filesValue.includes(",")
        ? filesValue
            .split(",")
            .map((f) => f.trim())
            .filter((f) => f.length > 0)
        : [filesValue];
    } else if (Array.isArray(filesValue)) {
      configFiles = filesValue.filter(
        (f): f is string => typeof f === "string" && f.length > 0,
      );
    }
    items.push({
      name,
      status: asString(pick(record, ["Status", "status"])) ?? "",
      configFiles,
    });
  }
  return { items, skipped: bad };
}
