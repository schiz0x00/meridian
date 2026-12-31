import { describe, expect, it } from "vitest";
import {
  CUSTOM_TIMEOUT_MARKER,
  buildCollectorCommand,
} from "../../src/main/metrics/collector";
import {
  parseCustomMetricOutput,
  parseCustomMetrics,
} from "../../src/main/metrics/parser";
import type { CustomMetricDefinition } from "../../src/shared/types";

const def: CustomMetricDefinition = {
  label: "Queue depth",
  command: "echo 42",
  unit: "jobs",
  warnThreshold: 10,
  criticalThreshold: 100,
};

describe("parseCustomMetricOutput (T10d M7)", () => {
  it("plain number, with threshold states", () => {
    expect(parseCustomMetricOutput(def, "42\n")).toMatchObject({
      value: 42,
      state: "warn",
      unit: "jobs",
    });
    expect(parseCustomMetricOutput(def, "5")).toMatchObject({ value: 5, state: "ok" });
    expect(parseCustomMetricOutput(def, "250")).toMatchObject({
      value: 250,
      state: "critical",
    });
    expect(parseCustomMetricOutput(def, "load is 7.5 now")).toMatchObject({
      value: 7.5,
    });
  });

  it("JSON form with value/label/unit", () => {
    const parsed = parseCustomMetricOutput(def, '{"value":1.5,"unit":"ms"}');
    expect(parsed).toMatchObject({ value: 1.5, unit: "ms", label: "Queue depth" });
    const labelled = parseCustomMetricOutput(
      def,
      '{"value":3,"label":"Latency","unit":"ms"}',
    );
    expect(labelled).toMatchObject({ value: 3, label: "Latency", unit: "ms" });
  });

  it("garbage and empty output give no value with a reason", () => {
    expect(parseCustomMetricOutput(def, "not-a-number")).toMatchObject({
      value: null,
      state: "unknown",
      reason: "no number in output",
    });
    expect(parseCustomMetricOutput(def, "  ")).toMatchObject({
      value: null,
      state: "unknown",
      reason: "no output",
    });
  });

  it("timeout marker wins over partial output", () => {
    const parsed = parseCustomMetricOutput(def, `partial\n${CUSTOM_TIMEOUT_MARKER}\n`);
    expect(parsed).toMatchObject({
      value: null,
      state: "unknown",
      reason: "timed out",
    });
  });

  it("oversized output is capped at 256 bytes before parsing", () => {
    // Number starts after the cap: not seen.
    const far = parseCustomMetricOutput(def, `${"x".repeat(300)} 42`);
    expect(far.value).toBeNull();
    // Number inside the cap survives.
    const near = parseCustomMetricOutput(def, `42 ${"x".repeat(500)}`);
    expect(near.value).toBe(42);
  });
});

describe("parseCustomMetricOutput configured label", () => {
  it.each([
    ["plain output", "42"],
    ["a JSON label override", '{"value":1,"label":"Other"}'],
    ["a timeout", `${CUSTOM_TIMEOUT_MARKER}\n`],
    ["no output", ""],
    ["no number", "none"],
  ])("keeps the configured label with %s", (_name, output) => {
    expect(parseCustomMetricOutput(def, output).metric).toBe(def.label);
  });
});

describe("parseCustomMetrics sections", () => {
  it("reads custom-<i> sections in definition order, others untouched", () => {
    const text = [
      "@@hostname",
      "web-1",
      "@@custom-0",
      "42",
      "@@custom-1",
      '{"value":1.5,"unit":"ms"}',
      "@@custom-2",
      CUSTOM_TIMEOUT_MARKER,
      "@@end",
      "",
    ].join("\n");
    const defs: CustomMetricDefinition[] = [
      def,
      { ...def, label: "Latency" },
      { ...def, label: "Slow" },
    ];
    const values = parseCustomMetrics(text, defs);
    expect(values.map((v) => v.value)).toEqual([42, 1.5, null]);
    expect(values[2]?.reason).toBe("timed out");
  });

  it("missing section is no-output unknown, not a crash", () => {
    const values = parseCustomMetrics("@@end\n", [def]);
    expect(values).toHaveLength(1);
    expect(values[0]).toMatchObject({ value: null, reason: "no output" });
  });
});

describe("buildCollectorCommand with custom metrics", () => {
  it("appends delimited sections with timeout + 256-byte cap, same exec", () => {
    const command = buildCollectorCommand(false, ["echo 42", "sleep 5"]);
    expect(command).toContain("sec custom-0");
    expect(command).toContain("sec custom-1");
    expect(command).toContain("timeout 2");
    expect(command).toContain("head -c 256");
    expect(command).toContain("echo 42");
    expect(command).toContain(CUSTOM_TIMEOUT_MARKER);
  });

  it("no custom metrics keeps the plain collector command", () => {
    const plain = buildCollectorCommand(false, []);
    expect(plain).not.toContain("custom-");
  });
});
