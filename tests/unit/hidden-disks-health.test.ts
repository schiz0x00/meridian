import { describe, expect, it } from "vitest";
import {
  assessHealth,
  isHiddenDisk,
  withoutHiddenDisks,
} from "../../src/shared/metrics";
import type { MetricSample } from "../../src/shared/types";

function sampleWithDisks(
  disks: Array<{ mount: string; device: string; usagePercent: number }>,
): MetricSample {
  return {
    cpu: { usagePercent: 5, coreCount: 4 },
    memory: { total: 100, used: 10 },
    load: { one: 0.1, five: 0.1, fifteen: 0.1 },
    disks,
  } as unknown as MetricSample;
}

describe("hidden disks", () => {
  const sample = sampleWithDisks([
    { mount: "/", device: "/dev/root", usagePercent: 40 },
    { mount: "/boot/efi", device: "/dev/nvme0n1p1", usagePercent: 99 },
  ]);

  it("matches by mount point or device", () => {
    expect(isHiddenDisk(sample.disks[1]!, ["/boot/efi"])).toBe(true);
    expect(isHiddenDisk(sample.disks[1]!, ["/dev/nvme0n1p1"])).toBe(true);
    expect(isHiddenDisk(sample.disks[0]!, ["/boot/efi"])).toBe(false);
    expect(isHiddenDisk(sample.disks[0]!, [])).toBe(false);
  });

  it("removes hidden disks from the sample and leaves it untouched otherwise", () => {
    expect(withoutHiddenDisks(sample, ["/boot/efi"]).disks.map((d) => d.mount)).toEqual(
      ["/"],
    );
    expect(withoutHiddenDisks(sample, [])).toBe(sample);
    expect(withoutHiddenDisks(sample, ["/not-there"])).toBe(sample);
  });

  it("a full hidden disk does not make the server critical", () => {
    expect(assessHealth({ sample, status: "online" }).state).toBe("critical");
    expect(
      assessHealth({ sample, status: "online", hiddenDisks: ["/boot/efi"] }).state,
    ).toBe("nominal");
  });
});
