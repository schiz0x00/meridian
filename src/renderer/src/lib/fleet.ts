import type {
  DiskStats,
  Group,
  HealthState,
  MetricHistoryPoint,
  MetricSample,
  ServerRuntimeSnapshot,
  ServerSnapshot,
} from "@shared/types";

/* -------------------------------------------------------------------------- */
/* Pure fleet helpers (unit-tested)                                            */
/* -------------------------------------------------------------------------- */

export type FleetSortKey = "name" | "health" | "cpu" | "memory";
export type HistoryRange = "5m" | "15m" | "1h" | "all";

export const HISTORY_RANGES: { id: HistoryRange; label: string; ms: number | null }[] =
  [
    { id: "5m", label: "5m", ms: 5 * 60_000 },
    { id: "15m", label: "15m", ms: 15 * 60_000 },
    { id: "1h", label: "1h", ms: 60 * 60_000 },
    { id: "all", label: "All", ms: null },
  ];

export function memoryPercent(sample: MetricSample): number {
  return sample.memory.total > 0 ? (sample.memory.used / sample.memory.total) * 100 : 0;
}

/** Disks excluded by a server's `hiddenDisks` (matched by mount, then device). */
export function isDiskHidden(disk: DiskStats, hiddenDisks?: string[]): boolean {
  if (!hiddenDisks || hiddenDisks.length === 0) return false;
  return hiddenDisks.includes(disk.mount) || hiddenDisks.includes(disk.device);
}

export function visibleDisks(
  sample: MetricSample,
  hiddenDisks?: string[],
): DiskStats[] {
  return sample.disks.filter((d) => !isDiskHidden(d, hiddenDisks));
}

export function hiddenDiskCount(sample: MetricSample, hiddenDisks?: string[]): number {
  return sample.disks.filter((d) => isDiskHidden(d, hiddenDisks)).length;
}

export function worstDiskPercent(sample: MetricSample, hiddenDisks?: string[]): number {
  let worst = 0;
  for (const d of visibleDisks(sample, hiddenDisks)) {
    if (Number.isFinite(d.usagePercent)) worst = Math.max(worst, d.usagePercent);
  }
  return worst;
}

export function worstDisk(
  sample: MetricSample,
  hiddenDisks?: string[],
): DiskStats | null {
  let best: DiskStats | null = null;
  for (const d of visibleDisks(sample, hiddenDisks)) {
    if (!best || d.usagePercent > best.usagePercent) best = d;
  }
  return best;
}

/**
 * Rx/tx rates. With a configured `defaultInterface` present in the sample
 * only that interface counts; otherwise the summed non-loopback behaviour.
 */
export function networkRates(
  sample: MetricSample,
  defaultInterface?: string,
): { rx: number; tx: number } {
  if (defaultInterface) {
    const iface = sample.network.interfaces.find((i) => i.name === defaultInterface);
    if (iface) return { rx: iface.rxBytesPerSecond, tx: iface.txBytesPerSecond };
  }
  let rx = 0;
  let tx = 0;
  for (const iface of sample.network.interfaces) {
    if (iface.name === "lo" || iface.name === "lo0") continue;
    rx += iface.rxBytesPerSecond;
    tx += iface.txBytesPerSecond;
  }
  return { rx, tx };
}

/** Interface names offered for `defaultInterface` selection ("Automatic" first). */
export function interfaceChoices(sample: MetricSample | null): string[] {
  if (!sample) return [];
  return sample.network.interfaces.map((i) => i.name);
}

/* -------------------------------------------------------------------------- */
/* Load rings (B5) / task summary (F4) / GPU processes (F5)                    */
/* Pure helpers, unit-tested.                                                  */
/* -------------------------------------------------------------------------- */

export interface LoadRingFractions {
  one: number;
  five: number;
  fifteen: number;
}

