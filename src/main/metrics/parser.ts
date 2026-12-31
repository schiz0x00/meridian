import type {
  CpuBreakdown,
  CustomMetricDefinition,
  CustomMetricValue,
  DiskStats,
  GpuInfo,
  MetricSample,
  NetworkInterfaceStats,
  ProcessInfo,
  ProtocolCounters,
} from "../../shared/types";
import { CUSTOM_TIMEOUT_MARKER } from "./collector";

/* -------------------------------------------------------------------------- */
/* Raw snapshot                                                                */
/* -------------------------------------------------------------------------- */

export interface CpuTimes {
  user: number;
  nice: number;
  system: number;
  idle: number;
  iowait: number;
  irq: number;
  softirq: number;
  steal: number;
  guest: number;
  guestNice: number;
}

export interface RawDiskCounter {
  name: string;
  major: number;
  minor: number;
  readsCompleted: number;
  sectorsRead: number;
  writesCompleted: number;
  sectorsWritten: number;
  ioMs: number;
}

export interface RawNetworkCounter {
  name: string;
  rxBytes: number;
  txBytes: number;
  rxPackets: number;
  txPackets: number;
  rxErrors: number;
  txErrors: number;
}

export interface RawFilesystem {
  device: string;
  mount: string;
  /** Filesystem column from `df` (device usually); refined via /proc/mounts. */
  filesystem: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  usagePercent: number;
  /** `major:minor` from /proc/self/mountinfo for this mount, if known. */
  majorMinor: string | null;
}

export interface RawMountInfo {
  mount: string;
  majorMinor: string;
  filesystemType: string;
  source: string;
}

export interface RawSnapshot {
  capturedAt: number;
  hostname: string;
  os: string;
  kernel: string;
  arch: string;
  uptimeSeconds: number;
  cpuStat: CpuTimes | null;
  cpuStatSecond: CpuTimes | null;
  perCore: CpuTimes[];
  perCoreSecond: CpuTimes[];
  cpuModel: string;
  cpuInfoCoreCount: number;
  load: { one: number; five: number; fifteen: number };
  meminfo: Map<string, number>;
  filesystems: RawFilesystem[];
  diskCounters: Map<string, RawDiskCounter>;
  /** Counter rows keyed by `major:minor` (from /proc/diskstats). */
  diskCountersByMajorMinor: Map<string, RawDiskCounter>;
  mountInfo: Map<string, RawMountInfo>;
  networkCounters: Map<string, RawNetworkCounter>;
  defaultInterface: string | null;
  addresses: Map<string, string[]>;
  interfaceUp: Map<string, boolean>;
  protocols: ProtocolCounters;
  temperatureC?: number;
  gpus: GpuInfo[];
  processes: ProcessInfo[];
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

function num(value: string | undefined): number {
  if (value === undefined) return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function finite(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function splitSections(text: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("@@")) {
      const name = trimmed.slice(2).trim().split(/\s+/)[0] ?? "";
      current = [];
      if (name.length > 0) sections.set(name, current);
      continue;
    }
    current?.push(rawLine);
  }
  return sections;
}

function sectionLines(sections: Map<string, string[]>, name: string): string[] {
  return sections.get(name) ?? [];
}

function firstNonEmpty(lines: string[]): string {
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return "";
}

/** Rates are never negative: a backwards counter (reboot/wrap) yields 0. */
function deltaRate(current: number, previous: number, elapsedSeconds: number): number {
  if (!Number.isFinite(current) || !Number.isFinite(previous)) return 0;
  if (elapsedSeconds <= 0 || !Number.isFinite(elapsedSeconds)) return 0;
  const delta = current - previous;
  if (delta <= 0) return 0;
  const rate = delta / elapsedSeconds;
  return Number.isFinite(rate) && rate > 0 ? rate : 0;
}

/* -------------------------------------------------------------------------- */
/* Section parsers                                                             */
/* -------------------------------------------------------------------------- */

function parseOsRelease(lines: string[]): string {
  const values = new Map<string, string>();
  for (const line of lines) {
    const match = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (!match) continue;
    let value = match[2] ?? "";
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values.set(match[1] ?? "", value.trim());
  }
  return values.get("PRETTY_NAME") ?? values.get("NAME") ?? values.get("ID") ?? "";
}

function parseCpuTimes(tokens: string[]): CpuTimes {
  const v = (i: number): number => num(tokens[i]);
  return {
    user: v(0),
    nice: v(1),
    system: v(2),
    idle: v(3),
    iowait: v(4),
    irq: v(5),
    softirq: v(6),
    steal: v(7),
    guest: v(8),
    guestNice: v(9),
  };
}

interface StatParse {
  aggregate: CpuTimes | null;
  perCore: CpuTimes[];
}

function parseStat(lines: string[]): StatParse {
  let aggregate: CpuTimes | null = null;
  const perCore: CpuTimes[] = [];
  for (const line of lines) {
    const tokens = line.trim().split(/\s+/);
    const label = tokens[0] ?? "";
    if (label === "cpu") {
      aggregate = parseCpuTimes(tokens.slice(1));
    } else if (/^cpu\d+$/.test(label)) {
      perCore.push(parseCpuTimes(tokens.slice(1)));
    }
  }
  return { aggregate, perCore };
}

function parseCpuInfo(lines: string[]): { model: string; coreCount: number } {
  let model = "";
  let processors = 0;
  let cpuCores = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^processor\s*:/.test(trimmed)) processors += 1;
    const modelMatch = /^(?:model name|Processor|Model|Hardware)\s*:\s*(.+)$/.exec(
      trimmed,
    );
    if (modelMatch && model.length === 0) model = (modelMatch[1] ?? "").trim();
    const coresMatch = /^cpu cores\s*:\s*(\d+)/.exec(trimmed);
    if (coresMatch) cpuCores = num(coresMatch[1]);
  }
  return { model, coreCount: processors > 0 ? processors : cpuCores };
}

