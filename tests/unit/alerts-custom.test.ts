import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { alertRuleSchema } from "../../src/shared/schemas";
import type { AlertRuleInput } from "../../src/shared/schemas";
import type {
  AlertRule,
  CustomMetricDefinition,
  CustomMetricValue,
  MetricSample,
  PersistedState,
  ServerProfile,
  ServerRuntimeSnapshot,
} from "../../src/shared/types";
import { AlertEngine } from "../../src/main/alerts/engine";
import type { AlertNotification } from "../../src/main/alerts/engine";
import {
  createAlertTrackingState,
  evaluateAlertRule,
  formatAlertMessage,
} from "../../src/main/alerts/evaluate";
import type {
  AlertTrackingState,
  EvaluateOptions,
} from "../../src/main/alerts/evaluate";
import { parseCustomMetricOutput } from "../../src/main/metrics/parser";
import { CUSTOM_TIMEOUT_MARKER } from "../../src/main/metrics/collector";
import { createDefaultState } from "../../src/main/store/defaults";
import { JsonStore } from "../../src/main/store/store";

const QUEUE: CustomMetricDefinition = {
  label: "Queue depth",
  command: "queue-depth",
  unit: "jobs",
};

function collected(
  output: string,
  def: CustomMetricDefinition = QUEUE,
): CustomMetricValue {
  return parseCustomMetricOutput(def, output);
}

function snapshot(
  custom: CustomMetricValue[] | null,
  status: ServerRuntimeSnapshot["status"] = "online",
): ServerRuntimeSnapshot {
  return {
    serverId: "srv1",
    status,
    health: { state: "nominal", score: 100, reasons: [] },
    latencyMs: 1,
    // Evaluation of custom rules reads nothing but `custom` from the sample.
    lastSample:
      custom === null ? null : ({ custom, disks: [] } as never as MetricSample),
    updatedAt: new Date(0).toISOString(),
  };
}

