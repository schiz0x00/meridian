import { describe, expect, it } from "vitest";
import {
  fuzzyMatch,
  fuzzyFilter,
  highlightSegments,
} from "../../src/renderer/src/lib/fuzzy";

describe("fuzzyMatch", () => {
  it("empty query matches everything", () => {
    expect(fuzzyMatch("", "anything").match).toBe(true);
    expect(fuzzyMatch("  ", "anything").match).toBe(true);
  });

  it("subsequence matching", () => {
    expect(fuzzyMatch("stg", "Settings").match).toBe(true); // s-t-g subsequence? s..t..g
    expect(fuzzyMatch("xyz", "Settings").match).toBe(false);
  });

  it("case insensitive", () => {
    expect(fuzzyMatch("SETTINGS", "settings").match).toBe(true);
    expect(fuzzyMatch("settings", "SETTINGS").match).toBe(true);
  });

  it("substring ranks higher than scattered", () => {
    const sub = fuzzyMatch("ser", "Servers").score;
    const scat = fuzzyMatch("srv", "Servers").score;
    expect(sub).toBeGreaterThan(scat);
  });

  it("prefix match ranks highest", () => {
    const prefix = fuzzyMatch("ser", "Servers").score;
    const middle = fuzzyMatch("ser", "my-servers").score;
    expect(prefix).toBeGreaterThan(middle);
  });

  it("returns matched indices", () => {
    const m = fuzzyMatch("st", "Settings");
    expect(m.indices.length).toBe(2);
    expect(m.match).toBe(true);
  });

  it("no match returns indices []", () => {
    expect(fuzzyMatch("zzz", "abc").indices).toEqual([]);
    expect(fuzzyMatch("zzz", "abc").match).toBe(false);
  });
});

describe("fuzzyFilter", () => {
  const items = ["Overview", "Servers", "Settings", "Alerts", "Terminal"];
  it("filters and ranks", () => {
    const res = fuzzyFilter("ser", items, (x) => x);
    expect(res[0]?.item).toBe("Servers");
    expect(res.every((r) => r.match.match)).toBe(true);
  });
  it("empty query returns all", () => {
    expect(fuzzyFilter("", items, (x) => x).length).toBe(items.length);
  });
});

describe("highlightSegments", () => {
  it("splits matched/unmatched", () => {
    const segs = highlightSegments("Settings", [0, 1]);
    expect(segs[0]).toEqual({ text: "Se", match: true });
    expect(segs[1]?.match).toBe(false);
  });
  it("no indices -> single unmatched", () => {
    expect(highlightSegments("abc", [])).toEqual([{ text: "abc", match: false }]);
  });
});