function parseMeminfo(lines: string[]): Map<string, number> {
  const values = new Map<string, number>();
  for (const line of lines) {
    const match = /^([A-Za-z0-9_()]+):\s+(\d+)(?:\s+kB)?/.exec(line.trim());
    if (match) values.set(match[1] ?? "", num(match[2]) * 1024);
  }
  return values;
}

const PSEUDO_FILESYSTEMS = new Set([
  "tmpfs",
  "devtmpfs",
  "proc",
  "sysfs",
  "overlay",
  "squashfs",
  "devpts",
  "mqueue",
  "cgroup",
  "cgroup2",
  "debugfs",
  "tracefs",
  "securityfs",
  "pstore",
  "bpf",
  "configfs",
  "fusectl",
  "hugetlbfs",
  "nsfs",
  "ramfs",
  "efivarfs",
  "autofs",
  "binfmt_misc",
  "rpc_pipefs",
  "nfsd",
  "none",
  "udev",
  "shm",
  "dev",
]);

function isPseudoFilesystem(filesystem: string): boolean {
  const lower = filesystem.trim().toLowerCase();
  if (lower.length === 0) return true;
  if (PSEUDO_FILESYSTEMS.has(lower)) return true;
  // Pseudo devices reported by df without a fstype we can verify via mounts.
  if (lower === "tmpfs" || lower.startsWith("tmpfs")) return true;
  return false;
}

function parseMountsFstypes(lines: string[]): Map<string, string> {
  const fstypes = new Map<string, string>();
  for (const line of lines) {
    const tokens = line.trim().split(/\s+/);
    if (tokens.length < 3) continue;
    const mount = tokens[1] ?? "";
    const fstype = tokens[2] ?? "";
    if (mount.length > 0 && fstype.length > 0) fstypes.set(mount, fstype);
  }
  return fstypes;
}

/** Unescape mountinfo octal escapes (e.g. `\040` for a space in a path). */
function unescapeMountField(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );
}

/**
 * Parse `/proc/self/mountinfo` lines:
 * `id parent major:minor root mountPoint opts [optional…] - fsType source opts`.
 * Keyed by mount point; carries the `major:minor` that also appears in
 * `/proc/diskstats`, which is how `/dev/root` and `/dev/mapper/*` mounts map
 * to their counter rows.
 */
function parseMountInfo(lines: string[]): Map<string, RawMountInfo> {
  const mounts = new Map<string, RawMountInfo>();
  for (const line of lines) {
    const tokens = line.trim().split(/\s+/);
    if (tokens.length < 10) continue;
    const majorMinor = tokens[2] ?? "";
    if (!/^\d+:\d+$/.test(majorMinor)) continue;
    const mount = unescapeMountField(tokens[4] ?? "");
    const separator = tokens.indexOf("-");
    if (separator < 0 || separator + 2 >= tokens.length) continue;
    const filesystemType = unescapeMountField(tokens[separator + 1] ?? "");
    const source = unescapeMountField(tokens[separator + 2] ?? "");
    if (mount.length === 0) continue;
    mounts.set(mount, { mount, majorMinor, filesystemType, source });
  }
  return mounts;
}

function parseDf(
  lines: string[],
  fstypes: Map<string, string>,
  mountInfo?: Map<string, RawMountInfo>,
): RawFilesystem[] {
  const filesystems: RawFilesystem[] = [];
  const seenMounts = new Set<string>();
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("Filesystem")) continue;
    const tokens = trimmed.split(/\s+/);
    // Filesystem Size Used Avail Capacity Mount  (mount may contain spaces)
    if (tokens.length < 6) continue;
    const capacityToken = tokens[tokens.length - 2] ?? "";
    if (!/%$/.test(capacityToken)) continue;
    const mount = tokens.slice(5).join(" ");
    if (seenMounts.has(mount)) continue;
    const device = (tokens[0] ?? "").trim();
    const mountEntry = mountInfo?.get(mount);
    const fstypeFromMounts = fstypes.get(mount) ?? mountEntry?.filesystemType;
    const filesystem =
      fstypeFromMounts !== undefined && fstypeFromMounts.length > 0
        ? fstypeFromMounts
        : device;
    if (isPseudoFilesystem(filesystem) || isPseudoFilesystem(device)) continue;
    // df reports overlayfs/tmpfs devices by name even with a real mount type
    // in some container setups; the mount fstype above is authoritative.
    seenMounts.add(mount);
    const totalBytes = num(tokens[1]) * 1024;
    const usedBytes = num(tokens[2]) * 1024;
    const freeBytes = num(tokens[3]) * 1024;
    const usagePercent = clampPercent(num(capacityToken.replace(/%$/, "")));
    filesystems.push({
      device,
      mount,
      filesystem,
      totalBytes: finite(totalBytes),
      usedBytes: finite(usedBytes),
      freeBytes: finite(freeBytes),
      usagePercent,
      majorMinor: mountEntry?.majorMinor ?? null,
    });
  }
  return filesystems;
}

