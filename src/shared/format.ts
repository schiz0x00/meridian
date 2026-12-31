const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;

/** Format a byte count with binary units and at most `decimals` fractional digits. */
export function formatBytes(bytes: number, decimals = 1): string {
  if (!Number.isFinite(bytes)) return "—";
  const sign = bytes < 0 ? "-" : "";
  const absolute = Math.abs(bytes);
  const places = Math.max(0, Math.min(4, decimals));

  // Pick the unit from the rounded value, so 1023.999 KB reads as 1 MB, not 1024 KB.
  let value = absolute;
  let unit = 0;
  let shown = String(Math.round(value));
  while (Number(shown) >= 1024 && unit < BYTE_UNITS.length - 1) {
    value /= 1024;
    unit += 1;
    shown = value.toFixed(places);
  }

  return `${sign}${shown.replace(/\.0+$/, "")} ${BYTE_UNITS[unit]}`;
}

/** Format a throughput value, e.g. `1.4 MB/s`. */
export function formatRate(bytesPerSecond: number, decimals = 1): string {
  if (!Number.isFinite(bytesPerSecond)) return "—";
  return `${formatBytes(bytesPerSecond, decimals)}/s`;
}

/** Format a duration in seconds as a compact, human-readable span. */
export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  const total = Math.floor(seconds);
  if (total < 60) return `${total}s`;

  const days = Math.floor(total / 86_400);
  const hours = Math.floor((total % 86_400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;

  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return secs > 0 ? `${minutes}m ${secs}s` : `${minutes}m`;
}

/** Format an uptime in seconds. Same shape as duration, with an em dash for unknown values. */
export function formatUptime(seconds: number): string {
  return formatDuration(seconds);
}

/** Format a percentage value, e.g. `42%`. */
export function formatPercent(value: number, decimals = 0): string {
  if (!Number.isFinite(value)) return "—";
  return `${value.toFixed(Math.max(0, Math.min(4, decimals)))}%`;
}

function toTimestamp(value: Date | string | number): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  return new Date(value).getTime();
}

/** Human relative time such as `just now`, `4 min ago`, `3 h ago`, `2 d ago`. */
export function relativeTime(
  value: Date | string | number,
  now: number = Date.now(),
): string {
  const timestamp = toTimestamp(value);
  if (!Number.isFinite(timestamp)) return "—";
  const diff = now - timestamp;
  if (!Number.isFinite(diff)) return "—";

  if (diff < 0) {
    const future = Math.abs(diff);
    if (future < 45_000) return "in a moment";
    if (future < HOUR) return `in ${Math.max(1, Math.round(future / MINUTE))} min`;
    if (future < DAY) return `in ${Math.max(1, Math.round(future / HOUR))} h`;
    return `in ${Math.max(1, Math.round(future / DAY))} d`;
  }

  if (diff < 45_000) return "just now";
  if (diff < HOUR) return `${Math.max(1, Math.round(diff / MINUTE))} min ago`;
  if (diff < DAY) return `${Math.max(1, Math.round(diff / HOUR))} h ago`;
  if (diff < WEEK) return `${Math.max(1, Math.round(diff / DAY))} d ago`;
  return formatDateTime(timestamp);
}

/** Locale-aware date/time formatting used in tables and detail views. */
export function formatDateTime(
  value: Date | string | number,
  locale: string = "en-US",
): string {
  const timestamp = toTimestamp(value);
  if (!Number.isFinite(timestamp)) return "—";
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(timestamp));
}

/** Clamp a number into an inclusive range. */
export function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return Math.min(max, Math.max(min, value));
}