/** Load relative to core count, each capped at 1 (100%). */
export function loadRingFractions(
  load: { one: number; five: number; fifteen: number },
  coreCount: number,
): LoadRingFractions {
  const cores = coreCount > 0 && Number.isFinite(coreCount) ? coreCount : 1;
  const frac = (v: number): number =>
    Number.isFinite(v) ? Math.max(0, Math.min(1, v / cores)) : 0;
  return { one: frac(load.one), five: frac(load.five), fifteen: frac(load.fifteen) };
}

export interface TaskStateSummary {
  total: number;
  running: number;
  sleeping: number;
  stopped: number;
  zombie: number;
}

/** `top`-style task counts from a sample's process states (ps STAT first char). */
export function taskStateSummary(processes: { state: string }[]): TaskStateSummary {
  const summary: TaskStateSummary = {
    total: processes.length,
    running: 0,
    sleeping: 0,
    stopped: 0,
    zombie: 0,
  };
  for (const p of processes) {
    const first = (p.state.trim().charAt(0) || "S").toUpperCase();
    if (first === "R") summary.running += 1;
    else if (first === "Z") summary.zombie += 1;
    else if (first === "T" || first === "t") summary.stopped += 1;
    else summary.sleeping += 1;
  }
  return summary;
}

export interface FlatGpuProcess {
  pid: number;
  name: string;
  memoryUsed: number;
  gpuIndex: number;
  gpuName: string;
}

export function gpuProcesses(sample: MetricSample): FlatGpuProcess[] {
  const out: FlatGpuProcess[] = [];
  for (const gpu of sample.gpus) {
    for (const p of gpu.processes) {
      out.push({
        pid: p.pid,
        name: p.name,
        memoryUsed: p.memoryUsed,
        gpuIndex: gpu.index,
        gpuName: gpu.name,
      });
    }
  }
  return out.sort((a, b) => b.memoryUsed - a.memoryUsed || a.pid - b.pid);
}

/* -------------------------------------------------------------------------- */
/* Session-remembered fleet filters (per page, module memory)                  */
/* -------------------------------------------------------------------------- */

export interface RememberedFleetFilters {
  query: string;
  groupIds: string[];
  tags: string[];
  status: string;
  sort: string;
}

export const EMPTY_FLEET_FILTERS: RememberedFleetFilters = {
  query: "",
  groupIds: [],
  tags: [],
  status: "all",
  sort: "",
};

const rememberedByPage = new Map<string, RememberedFleetFilters>();

export function recallFleetFilters(page: string): RememberedFleetFilters {
  const found = rememberedByPage.get(page);
  return found
    ? { ...found, groupIds: [...found.groupIds], tags: [...found.tags] }
    : { ...EMPTY_FLEET_FILTERS, groupIds: [], tags: [] };
}

export function rememberFleetFilters(
  page: string,
  filters: RememberedFleetFilters,
): void {
  rememberedByPage.set(page, {
    ...filters,
    groupIds: [...filters.groupIds],
    tags: [...filters.tags],
  });
}

export interface FleetSummary {
  total: number;
  onlineCount: number;
  offlineCount: number;
  connectingCount: number;
  errorCount: number;
  byHealth: Record<HealthState, number>;
  avgCpu: number | null;
  avgMemory: number | null;
  totalRx: number;
  totalTx: number;
}

export function summarizeFleet(runtimes: ServerRuntimeSnapshot[]): FleetSummary {
  const byHealth: Record<HealthState, number> = {
    nominal: 0,
    strained: 0,
    critical: 0,
    offline: 0,
    connecting: 0,
    error: 0,
  };
  let cpuSum = 0;
  let memSum = 0;
  let sampled = 0;
  let totalRx = 0;
  let totalTx = 0;
  let onlineCount = 0;
  for (const r of runtimes) {
    byHealth[r.health.state] += 1;
    if (r.status === "online") onlineCount += 1;
    const s = r.lastSample;
    if (s && r.status === "online") {
      sampled += 1;
      cpuSum += s.cpu.usagePercent;
      memSum += memoryPercent(s);
      const rates = networkRates(s);
      totalRx += rates.rx;
      totalTx += rates.tx;
    }
  }
  return {
    total: runtimes.length,
    onlineCount,
    offlineCount: byHealth.offline,
    connectingCount: byHealth.connecting,
    errorCount: byHealth.error,
    byHealth,
    avgCpu: sampled > 0 ? cpuSum / sampled : null,
    avgMemory: sampled > 0 ? memSum / sampled : null,
    totalRx,
    totalTx,
  };
}