function parseDiskstats(lines: string[]): Map<string, RawDiskCounter> {
  const counters = new Map<string, RawDiskCounter>();
  for (const line of lines) {
    const tokens = line.trim().split(/\s+/);
    if (tokens.length < 14) continue;
    const name = tokens[2] ?? "";
    if (name.length === 0) continue;
    counters.set(name, {
      name,
      major: num(tokens[0]),
      minor: num(tokens[1]),
      readsCompleted: num(tokens[3]),
      sectorsRead: num(tokens[5]),
      writesCompleted: num(tokens[7]),
      sectorsWritten: num(tokens[9]),
      ioMs: num(tokens[12]),
    });
  }
  return counters;
}

function parseNetDev(lines: string[]): Map<string, RawNetworkCounter> {
  const counters = new Map<string, RawNetworkCounter>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim();
    if (name.length === 0) continue;
    const tokens = line
      .slice(colon + 1)
      .trim()
      .split(/\s+/);
    if (tokens.length < 11) continue;
    counters.set(name, {
      name,
      rxBytes: num(tokens[0]),
      rxPackets: num(tokens[1]),
      rxErrors: num(tokens[2]),
      txBytes: num(tokens[8]),
      txPackets: num(tokens[9]),
      txErrors: num(tokens[10]),
    });
  }
  return counters;
}

function parseDefaultInterface(lines: string[]): string | null {
  const nonEmpty = lines.map((l) => l.trim()).filter((l) => l.length > 0);
  // `ip route` format first.
  for (const line of nonEmpty) {
    if (/^default\b/.test(line)) {
      const dev = /\bdev\s+(\S+)/.exec(line);
      if (dev) return dev[1] ?? null;
    }
  }
  // /proc/net/route fallback: header, then Iface Destination Gateway ...
  for (const line of nonEmpty) {
    if (line.startsWith("Iface")) continue;
    const tokens = line.split(/\s+/);
    if (tokens.length >= 2 && tokens[1] === "00000000") return tokens[0] ?? null;
  }
  // Any `ip route` line mentioning dev (no default route listed).
  for (const line of nonEmpty) {
    const dev = /\bdev\s+(\S+)/.exec(line);
    if (dev) return dev[1] ?? null;
  }
  return null;
}

function parseAddresses(lines: string[]): Map<string, string[]> {
  const addresses = new Map<string, string[]>();
  for (const line of lines) {
    // `ip -o addr`: "2: eth0    inet 10.0.0.2/24 brd ... scope global eth0\"
    const inet = /\binet\s+(\S+)/.exec(line);
    if (!inet) continue;
    const address = inet[1] ?? "";
    const ifaceMatch = /^\d+:\s+(\S+?)(?:@\S+)?\s/.exec(line.trim());
    const iface = ifaceMatch?.[1]?.split("@")[0] ?? "";
    if (iface.length === 0 || address.length === 0) continue;
    const existing = addresses.get(iface) ?? [];
    if (!existing.includes(address)) existing.push(address);
    addresses.set(iface, existing);
  }
  return addresses;
}

function parseNetFlags(lines: string[]): Map<string, boolean> {
  const up = new Map<string, boolean>();
  for (const line of lines) {
    const tokens = line.trim().split(/\s+/);
    if (tokens.length < 2) continue;
    const name = tokens[0] ?? "";
    const flags = num(tokens[1]);
    const state = tokens[2] ?? "";
    if (name.length === 0) continue;
    // IFF_UP is 0x1; operstate "up" is a corroborating signal.
    up.set(name, (flags & 1) !== 0 || state === "up");
  }
  return up;
}

function parseSnmp(lines: string[]): Map<string, Map<string, number>> {
  const groups = new Map<string, Map<string, number>>();
  const nonEmpty = lines.filter((l) => l.trim().length > 0);
  for (let i = 0; i + 1 < nonEmpty.length; i += 2) {
    const labelLine = (nonEmpty[i] ?? "").trim();
    const valueLine = (nonEmpty[i + 1] ?? "").trim();
    // Header lines look like "Tcp: CurrEstab SynSent ...".
    const colon = labelLine.indexOf(":");
    if (colon < 0) continue;
    const group = labelLine.slice(0, colon).trim();
    if (group.length === 0 || /\s/.test(group)) continue;
    const fieldNames = labelLine
      .slice(colon + 1)
      .trim()
      .split(/\s+/)
      .filter((t) => t.length > 0);
    let values = valueLine.split(/\s+/).filter((t) => t.length > 0);
    // Value lines repeat the group label ("Tcp: 1 200 ..."); drop it.
    if (values[0] === `${group}:`) values = values.slice(1);
    else if ((values[0] ?? "").endsWith(":")) values = values.slice(1);
    if (values.length === 0 || !/^-?\d+$/.test(values[0] ?? "")) continue;
    const map = new Map<string, number>();
    fieldNames.forEach((field, index) => {
      map.set(field, num(values[index]));
    });
    groups.set(group, map);
  }
  return groups;
}

