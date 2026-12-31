import { describe, expect, it } from "vitest";
import type { AlertEvent, AlertRule } from "../../src/shared/types";
import {
  METRIC_OPTIONS,
  alertRuleFormFromRule,
  buildAlertRuleInput,
  createDefaultAlertRuleForm,
  customMetricScope,
  duplicateRuleInput,
  formatValueVsThreshold,
  ruleToInput,
  summarizeRule,
  toAlertRuleInput,
  validateAlertRuleForm,
} from "../../src/renderer/src/lib/alerts";
import type { AlertRuleFormState } from "../../src/renderer/src/lib/alerts";

const context = { servers: [], groups: [] };

const rule: AlertRule = {
  id: "r1",
  name: "Backlog",
  metric: "custom",
  customMetricLabel: "Queue depth",
  operator: "gt",
  threshold: 1000,
  durationSeconds: 60,
  scope: "all",
  severity: "warning",
  cooldownSeconds: 300,
  enabled: true,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
};

function form(patch: Partial<AlertRuleFormState> = {}): AlertRuleFormState {
  return { ...alertRuleFormFromRule(rule), ...patch };
}

function host(id: string, groupIds: string[], ...metrics: [string, string][]) {
  return {
    id,
    groupIds,
    customMetrics: metrics.map(([label, unit]) => ({ label, unit })),
  };
}

const hosts = [
  host("a", ["g"], ["Queue depth", "jobs"], ["Backups", ""]),
  host("b", ["g"], ["Queue depth", "jobs"]),
  host("c", [], ["Queue depth", "msgs"], ["Age", "s"]),
  { id: "d", groupIds: ["g"] },
];

describe("custom metric rule form", () => {
  it("offers custom metrics last", () => {
    expect(METRIC_OPTIONS.at(-1)).toEqual({ value: "custom", label: "Custom metric" });
  });

  it("requires a metric name of at most 64 characters", () => {
    const errors = (customMetricLabel: string) =>
      validateAlertRuleForm(form({ customMetricLabel }), context).customMetricLabel;
    expect(errors(" ")).toBe("Metric name is required");
    expect(errors("x".repeat(65))).toBe("Metric name must be at most 64 characters");
    expect(errors("x".repeat(64))).toBeUndefined();
    expect(createDefaultAlertRuleForm().customMetricLabel).toBe("");
  });

  it("accepts the custom metric threshold range", () => {
    const error = (threshold: string) =>
      validateAlertRuleForm(form({ threshold }), context).threshold;
    expect(error("-1000000")).toBeUndefined();
    expect(error("1000000")).toBeUndefined();
    expect(error("-1000001")).toBe("Threshold must be between -1000000 and 1000000");
    expect(error("1000001")).toBe("Threshold must be between -1000000 and 1000000");
  });

  it("keeps the label through edit, duplicate and the enable toggle", () => {
    expect(buildAlertRuleInput(form(), context).input?.customMetricLabel).toBe(
      "Queue depth",
    );
    expect(duplicateRuleInput(rule).customMetricLabel).toBe("Queue depth");
    expect(ruleToInput({ ...rule, enabled: false }).customMetricLabel).toBe(
      "Queue depth",
    );
  });

  it("drops the label for another metric", () => {
    expect(toAlertRuleInput(form({ metric: "cpu" }))).not.toHaveProperty(
      "customMetricLabel",
    );
  });
});

describe("customMetricScope", () => {
  it("lists labels, matches and units for every scope", () => {
    expect(customMetricScope(hosts, "all", undefined, " Queue depth ")).toEqual({
      suggestions: ["Age", "Backups", "Queue depth"],
      matchCount: 3,
      unit: "",
    });
    expect(customMetricScope(hosts, "group", "g", "Queue depth")).toEqual({
      suggestions: ["Backups", "Queue depth"],
      matchCount: 2,
      unit: "jobs",
    });
    expect(customMetricScope(hosts, "server", "c", "Queue depth")).toEqual({
      suggestions: ["Age", "Queue depth"],
      matchCount: 1,
      unit: "msgs",
    });
  });

  it("matches case exactly and takes the first of two equal labels", () => {
    expect(customMetricScope(hosts, "all", undefined, "queue depth").matchCount).toBe(
      0,
    );
    const twice = [host("a", [], ["Q", "first"], ["Q", "second"])];
    expect(customMetricScope(twice, "all", undefined, "Q").unit).toBe("first");
  });
});

describe("custom metric text", () => {
  it("summarizes with the unit when there is one", () => {
    expect(summarizeRule(rule, undefined, "jobs")).toBe(
      "Queue depth > 1000 jobs for 60s on all servers",
    );
    expect(summarizeRule(rule, undefined, "")).toBe(
      "Queue depth > 1000 for 60s on all servers",
    );
  });

  it("does not round small decimals", () => {
    const small = { ...rule, threshold: 0.04, durationSeconds: 0 };
    expect(summarizeRule(small)).toBe("Queue depth > 0.04 on all servers");
    const alert = { value: 0.045 } as AlertEvent;
    expect(formatValueVsThreshold(alert, small)).toBe("0.045 > 0.04");
  });
});