export interface FleetPulsePoint {
  t: number;
  cpu: number;
}

/** Average CPU per time bucket across servers. */
/**
 * Fleet-average CPU per time bucket. Only servers that actually have
 * samples contribute: each server is averaged within a bucket first,
 * then buckets are averaged across the contributing servers, so a
 * never-connected (empty-history) server neither dilutes the average
 * nor suppresses the series, and a server with many samples in a
 * bucket does not outweigh one with few.
 */
export function fleetPulseSeries(
  historyById: Record<string, MetricHistoryPoint[]>,
  bucketMs = 30_000,
): FleetPulsePoint[] {
  const buckets = new Map<number, { sum: number; count: number }>();
  for (const points of Object.values(historyById)) {
    if (!points || points.length === 0) continue;
    const perServer = new Map<number, { sum: number; count: number }>();
    for (const p of points) {
      if (!Number.isFinite(p.t) || !Number.isFinite(p.cpu)) continue;
      const t = Math.floor(p.t / bucketMs) * bucketMs;
      const b = perServer.get(t) ?? { sum: 0, count: 0 };
      b.sum += p.cpu;
      b.count += 1;
      perServer.set(t, b);
    }
    for (const [t, b] of perServer) {
      if (b.count === 0) continue;
      const bucket = buckets.get(t) ?? { sum: 0, count: 0 };
      bucket.sum += b.sum / b.count;
      bucket.count += 1;
      buckets.set(t, bucket);
    }
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, b]) => ({ t, cpu: b.count > 0 ? b.sum / b.count : 0 }));
}

/** Health ordering for the default sort: healthy online first, then
 * connecting, offline and error last. Within the online group the most
 * severe health sorts first. */
function healthRank(runtime: ServerRuntimeSnapshot | undefined): number {
  if (!runtime) return 6;
  const state = runtime.health.state;
  if (runtime.status === "online") {
    if (state === "critical") return 0;
    if (state === "strained") return 1;
    return 2; // nominal
  }
  if (state === "connecting" || runtime.status === "connecting") return 3;
  if (state === "offline" || runtime.status === "offline") return 4;
  if (state === "error" || runtime.status === "error") return 5;
  return 6;
}

export function sortServers(
  servers: ServerSnapshot[],
  runtimeById: Record<string, ServerRuntimeSnapshot | undefined>,
  sortKey: FleetSortKey,
): ServerSnapshot[] {
  const byName = (a: ServerSnapshot, b: ServerSnapshot): number =>
    a.name.localeCompare(b.name);
  return [...servers].sort((a, b) => {
    if (sortKey === "name") return byName(a, b);
    if (sortKey === "health") {
      const diff = healthRank(runtimeById[a.id]) - healthRank(runtimeById[b.id]);
      return diff !== 0 ? diff : byName(a, b);
    }
    const av =
      sortKey === "cpu"
        ? (runtimeById[a.id]?.lastSample?.cpu.usagePercent ?? null)
        : (() => {
            const s = runtimeById[a.id]?.lastSample;
            return s ? memoryPercent(s) : null;
          })();
    const bv =
      sortKey === "cpu"
        ? (runtimeById[b.id]?.lastSample?.cpu.usagePercent ?? null)
        : (() => {
            const s = runtimeById[b.id]?.lastSample;
            return s ? memoryPercent(s) : null;
          })();
    if (av === null && bv === null) return byName(a, b);
    if (av === null) return 1;
    if (bv === null) return -1;
    return bv - av || byName(a, b);
  });
}