function parseProtocols(snmpLines: string[], netstatLines: string[]): ProtocolCounters {
  const groups = parseSnmp(snmpLines);
  const get = (group: string, field: string): number =>
    finite(groups.get(group)?.get(field) ?? 0);

  let timeWait = 0;
  for (const line of netstatLines) {
    const match = /TIME_WAIT[:\s]+(\d+)/.exec(line);
    if (match) timeWait = num(match[1]);
  }

  const retransmits = get("Tcp", "RetransSegs");
  const outSegs = get("Tcp", "OutSegs");
  const retransmitPercent =
    outSegs > 0 ? clampPercent((retransmits / outSegs) * 100) : 0;

  return {
    tcp: {
      established: finite(get("Tcp", "CurrEstab")),
      timeWait: finite(timeWait),
      retransmits: finite(retransmits),
      retransmitPercent: finite(retransmitPercent),
    },
    udp: {
      inDatagrams: finite(get("Udp", "InDatagrams")),
      outDatagrams: finite(get("Udp", "OutDatagrams")),
    },
    ip: {
      inReceives: finite(get("Ip", "InReceives")),
      outRequests: finite(get("Ip", "OutRequests")),
    },
    icmp: {
      inMsgs: finite(get("Icmp", "InMsgs")),
      outMsgs: finite(get("Icmp", "OutMsgs")),
    },
  };
}

function parseThermal(lines: string[]): number | undefined {
  const values: number[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const raw = num(trimmed.split(/\s+/)[0]);
    if (!Number.isFinite(raw) || raw === 0) continue;
    // Linux thermal zones report millidegrees Celsius.
    const celsius = raw >= 1000 ? raw / 1000 : raw;
    if (celsius > -50 && celsius < 250) values.push(celsius);
  }
  if (values.length === 0) return undefined;
  const average = values.reduce((sum, v) => sum + v, 0) / values.length;
  return finite(average);
}

function parseNvidia(lines: string[]): GpuInfo[] {
  const gpus: GpuInfo[] = [];
  const processesByGpu = new Map<number, GpuInfo["processes"]>();
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("GPU,")) {
      const fields = trimmed
        .slice(4)
        .split(",")
        .map((f) => f.trim());
      if (fields.length < 6) continue;
      const index = Math.round(num(fields[0]));
      const gpu: GpuInfo = {
        index,
        name: fields[1] ?? "",
        utilizationPercent: clampPercent(num(fields[2])),
        memoryTotal: finite(num(fields[3]) * 1024 * 1024),
        memoryUsed: finite(num(fields[4]) * 1024 * 1024),
        processes: [],
      };
      const temp = num(fields[5]);
      if (temp !== 0) gpu.temperatureC = finite(temp);
      gpus.push(gpu);
      processesByGpu.set(index, gpu.processes);
    } else if (trimmed.startsWith("PROC,")) {
      const fields = trimmed
        .slice(5)
        .split(",")
        .map((f) => f.trim());
      // uuid,pid,process_name,used_memory(MiB)
      if (fields.length < 4) continue;
      const pid = Math.round(num(fields[1]));
      const usedMiB = num(fields[fields.length - 1]);
      const name = fields.slice(2, -1).join(",");
      const target = gpus[0];
      if (!target) continue;
      const list = processesByGpu.get(target.index) ?? target.processes;
      list.push({
        pid,
        name,
        memoryUsed: finite(usedMiB * 1024 * 1024),
      });
    }
  }
  return gpus;
}

function parseEtimeToSeconds(etime: string): number {
  const trimmed = etime.trim();
  if (trimmed.length === 0) return 0;
  let days = 0;
  let rest = trimmed;
  const dayMatch = /^(\d+)-(.+)$/.exec(trimmed);
  if (dayMatch) {
    days = num(dayMatch[1]);
    rest = dayMatch[2] ?? "";
  }
  const parts = rest.split(":").map((p) => num(p));
  if (parts.some((p) => !Number.isFinite(p))) return 0;
  let seconds = days * 86_400;
  if (parts.length === 3) {
    seconds += (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0);
  } else if (parts.length === 2) {
    seconds += (parts[0] ?? 0) * 60 + (parts[1] ?? 0);
  } else if (parts.length === 1) {
    seconds += parts[0] ?? 0;
  }
  return finite(seconds);
}

const MAX_COMMAND_CHARS = 400;

function parseProcesses(
  lines: string[],
  capturedAt: number,
  maxProcesses = 200,
): ProcessInfo[] {
  const processes: ProcessInfo[] = [];
  // Current collector emits an NLWP column between etime and comm; older
  // output may not. Detect from the header so both layouts parse.
  const header = lines.find((l) => /^PID\b/.test(l.trim())) ?? "";
  const hasNlwp = /\bNLWP\b/.test(header);
  const threadsIndex = hasNlwp ? 8 : -1;
  const commIndex = hasNlwp ? 9 : 8;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    if (/^PID\b/.test(trimmed)) continue;
    // pid ppid user pcpu pmem rss stat etime [nlwp] comm args...
    const tokens = trimmed.split(/\s+/);
    if (tokens.length < commIndex + 1) continue;
    const pidToken = tokens[0] ?? "";
    if (!/^\d+$/.test(pidToken)) continue;
    const etime = tokens[7] ?? "";
    const comm = tokens[commIndex] ?? "";
    const args = tokens.slice(commIndex + 1).join(" ");
    const startedMs = capturedAt - parseEtimeToSeconds(etime) * 1000;
    const command = (args.length > 0 ? args : comm).slice(0, MAX_COMMAND_CHARS);
    processes.push({
      pid: num(pidToken),
      user: tokens[2] ?? "",
      cpuPercent: finite(num(tokens[3])),
      memoryPercent: finite(num(tokens[4])),
      memoryBytes: finite(num(tokens[5]) * 1024),
      state: tokens[6] ?? "",
      command,
      threads:
        threadsIndex >= 0
          ? Math.max(0, Math.round(finite(num(tokens[threadsIndex]))))
          : 0,
      startedAt: new Date(Math.max(0, startedMs)).toISOString(),
    });
    if (processes.length >= maxProcesses) break;
  }
  return processes;
}