function rule(overrides: Partial<AlertRule> = {}): AlertRule {
  return {
    id: "r1",
    name: "Backlog",
    metric: "custom",
    customMetricLabel: "Queue depth",
    operator: "gt",
    threshold: 1000,
    durationSeconds: 0,
    scope: "all",
    severity: "warning",
    cooldownSeconds: 0,
    enabled: true,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

const active: AlertTrackingState = {
  conditionSince: 0,
  activeAlertId: "a1",
  lastResolvedAt: null,
};

function evaluate(
  snap: ServerRuntimeSnapshot,
  tracking = createAlertTrackingState(),
  overrides: Partial<AlertRule> = {},
  options: EvaluateOptions = {},
) {
  return evaluateAlertRule(rule(overrides), snap, tracking, {
    nowMs: 10_000,
    customMetrics: [QUEUE],
    createId: () => "new",
    ...options,
  });
}

describe("custom metric evaluation", () => {
  it("fires above the threshold and resolves below it", () => {
    const fired = evaluate(snapshot([collected("1200")]));
    expect(fired).toMatchObject({ transition: "fire", value: 1200 });
    const resolved = evaluate(snapshot([collected("3")]), fired.tracking);
    expect(resolved).toMatchObject({ transition: "resolve", value: 3 });
  });

  it("waits for the duration and the cooldown", () => {
    const high = snapshot([collected("1200")]);
    const slow = { durationSeconds: 60, cooldownSeconds: 300 };
    const pending = evaluate(high, undefined, slow, { nowMs: 0 });
    expect(pending.transition).toBe("none");
    expect(evaluate(high, pending.tracking, slow, { nowMs: 59_999 }).transition).toBe(
      "none",
    );
    expect(evaluate(high, pending.tracking, slow, { nowMs: 60_000 }).transition).toBe(
      "fire",
    );
    const cooling = { ...createAlertTrackingState(), lastResolvedAt: 0 };
    const quick = { cooldownSeconds: 300 };
    expect(evaluate(high, cooling, quick, { nowMs: 299_999 }).transition).toBe("none");
    expect(evaluate(high, cooling, quick, { nowMs: 300_000 }).transition).toBe("fire");
  });

  it("compares negative values and thresholds", () => {
    const result = evaluate(snapshot([collected("-40")]), undefined, {
      operator: "lt",
      threshold: -30,
    });
    expect(result).toMatchObject({ transition: "fire", value: -40 });
  });

  it("matches the configured label, not a JSON override", () => {
    const value = collected('{"value":1200,"label":"Backlog now"}');
    expect(evaluate(snapshot([value])).transition).toBe("fire");
    expect(
      evaluate(snapshot([value]), undefined, { customMetricLabel: "Backlog now" })
        .transition,
    ).toBe("none");
  });

  it("matches case exactly and ignores surrounding spaces", () => {
    const snap = snapshot([collected("1200")]);
    expect(
      evaluate(snap, undefined, { customMetricLabel: "queue depth" }).transition,
    ).toBe("none");
    expect(
      evaluate(snap, undefined, { customMetricLabel: " Queue depth " }).transition,
    ).toBe("fire");
  });

  it("lets the first of two equal labels decide, even when it is unknown", () => {
    const snap = snapshot([collected("none"), collected("1200")]);
    const options = { customMetrics: [QUEUE, QUEUE] };
    expect(evaluate(snap, undefined, {}, options)).toMatchObject({
      transition: "none",
      value: null,
    });
    expect(evaluate(snap, active, {}, options).tracking).toEqual(active);
  });

  it("never fires on a server without the metric", () => {
    const result = evaluate(
      snapshot([collected("1200")]),
      { ...createAlertTrackingState(), conditionSince: 1 },
      {},
      { customMetrics: undefined },
    );
    expect(result).toMatchObject({ transition: "none", value: null });
    expect(result.tracking.conditionSince).toBeNull();
  });

  it.each([
    ["a timeout", snapshot([collected(CUSTOM_TIMEOUT_MARKER)])],
    ["no number", snapshot([collected("none")])],
    ["no sample", snapshot(null)],
    ["a sample without the label", snapshot([])],
    ["status error with an old sample", snapshot([collected("1200")], "error")],
    ["status offline with an old sample", snapshot([collected("1200")], "offline")],
  ])("is unknown with %s", (_name, snap) => {
    const fresh = evaluate(snap);
    expect(fresh).toMatchObject({ transition: "none", value: null });
    expect(fresh.tracking).toEqual(createAlertTrackingState());
    const firing = evaluate(snap, active);
    expect(firing.transition).toBe("none");
    expect(firing.tracking).toEqual(active);
    const pending = { ...createAlertTrackingState(), conditionSince: 5 };
    expect(evaluate(snap, pending).tracking).toEqual(pending);
  });

  it.each([
    ["removed", []],
    ["renamed", [{ ...QUEUE, label: "Backlog" }]],
  ])("resolves when the metric is %s, also while offline", (_name, customMetrics) => {
    for (const snap of [
      snapshot([collected("1200")]),
      snapshot([collected("1200")], "offline"),
      snapshot(null, "offline"),
    ]) {
      const result = evaluate(snap, active, {}, { customMetrics });
      expect(result).toMatchObject({ transition: "resolve", value: null });
    }
  });

  it("resolves when disabled or out of scope while unknown", () => {
    const snap = snapshot(null, "offline");
    expect(evaluate(snap, active, { enabled: false }).transition).toBe("resolve");
    expect(evaluate(snap, active, { scope: "server", scopeId: "x" }).transition).toBe(
      "resolve",
    );
  });

  it("writes plain, unrounded numbers with the unit", () => {
    const small = rule({ threshold: 0.04, durationSeconds: 0 });
    expect(formatAlertMessage(small, 0.05, "web-1", "s")).toBe(
      "Queue depth 0.05 s > 0.04 s on web-1",
    );
    expect(formatAlertMessage(small, 0.05, "web-1", "")).toBe(
      "Queue depth 0.05 > 0.04 on web-1",
    );
  });
});

describe("custom metric rule schema", () => {
  const input = {
    name: "Backlog",
    metric: "custom",
    customMetricLabel: " Queue depth ",
    operator: "gt",
    threshold: 1000,
    durationSeconds: 60,
    scope: "all",
    severity: "warning",
    cooldownSeconds: 300,
    enabled: true,
  };
  const ok = (patch: object) =>
    alertRuleSchema.safeParse({ ...input, ...patch }).success;

  it("requires a trimmed label of 1 to 64 characters", () => {
    expect(alertRuleSchema.parse(input).customMetricLabel).toBe("Queue depth");
    expect(ok({ customMetricLabel: undefined })).toBe(false);
    expect(ok({ customMetricLabel: "  " })).toBe(false);
    expect(ok({ customMetricLabel: "x".repeat(64) })).toBe(true);
    expect(ok({ customMetricLabel: "x".repeat(65) })).toBe(false);
  });

  it("has a wider threshold range for custom metrics only", () => {
    expect(ok({ threshold: -1_000_000 })).toBe(true);
    expect(ok({ threshold: 1_000_000 })).toBe(true);
    expect(ok({ threshold: -1_000_001 })).toBe(false);
    expect(ok({ threshold: 1_000_001 })).toBe(false);
    for (const metric of ["cpu", "memory", "disk", "load", "offline", "container"]) {
      const builtin = { metric, customMetricLabel: undefined };
      expect(ok({ ...builtin, threshold: 0 })).toBe(true);
      expect(ok({ ...builtin, threshold: 100_000 })).toBe(true);
      expect(ok({ ...builtin, threshold: -1 })).toBe(false);
      expect(ok({ ...builtin, threshold: 100_001 })).toBe(false);
    }
  });
});

describe("custom metric alerts in the engine", () => {
  let dir: string;
  let store: JsonStore<PersistedState>;
  let engine: AlertEngine;
  let notifications: AlertNotification[];
  let nowMs: number;

  const input: AlertRuleInput = {
    name: "Backlog",
    metric: "custom",
    customMetricLabel: "Queue depth",
    operator: "gt",
    threshold: 1000,
    durationSeconds: 60,
    scope: "all",
    severity: "warning",
    cooldownSeconds: 0,
    enabled: true,
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "meridian-alerts-custom-"));
    store = new JsonStore<PersistedState>({
      filePath: join(dir, "state.json"),
      defaults: createDefaultState(),
    });
    await store.load();
    store.update((draft) => {
      draft.settings.notifications.desktop = true;
      draft.servers.push({
        id: "srv1",
        name: "web-1",
        groupIds: [],
        hiddenDisks: [],
        customMetrics: [{ ...QUEUE, warnThreshold: 10, criticalThreshold: 100 }],
      } as never as ServerProfile);
    });
    notifications = [];
    nowMs = 1_000_000;
    engine = new AlertEngine({
      store,
      emit: () => {},
      notify: (n) => notifications.push(n),
      now: () => nowMs,
      reevaluateIntervalMs: 0,
    });
  });

  afterEach(() => {
    engine.dispose();
    store.flush();
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates nothing from tile thresholds alone", () => {
    engine.handleSnapshot(snapshot([collected("5000")]));
    expect(engine.listRules()).toEqual([]);
    expect(engine.list()).toEqual([]);
  });

  it("stores and notifies a fired alert, then resolves it on removal", () => {
    expect(engine.createRule(input).customMetricLabel).toBe("Queue depth");
    const high = snapshot([collected('{"value":1200,"label":"Shown"}')]);
    engine.handleSnapshot(high);
    nowMs += 60_000;
    engine.handleSnapshot(high);
    const message = "Queue depth 1200 jobs > 1000 jobs for 60s on web-1";
    expect(engine.list()).toMatchObject([{ message, value: 1200, state: "active" }]);
    expect(notifications).toMatchObject([{ body: message, kind: "alert" }]);

    store.update((draft) => {
      delete draft.servers[0]!.customMetrics;
    });
    engine.handleSnapshot(snapshot(null, "offline"));
    expect(engine.list()).toMatchObject([{ state: "resolved" }]);
  });

  it("uses a unit overridden by the command output", () => {
    engine.createRule({ ...input, durationSeconds: 0 });
    engine.handleSnapshot(snapshot([collected('{"value":1200,"unit":"msgs"}')]));
    expect(engine.list()[0]?.message).toBe(
      "Queue depth 1200 msgs > 1000 msgs on web-1",
    );
  });

  it("stores the label only for custom rules", () => {
    const created = engine.createRule({ ...input, metric: "cpu" });
    expect(created).not.toHaveProperty("customMetricLabel");
  });
});
