import type { MetricHistoryPoint, MetricSample } from "../../shared/types";

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}

function nonNegative(value: number): number {
  if (!Number.isFinite(value) || value < 0) return 0;
  return value;
}

/** Derive a compact history point from a full sample. */
export function historyPointFromSample(sample: MetricSample): MetricHistoryPoint {
  const memoryPercent =
    sample.memory.total > 0
      ? clampPercent((sample.memory.used / sample.memory.total) * 100)
      : 0;
  let disk = 0;
  let diskRead = 0;
  let diskWrite = 0;
  for (const entry of sample.disks) {
    disk = Math.max(disk, clampPercent(entry.usagePercent));
    diskRead += nonNegative(entry.readBytesPerSecond);
    diskWrite += nonNegative(entry.writeBytesPerSecond);
  }
  let netRx = 0;
  let netTx = 0;
  for (const iface of sample.network.interfaces) {
    if (iface.name === "lo") continue;
    netRx += nonNegative(iface.rxBytesPerSecond);
    netTx += nonNegative(iface.txBytesPerSecond);
  }
  const t = Date.parse(sample.timestamp);
  return {
    t: Number.isFinite(t) ? t : Date.now(),
    cpu: clampPercent(sample.cpu.usagePercent),
    memory: finiteOr(memoryPercent, 0),
    disk: finiteOr(disk, 0),
    load1: finiteOr(sample.load.one, 0),
    netRx: finiteOr(nonNegative(netRx), 0),
    netTx: finiteOr(nonNegative(netTx), 0),
    diskRead: finiteOr(nonNegative(diskRead), 0),
    diskWrite: finiteOr(nonNegative(diskWrite), 0),
  };
}

/** Sanitise a point so history never holds NaN/Infinity/negative rates. */
export function sanitizeHistoryPoint(point: MetricHistoryPoint): MetricHistoryPoint {
  return {
    t: Number.isFinite(point.t) ? point.t : Date.now(),
    cpu: clampPercent(point.cpu),
    memory: clampPercent(point.memory),
    disk: clampPercent(point.disk),
    load1: Math.max(0, finiteOr(point.load1, 0)),
    netRx: nonNegative(point.netRx),
    netTx: nonNegative(point.netTx),
    diskRead: nonNegative(point.diskRead),
    diskWrite: nonNegative(point.diskWrite),
  };
}

/** Per-server ring buffer of compact history points (oldest → newest). */
export class MetricHistoryBuffer {
  private points: MetricHistoryPoint[] = [];
  private capacityValue: number;

  constructor(capacity: number) {
    this.capacityValue = normalizeCapacity(capacity);
  }

  get capacity(): number {
    return this.capacityValue;
  }

  get size(): number {
    return this.points.length;
  }

  push(point: MetricHistoryPoint): void {
    this.points.push(sanitizeHistoryPoint(point));
    this.evict();
  }

  /** Append a full sample (converted to a compact point). */
  pushSample(sample: MetricSample): MetricHistoryPoint {
    const point = historyPointFromSample(sample);
    this.push(point);
    return point;
  }

  setCapacity(capacity: number): void {
    this.capacityValue = normalizeCapacity(capacity);
    this.evict();
  }

  clear(): void {
    this.points = [];
  }

  private evict(): void {
    while (this.points.length > this.capacityValue) this.points.shift();
  }

  /** Points oldest → newest (a copy; mutating it does not affect the buffer). */
  getAll(): MetricHistoryPoint[] {
    return this.points.map((p) => ({ ...p }));
  }
}

function normalizeCapacity(capacity: number): number {
  if (!Number.isFinite(capacity)) return 720;
  return Math.max(1, Math.min(10_000, Math.round(capacity)));
}

/** Per-server collection of ring buffers. */
export class MetricsHistory {
  private readonly buffers = new Map<string, MetricHistoryBuffer>();
  private capacityValue: number;

  constructor(capacity: number) {
    this.capacityValue = normalizeCapacity(capacity);
  }

  get capacity(): number {
    return this.capacityValue;
  }

  private bufferFor(serverId: string): MetricHistoryBuffer {
    let buffer = this.buffers.get(serverId);
    if (!buffer) {
      buffer = new MetricHistoryBuffer(this.capacityValue);
      this.buffers.set(serverId, buffer);
    }
    return buffer;
  }

  push(serverId: string, point: MetricHistoryPoint): MetricHistoryPoint {
    const buffer = this.bufferFor(serverId);
    buffer.push(point);
    const all = buffer.getAll();
    return all[all.length - 1] ?? sanitizeHistoryPoint(point);
  }

  pushSample(serverId: string, sample: MetricSample): MetricHistoryPoint {
    return this.bufferFor(serverId).pushSample(sample);
  }

  get(serverId: string): MetricHistoryPoint[] {
    return this.buffers.get(serverId)?.getAll() ?? [];
  }

  clear(serverId: string): void {
    this.buffers.delete(serverId);
  }

  clearAll(): void {
    this.buffers.clear();
  }

  has(serverId: string): boolean {
    return this.buffers.has(serverId);
  }

  /** Resize every buffer (and the default for future servers). */
  setCapacity(capacity: number): void {
    this.capacityValue = normalizeCapacity(capacity);
    for (const buffer of this.buffers.values()) buffer.setCapacity(this.capacityValue);
  }
}