/**
 * Parse a full `ps -eo …` listing (same columns as the collector's
 * processes section) into processes, without the collector's top-200 cap.
 * Used by on-demand process search.
 */
export function parsePsOutput(text: string, capturedAt?: number): ProcessInfo[] {
  const at =
    capturedAt !== undefined && Number.isFinite(capturedAt) ? capturedAt : Date.now();
  const source = typeof text === "string" ? text : "";
  return parseProcesses(source.split(/\r?\n/), at, Number.POSITIVE_INFINITY);
}

/**
 * Filter a full process list locally by a user query, sorted by CPU
 * descending then PID ascending and capped at `limit`. A numeric query
 * matches the PID exactly or as a substring of the command; otherwise the
 * match is a case-insensitive substring over user and command (name +
 * arguments, as carried in `command`).
 */
export function filterProcesses(
  processes: ProcessInfo[],
  query: string,
  limit = 200,
): ProcessInfo[] {
  const q = query.trim();
  if (q.length === 0) return [];
  const cap = Math.max(1, Math.min(500, Math.floor(limit) || 200));
  const numeric = /^\d+$/.test(q);
  const lower = q.toLowerCase();
  const matched = processes.filter((p) => {
    if (numeric) {
      return p.pid === Number(q) || p.command.includes(q);
    }
    return (
      p.user.toLowerCase().includes(lower) || p.command.toLowerCase().includes(lower)
    );
  });
  matched.sort((a, b) => b.cpuPercent - a.cpuPercent || a.pid - b.pid);
  return matched.slice(0, cap);
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                  */
/* -------------------------------------------------------------------------- */

export type CollectorValidation = { ok: true } | { ok: false; reason: string };

/**
 * Validate raw collector stdout before it is trusted as a sample. Requires
 * the terminating `@@end` marker (guards against empty/truncated output) and
 * parseable `/proc/stat` + `/proc/meminfo` (guards against non-Linux hosts).
 * The `raw` snapshot may be supplied to avoid reparsing; when given, the
 * text-level `@@end` check is still performed on `text`.
 */
export function validateCollectorOutput(
  text: string,
  raw?: RawSnapshot,
): CollectorValidation {
  const source = typeof text === "string" ? text : "";
  if (source.trim().length === 0) {
    return { ok: false, reason: "collector produced no output" };
  }
  const hasEndMarker = source.split(/\r?\n/).some((line) => line.trim() === "@@end");
  if (!hasEndMarker) {
    return {
      ok: false,
      reason: "collector output is missing the @@end marker (empty or truncated)",
    };
  }
  const snapshot = raw ?? parseCollectorOutput(source);
  if (!snapshot.cpuStat) {
    return {
      ok: false,
      reason: "collector output has no parseable /proc/stat section (non-Linux host?)",
    };
  }
  const memTotal = snapshot.meminfo.get("MemTotal");
  if (memTotal === undefined || !(memTotal > 0)) {
    return {
      ok: false,
      reason:
        "collector output has no parseable /proc/meminfo section (non-Linux host?)",
    };
  }
  return { ok: true };
}

/**
 * Parse collector output into a raw snapshot of cumulative counters and
 * instantaneous values. Never throws: missing/malformed sections degrade to
 * safe defaults.
 */
export function parseCollectorOutput(text: string, capturedAt?: number): RawSnapshot {
  const at =
    capturedAt !== undefined && Number.isFinite(capturedAt) ? capturedAt : Date.now();
  const fallback: RawSnapshot = {
    capturedAt: at,
    hostname: "",
    os: "",
    kernel: "",
    arch: "",
    uptimeSeconds: 0,
    cpuStat: null,
    cpuStatSecond: null,
    perCore: [],
    perCoreSecond: [],
    cpuModel: "",
    cpuInfoCoreCount: 0,
    load: { one: 0, five: 0, fifteen: 0 },
    meminfo: new Map(),
    filesystems: [],
    diskCounters: new Map(),
    diskCountersByMajorMinor: new Map(),
    mountInfo: new Map(),
    networkCounters: new Map(),
    defaultInterface: null,
    addresses: new Map(),
    interfaceUp: new Map(),
    protocols: {
      tcp: { established: 0, timeWait: 0, retransmits: 0, retransmitPercent: 0 },
      udp: { inDatagrams: 0, outDatagrams: 0 },
      ip: { inReceives: 0, outRequests: 0 },
      icmp: { inMsgs: 0, outMsgs: 0 },
    },
    gpus: [],
    processes: [],
  };

  try {
    const source = typeof text === "string" ? text : "";
    const sections = splitSections(source);

    const hostname = firstNonEmpty(sectionLines(sections, "hostname"));
    const osFromRelease = parseOsRelease(sectionLines(sections, "osrelease"));
    const unameLines = sectionLines(sections, "uname")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const unameSysname = unameLines[0] ?? "";
    const kernel = unameLines[1] ?? "";
    const arch = unameLines[2] ?? (unameLines.length === 1 ? "" : "");

    const uptimeLine = firstNonEmpty(sectionLines(sections, "uptime"));
    const uptimeSeconds = finite(num(uptimeLine.split(/\s+/)[0]));

    const stat1 = parseStat(sectionLines(sections, "stat1"));
    const stat2 = parseStat(sectionLines(sections, "stat2"));
    // Older/alternate label tolerated for robustness in fixtures.
    const statAlt = sections.has("stat")
      ? parseStat(sectionLines(sections, "stat"))
      : null;

    const cpuInfo = parseCpuInfo(sectionLines(sections, "cpuinfo"));

    const loadTokens = firstNonEmpty(sectionLines(sections, "loadavg"))
      .split(/\s+/)
      .filter((t) => t.length > 0);
    const load = {
      one: finite(num(loadTokens[0])),
      five: finite(num(loadTokens[1])),
      fifteen: finite(num(loadTokens[2])),
    };

    const meminfo = parseMeminfo(sectionLines(sections, "meminfo"));
    const fstypes = parseMountsFstypes(sectionLines(sections, "mounts"));
    const mountInfo = parseMountInfo(sectionLines(sections, "mountinfo"));
    const filesystems = parseDf(sectionLines(sections, "df"), fstypes, mountInfo);
    const diskCounters = parseDiskstats(sectionLines(sections, "diskstats"));
    const diskCountersByMajorMinor = new Map<string, RawDiskCounter>();
    for (const counter of diskCounters.values()) {
      diskCountersByMajorMinor.set(`${counter.major}:${counter.minor}`, counter);
    }
    const networkCounters = parseNetDev(sectionLines(sections, "netdev"));
    const defaultInterface = parseDefaultInterface(sectionLines(sections, "route"));
    const addresses = parseAddresses(sectionLines(sections, "addrs"));
    const interfaceUp = parseNetFlags(sectionLines(sections, "netflags"));
    const protocols = parseProtocols(
      sectionLines(sections, "snmp"),
      sectionLines(sections, "netstat"),
    );
    const temperatureC = parseThermal(sectionLines(sections, "thermal"));
    const gpus = parseNvidia(sectionLines(sections, "nvidia"));
    const processes = parseProcesses(sectionLines(sections, "processes"), at);

    return {
      capturedAt: at,
      hostname,
      os: osFromRelease.length > 0 ? osFromRelease : unameSysname,
      kernel,
      arch,
      uptimeSeconds,
      cpuStat: stat1.aggregate ?? statAlt?.aggregate ?? null,
      cpuStatSecond: stat2.aggregate ?? statAlt?.aggregate ?? null,
      perCore: stat1.perCore.length > 0 ? stat1.perCore : (statAlt?.perCore ?? []),
      perCoreSecond:
        stat2.perCore.length > 0 ? stat2.perCore : (statAlt?.perCore ?? []),
      cpuModel: cpuInfo.model,
      cpuInfoCoreCount: cpuInfo.coreCount,
      load,
      meminfo,
      filesystems,
      diskCounters,
      diskCountersByMajorMinor,
      mountInfo,
      networkCounters,
      defaultInterface,
      addresses,
      interfaceUp,
      protocols,
      ...(temperatureC !== undefined ? { temperatureC } : {}),
      gpus,
      processes,
    };
  } catch {
    return fallback;
  }
}

/* -------------------------------------------------------------------------- */
/* Sample building                                                             */
/* -------------------------------------------------------------------------- */

function cpuTotal(times: CpuTimes): number {
  return (
    times.user +
    times.nice +
    times.system +
    times.idle +
    times.iowait +
    times.irq +
    times.softirq +
    times.steal +
    times.guest +
    times.guestNice
  );
}

interface CpuDelta {
  usagePercent: number;
  breakdown: CpuBreakdown;
}

function cpuDelta(previous: CpuTimes, current: CpuTimes): CpuDelta {
  const totalDelta = cpuTotal(current) - cpuTotal(previous);
  if (!Number.isFinite(totalDelta) || totalDelta <= 0) {
    return {
      usagePercent: 0,
      breakdown: {
        user: 0,
        system: 0,
        iowait: 0,
        nice: 0,
        irq: 0,
        softirq: 0,
        steal: 0,
        idle: 100,
      },
    };
  }
  const pct = (field: keyof CpuTimes): number =>
    clampPercent((Math.max(0, current[field] - previous[field]) / totalDelta) * 100);
  const idlePct = pct("idle");
  const iowaitPct = pct("iowait");
  const usage = clampPercent(100 - idlePct - iowaitPct);
  // Breakdown reports each component as a share of the total delta; idle
  // here is the plain idle share (iowait is separate).
  return {
    usagePercent: usage,
    breakdown: {
      user: pct("user"),
      system: pct("system"),
      iowait: iowaitPct,
      nice: pct("nice"),
      irq: pct("irq"),
      softirq: pct("softirq"),
      steal: pct("steal"),
      idle: idlePct,
    },
  };
}

function parentDiskName(device: string, counters: Map<string, RawDiskCounter>): string {
  const base = device.split("/").pop() ?? device;
  if (counters.has(base)) return base;
  const nvme = /^(nvme\d+n\d+)p\d+$/.exec(base);
  if (nvme) return nvme[1] ?? base;
  const mmc = /^(mmcblk\d+)p\d+$/.exec(base);
  if (mmc) return mmc[1] ?? base;
  const sd = /^((?:sd|vd|xvd|hd)[a-z]+)\d+$/.exec(base);
  if (sd) return sd[1] ?? base;
  return base;
}

function buildDisks(raw: RawSnapshot, previousRaw: RawSnapshot | null): DiskStats[] {
  const elapsed =
    previousRaw !== null ? (raw.capturedAt - previousRaw.capturedAt) / 1000 : 0;
  return raw.filesystems.map((fs) => {
    let readBytesPerSecond = 0;
    let writeBytesPerSecond = 0;
    let readIops = 0;
    let writeIops = 0;
    let ioWaitPercent = 0;
    if (previousRaw !== null && elapsed > 0) {
      // Prefer the mountinfo major:minor mapping (handles /dev/root and
      // /dev/mapper/*); fall back to device-name matching.
      let current: RawDiskCounter | undefined;
      let previous: RawDiskCounter | undefined;
      if (fs.majorMinor !== null) {
        current = raw.diskCountersByMajorMinor.get(fs.majorMinor);
        previous = previousRaw.diskCountersByMajorMinor.get(fs.majorMinor);
      }
      if (!current || !previous) {
        const name = parentDiskName(fs.device, raw.diskCounters);
        current = raw.diskCounters.get(name);
        previous = previousRaw.diskCounters.get(name);
      }
      if (current && previous) {
        readBytesPerSecond = deltaRate(
          current.sectorsRead * 512,
          previous.sectorsRead * 512,
          elapsed,
        );
        writeBytesPerSecond = deltaRate(
          current.sectorsWritten * 512,
          previous.sectorsWritten * 512,
          elapsed,
        );
        readIops = deltaRate(current.readsCompleted, previous.readsCompleted, elapsed);
        writeIops = deltaRate(
          current.writesCompleted,
          previous.writesCompleted,
          elapsed,
        );
        ioWaitPercent = clampPercent(
          deltaRate(current.ioMs, previous.ioMs, elapsed) / 10,
        );
      }
    }
    return {
      device: fs.device,
      mount: fs.mount,
      filesystem: fs.filesystem,
      total: finite(fs.totalBytes),
      used: finite(fs.usedBytes),
      free: finite(fs.freeBytes),
      usagePercent: clampPercent(fs.usagePercent),
      readBytesPerSecond: finite(readBytesPerSecond),
      writeBytesPerSecond: finite(writeBytesPerSecond),
      readIops: finite(readIops),
      writeIops: finite(writeIops),
      ioWaitPercent: finite(ioWaitPercent),
    };
  });
}

function buildInterfaces(
  raw: RawSnapshot,
  previousRaw: RawSnapshot | null,
): NetworkInterfaceStats[] {
  const elapsed =
    previousRaw !== null ? (raw.capturedAt - previousRaw.capturedAt) / 1000 : 0;
  const interfaces: NetworkInterfaceStats[] = [];
  for (const counter of raw.networkCounters.values()) {
    const previous =
      previousRaw !== null ? previousRaw.networkCounters.get(counter.name) : undefined;
    interfaces.push({
      name: counter.name,
      addresses: [...(raw.addresses.get(counter.name) ?? [])],
      up: raw.interfaceUp.get(counter.name) ?? true,
      rxBytes: finite(counter.rxBytes),
      txBytes: finite(counter.txBytes),
      rxBytesPerSecond:
        previous !== undefined
          ? finite(deltaRate(counter.rxBytes, previous.rxBytes, elapsed))
          : 0,
      txBytesPerSecond:
        previous !== undefined
          ? finite(deltaRate(counter.txBytes, previous.txBytes, elapsed))
          : 0,
      rxPackets: finite(counter.rxPackets),
      txPackets: finite(counter.txPackets),
      rxErrors: finite(counter.rxErrors),
      txErrors: finite(counter.txErrors),
    });
  }
  return interfaces;
}

/**
 * Build a {@link MetricSample} from a raw snapshot. When `previousRaw` is
 * present CPU/disk/network rates use deltas against it; otherwise CPU uses
 * the collector's two in-script `/proc/stat` reads and other rates are 0.
 * Never produces NaN/Infinity.
 */
export function buildSample(
  raw: RawSnapshot,
  previousRaw?: RawSnapshot | null,
): MetricSample {
  const previous = previousRaw ?? null;
  const timestamp = new Date(finite(raw.capturedAt, Date.now())).toISOString();

  let cpuUsage = 0;
  let breakdown: CpuBreakdown = {
    user: 0,
    system: 0,
    iowait: 0,
    nice: 0,
    irq: 0,
    softirq: 0,
    steal: 0,
    idle: 100,
  };
  let cores: number[] = [];
  if (previous?.cpuStat && raw.cpuStat) {
    // The previous snapshot's second in-script read is its latest counters.
    const prevAggregate = previous.cpuStatSecond ?? previous.cpuStat;
    const delta = cpuDelta(prevAggregate, raw.cpuStat);
    cpuUsage = delta.usagePercent;
    breakdown = delta.breakdown;
    const prevCores =
      previous.perCoreSecond.length === previous.perCore.length &&
      previous.perCoreSecond.length > 0
        ? previous.perCoreSecond
        : previous.perCore;
    cores = raw.perCore.map((core, index) => {
      const prevCore = prevCores[index];
      return prevCore ? cpuDelta(prevCore, core).usagePercent : 0;
    });
  } else if (raw.cpuStat && raw.cpuStatSecond) {
    const delta = cpuDelta(raw.cpuStat, raw.cpuStatSecond);
    cpuUsage = delta.usagePercent;
    breakdown = delta.breakdown;
    cores = raw.perCore.map((core, index) => {
      const second = raw.perCoreSecond[index];
      return second ? cpuDelta(core, second).usagePercent : 0;
    });
  }

  const coreCount = Math.max(
    1,
    raw.perCore.length > 0 ? raw.perCore.length : raw.cpuInfoCoreCount || 1,
  );
  if (cores.length === 0 && coreCount > 0) {
    cores = Array.from({ length: coreCount }, () => cpuUsage);
  }

  const mem = (key: string): number => finite(raw.meminfo.get(key) ?? 0);
  const memoryTotal = mem("MemTotal");
  const memoryFree = mem("MemFree");
  const memoryAvailable = raw.meminfo.has("MemAvailable")
    ? mem("MemAvailable")
    : Math.max(0, memoryTotal - memoryFree);
  const memoryUsed = Math.max(0, memoryTotal - memoryAvailable);
  const swapTotal = mem("SwapTotal");
  const swapFree = mem("SwapFree");
  const swapUsed = Math.max(0, swapTotal - swapFree);

  const sample: MetricSample = {
    hostname: raw.hostname,
    os: raw.os,
    kernel: raw.kernel,
    arch: raw.arch,
    uptimeSeconds: finite(raw.uptimeSeconds),
    cpu: {
      usagePercent: clampPercent(cpuUsage),
      coreCount,
      model: raw.cpuModel,
      ...(raw.temperatureC !== undefined && Number.isFinite(raw.temperatureC)
        ? { temperatureC: finite(raw.temperatureC) }
        : {}),
      breakdown,
      cores: cores.map(clampPercent),
    },
    load: {
      one: finite(raw.load.one),
      five: finite(raw.load.five),
      fifteen: finite(raw.load.fifteen),
    },
    memory: {
      total: finite(memoryTotal),
      used: finite(memoryUsed),
      free: finite(memoryFree),
      available: finite(memoryAvailable),
      buffers: mem("Buffers"),
      cached: mem("Cached"),
      swapTotal: finite(swapTotal),
      swapUsed: finite(swapUsed),
    },
    disks: buildDisks(raw, previous),
    network: {
      defaultInterface: raw.defaultInterface,
      interfaces: buildInterfaces(raw, previous),
    },
    protocols: raw.protocols,
    gpus: raw.gpus,
    processes: raw.processes,
    timestamp,
    source: "builtin",
  };
  return sample;
}

/* -------------------------------------------------------------------------- */
/* Custom metrics (T10d M7)                                                    */
/* -------------------------------------------------------------------------- */

export const CUSTOM_METRIC_MAX_BYTES = 256;

function capBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  return buf.subarray(0, maxBytes).toString("utf8");
}