export interface FleetFilter {
  query?: string;
  /** group ids; server passes when it belongs to any selected group */
  groupIds?: string[];
  /** tags; server must carry every selected tag */
  tags?: string[];
  /** "all" or a health state / status to match */
  status?: string;
}

export function filterServers(
  servers: ServerSnapshot[],
  runtimeById: Record<string, ServerRuntimeSnapshot | undefined>,
  _groups: Group[],
  filter: FleetFilter,
): ServerSnapshot[] {
  const q = (filter.query ?? "").trim().toLowerCase();
  return servers.filter((s) => {
    if (q) {
      const runtime = runtimeById[s.id];
      const hay =
        `${s.name} ${s.host} ${s.username} ${s.tags.join(" ")} ${runtime?.lastSample?.hostname ?? ""} ${runtime?.lastSample?.os ?? ""}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (filter.groupIds && filter.groupIds.length > 0) {
      if (!filter.groupIds.some((g) => s.groupIds.includes(g))) return false;
    }
    if (filter.tags && filter.tags.length > 0) {
      if (!filter.tags.every((t) => s.tags.includes(t))) return false;
    }
    if (filter.status && filter.status !== "all") {
      const runtime = runtimeById[s.id];
      const matchesHealth = runtime?.health.state === filter.status;
      const matchesStatus = runtime?.status === filter.status;
      if (!matchesHealth && !matchesStatus) return false;
    }
    return true;
  });
}

/**
 * Slice history to a range. Reference time defaults to the newest point so
 * charts stay meaningful; pass `now` for wall-clock semantics in tests/live.
 */
export function sliceHistoryByRange(
  points: MetricHistoryPoint[],
  range: HistoryRange,
  now?: number,
): MetricHistoryPoint[] {
  const def = HISTORY_RANGES.find((r) => r.id === range);
  if (!def || def.ms === null) return [...points];
  const last = points.length > 0 ? points[points.length - 1]!.t : now;
  const ref = now ?? last;
  if (ref === undefined) return [...points];
  const cutoff = ref - def.ms;
  return points.filter((p) => p.t >= cutoff);
}

/** Append a point de-duplicated by `t`, sorted, capped to the newest `cap`. */
export function appendHistoryPoint(
  points: MetricHistoryPoint[],
  point: MetricHistoryPoint,
  cap: number,
): MetricHistoryPoint[] {
  const existing = points.find((p) => p.t === point.t);
  if (existing) return points;
  const next = [...points, point].sort((a, b) => a.t - b.t);
  return cap > 0 && next.length > cap ? next.slice(next.length - cap) : next;
}

/** Merge two histories de-duplicated by `t` (incoming wins), sorted, capped. */
export function mergeHistory(
  existing: MetricHistoryPoint[],
  incoming: MetricHistoryPoint[],
  cap: number,
): MetricHistoryPoint[] {
  const byT = new Map<number, MetricHistoryPoint>();
  for (const p of existing) byT.set(p.t, p);
  for (const p of incoming) byT.set(p.t, p);
  const next = [...byT.values()].sort((a, b) => a.t - b.t);
  return cap > 0 && next.length > cap ? next.slice(next.length - cap) : next;
}

/** IOPS: integer when >= 10, one decimal below that (never a long float). */
export function formatIops(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return value >= 10 ? String(Math.round(value)) : value.toFixed(1).replace(/\.0$/, "");
}

/** Temperature: one decimal, trailing ".0" dropped; em dash when unknown. */
export function formatTemperature(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "—";
  return `${value.toFixed(1).replace(/\.0$/, "")} °C`;
}

/** Integer counter with grouping separators. */
export function formatCount(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return Math.round(value).toLocaleString("en-US");
}

export const HOST_KEY_OR_AUTH_CODES = [
  "HOST_KEY_UNKNOWN",
  "HOST_KEY_MISMATCH",
  "AUTH_FAILED",
] as const;

export function isHostKeyOrAuthError(code: string | undefined): boolean {
  return (
    code !== undefined && (HOST_KEY_OR_AUTH_CODES as readonly string[]).includes(code)
  );
}
