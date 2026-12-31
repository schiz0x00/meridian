import { describe, expect, it } from "vitest";
import {
  clamp,
  formatBytes,
  formatDateTime,
  formatDuration,
  formatPercent,
  formatRate,
  formatUptime,
  relativeTime,
} from "../../src/shared/format";

describe("formatBytes", () => {
  it("formats sub-kilobyte as bytes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1)).toBe("1 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(999.4)).toBe("999 B");
  });

  it("formats binary units with trimming", () => {
    expect(formatBytes(1024)).toBe("1 KB");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(1024 * 1024)).toBe("1 MB");
    expect(formatBytes(1024 ** 3)).toBe("1 GB");
    expect(formatBytes(1024 ** 4)).toBe("1 TB");
    expect(formatBytes(1024 ** 5)).toBe("1 PB");
    expect(formatBytes(1024 * 1.25, 1)).toBe("1.3 KB");
  });

  it("handles negatives and non-finite", () => {
    expect(formatBytes(-1024)).toBe("-1 KB");
    expect(formatBytes(Number.NaN)).toBe("—");
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe("—");
    expect(formatBytes(Number.NEGATIVE_INFINITY)).toBe("—");
  });

  it("clamps decimals", () => {
    expect(formatBytes(1024, 0)).toBe("1 KB");
    expect(formatBytes(1024 + 100, 0)).toBe("1 KB");
    expect(formatBytes(1536, 4)).toBe("1.5000 KB");
    expect(formatBytes(1536, 1)).toBe("1.5 KB");
  });

  it("moves up a unit when rounding reaches 1024", () => {
    expect(formatBytes(1023.7)).toBe("1 KB");
    expect(formatBytes(1048575)).toBe("1 MB");
    expect(formatBytes(1048575, 0)).toBe("1 MB");
    expect(formatBytes(1024 ** 3 - 1)).toBe("1 GB");
    expect(formatBytes(-1048575)).toBe("-1 MB");
  });

  it("stays in the unit when rounding stops short of 1024", () => {
    expect(formatBytes(1048524)).toBe("1023.9 KB");
    expect(formatBytes(1048575, 4)).toBe("1023.9990 KB");
  });

  it("has no unit above PB", () => {
    expect(formatBytes(1024 ** 6)).toBe("1024 PB");
  });
});

describe("formatRate", () => {
  it("appends /s", () => {
    expect(formatRate(0)).toBe("0 B/s");
    expect(formatRate(1024)).toBe("1 KB/s");
    expect(formatRate(Number.NaN)).toBe("—");
  });

  it("moves up a unit when rounding reaches 1024", () => {
    expect(formatRate(1048575)).toBe("1 MB/s");
  });
});

describe("formatDuration / formatUptime", () => {
  it("formats compact spans", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(5)).toBe("5s");
    expect(formatDuration(59)).toBe("59s");
    expect(formatDuration(60)).toBe("1m");
    expect(formatDuration(90)).toBe("1m 30s");
    expect(formatDuration(3600)).toBe("1h");
    expect(formatDuration(3660)).toBe("1h 1m");
    expect(formatDuration(86400)).toBe("1d");
    expect(formatDuration(90000)).toBe("1d 1h");
  });

  it("rejects negative and non-finite", () => {
    expect(formatDuration(-1)).toBe("—");
    expect(formatDuration(Number.NaN)).toBe("—");
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("—");
  });

  it("floors fractional seconds", () => {
    expect(formatDuration(59.9)).toBe("59s");
    expect(formatDuration(60.5)).toBe("1m");
  });

  it("formatUptime mirrors duration", () => {
    expect(formatUptime(120)).toBe("2m");
  });
});

describe("formatPercent", () => {
  it("formats with decimals", () => {
    expect(formatPercent(42)).toBe("42%");
    expect(formatPercent(42.567, 1)).toBe("42.6%");
    expect(formatPercent(0)).toBe("0%");
    expect(formatPercent(100)).toBe("100%");
    expect(formatPercent(Number.NaN)).toBe("—");
    expect(formatPercent(Number.POSITIVE_INFINITY)).toBe("—");
  });
});

describe("relativeTime", () => {
  const now = new Date("2026-11-28T12:00:00Z").getTime();

  it("just now within 45s", () => {
    expect(relativeTime(now, now)).toBe("just now");
    expect(relativeTime(now - 10_000, now)).toBe("just now");
    expect(relativeTime(now - 44_000, now)).toBe("just now");
  });

  it("minutes ago", () => {
    expect(relativeTime(now - 60_000, now)).toBe("1 min ago");
    expect(relativeTime(now - 5 * 60_000, now)).toBe("5 min ago");
  });

  it("hours ago", () => {
    expect(relativeTime(now - 60 * 60_000, now)).toBe("1 h ago");
    expect(relativeTime(now - 3 * 60 * 60_000, now)).toBe("3 h ago");
  });

  it("days ago within a week", () => {
    expect(relativeTime(now - 24 * 60 * 60_000, now)).toBe("1 d ago");
    expect(relativeTime(now - 3 * 24 * 60 * 60_000, now)).toBe("3 d ago");
  });

  it("falls back to a date after a week", () => {
    const result = relativeTime(now - 30 * 24 * 60 * 60_000, now);
    expect(result).not.toContain("ago");
    expect(result.length).toBeGreaterThan(0);
  });

  it("handles future timestamps", () => {
    expect(relativeTime(now + 10_000, now)).toBe("in a moment");
    expect(relativeTime(now + 5 * 60_000, now)).toBe("in 5 min");
    expect(relativeTime(now + 2 * 60 * 60_000, now)).toBe("in 2 h");
  });

  it("accepts Date, ISO string, and number", () => {
    expect(relativeTime(new Date(now - 60_000), now)).toBe("1 min ago");
    expect(relativeTime(new Date(now - 60_000).toISOString(), now)).toBe("1 min ago");
    expect(relativeTime(now - 60_000, now)).toBe("1 min ago");
  });

  it("returns em dash for invalid input", () => {
    expect(relativeTime("not a date", now)).toBe("—");
    expect(relativeTime(Number.NaN, now)).toBe("—");
  });
});

describe("formatDateTime", () => {
  it("formats a readable timestamp", () => {
    const result = formatDateTime(new Date("2026-11-28T12:00:00Z").getTime(), "en-US");
    expect(result).toContain("2026");
  });
  it("returns em dash for invalid", () => {
    expect(formatDateTime(Number.NaN)).toBe("—");
  });
});

describe("clamp", () => {
  it("clamps into inclusive range", () => {
    expect(clamp(5, 0, 10)).toBe(5);
    expect(clamp(-1, 0, 10)).toBe(0);
    expect(clamp(11, 0, 10)).toBe(10);
    expect(clamp(Number.NaN, 1, 2)).toBe(1);
  });
});