function customState(
  value: number,
  def: CustomMetricDefinition,
): CustomMetricValue["state"] {
  if (def.criticalThreshold !== undefined && value >= def.criticalThreshold) {
    return "critical";
  }
  if (def.warnThreshold !== undefined && value >= def.warnThreshold) return "warn";
  return "ok";
}

/**
 * Parse one custom-metric section's text. Value extraction:
 * - JSON object with a numeric `value` (optional `label`/`unit` overrides),
 * - otherwise the first number in the output,
 * - otherwise "no value" with a reason. A timeout marker always wins.
 * Output is capped at 256 bytes before parsing (the collector caps too).
 */
export function parseCustomMetricOutput(
  def: CustomMetricDefinition,
  rawText: string,
): CustomMetricValue {
  const text = capBytes(rawText, CUSTOM_METRIC_MAX_BYTES);
  const base = { metric: def.label, label: def.label, unit: def.unit };
  if (text.includes(CUSTOM_TIMEOUT_MARKER)) {
    return { ...base, value: null, state: "unknown", reason: "timed out" };
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return { ...base, value: null, state: "unknown", reason: "no output" };
  }
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (typeof parsed === "object" && parsed !== null) {
        const rec = parsed as Record<string, unknown>;
        if (typeof rec.value === "number" && Number.isFinite(rec.value)) {
          return {
            metric: def.label,
            label: typeof rec.label === "string" && rec.label ? rec.label : def.label,
            unit: typeof rec.unit === "string" ? rec.unit.slice(0, 12) : def.unit,
            value: rec.value,
            state: customState(rec.value, def),
          };
        }
      }
    } catch {
      // Fall through to the plain-number extraction below.
    }
  }
  const match = trimmed.match(/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/);
  if (!match) {
    return { ...base, value: null, state: "unknown", reason: "no number in output" };
  }
  const value = Number(match[0]);
  if (!Number.isFinite(value)) {
    return { ...base, value: null, state: "unknown", reason: "no number in output" };
  }
  return { ...base, value, state: customState(value, def) };
}

/** Parse all `custom-<i>` sections from a collector output, in definition order. */
export function parseCustomMetrics(
  text: string,
  definitions: readonly CustomMetricDefinition[],
): CustomMetricValue[] {
  if (definitions.length === 0) return [];
  const sections = splitSections(text);
  return definitions.map((def, i) =>
    parseCustomMetricOutput(def, sectionLines(sections, `custom-${i}`).join("\n")),
  );
}
