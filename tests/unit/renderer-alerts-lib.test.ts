import { describe, expect, it } from "vitest";
import type { AlertEvent, AlertRule } from "../../src/shared/types";
import {
  buildAlertRuleInput,
  createDefaultAlertRuleForm,
  duplicateRuleInput,
  filterAlerts,
  formatMetricValue,
  formatValueVsThreshold,
  groupAlertsByServer,
  isActiveAlert,
  metricUnit,
  ruleScopeLabel,
  sortAlerts,
  suggestedRules,
  summarizeRule,
  validateAlertRuleForm,
  visibleAlertFieldErrors,
  firstInvalidAlertField,
  type AlertRuleFormState,
} from "../../src/renderer/src/lib/alerts";

function rule(overrides: Partial<AlertRule> = {}): AlertRule {
  return {
    id: "r1",
    name: "High CPU",
    metric: "cpu",
    operator: "gte",
    threshold: 90,
    durationSeconds: 60,
    scope: "server",
    scopeId: "s1",
    severity: "warning",
    cooldownSeconds: 300,
    enabled: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function alert(overrides: Partial<AlertEvent> = {}): AlertEvent {
  return {
    id: "a1",
    ruleId: "r1",
    serverId: "s1",
    severity: "warning",
    state: "active",
    message: "CPU 93% ≥ 90% for 60s on web-1",
    value: 93,
    startedAt: "2026-01-01T00:10:00.000Z",
    ...overrides,
  };
}

const ctx = {
  servers: [
    { id: "s1", name: "web-1" },
    { id: "s2", name: "db-1" },
  ],
  groups: [{ id: "g1", name: "production" }],
};

function validForm(overrides: Partial<AlertRuleFormState> = {}): AlertRuleFormState {
  return {
    ...createDefaultAlertRuleForm(),
    name: "High memory",
    metric: "memory",
    threshold: "85",
    scope: "server",
    scopeId: "s1",
    ...overrides,
  };
}

describe("summarizeRule / metric units", () => {
  it("formats CPU summary with scope name and duration", () => {
    expect(summarizeRule(rule(), "web-1")).toBe("CPU ≥ 90% for 60s on web-1");
  });

  it("omits zero duration and says all servers for all scope", () => {
    expect(
      summarizeRule(rule({ scope: "all", scopeId: undefined, durationSeconds: 0 })),
    ).toBe("CPU ≥ 90% on all servers");
  });

  it("formats offline and load without percent unit", () => {
    expect(
      summarizeRule(
        rule({ metric: "offline", threshold: 1, durationSeconds: 0, scope: "all" }),
      ),
    ).toBe("Offline ≥ 1 on all servers");
    expect(metricUnit("load")).toBe("");
    expect(metricUnit("memory")).toBe("%");
    expect(formatMetricValue(1.25, "load")).toBe("1.25");
    expect(formatMetricValue(42.04, "cpu")).toBe("42%");
  });

  it("resolves scope labels with names", () => {
    expect(ruleScopeLabel(rule(), ctx.servers, ctx.groups)).toBe("web-1");
    expect(
      ruleScopeLabel(rule({ scope: "group", scopeId: "g1" }), ctx.servers, ctx.groups),
    ).toBe("production");
    expect(
      ruleScopeLabel(
        rule({ scope: "group", scopeId: "gone" }),
        ctx.servers,
        ctx.groups,
      ),
    ).toBe("Unknown group");
  });

  it("formats value vs threshold from the rule", () => {
    expect(formatValueVsThreshold(alert(), rule())).toBe("93% ≥ 90%");
  });

  it("reads offline alerts as Offline, not 1 ≥ 1", () => {
    const offlineRule = rule({ metric: "offline", threshold: 1, operator: "gte" });
    expect(formatValueVsThreshold(alert({ value: 1 }), offlineRule)).toBe("Offline");
  });

  it("labels load as per-core in summaries", () => {
    expect(
      summarizeRule(
        rule({
          metric: "load",
          threshold: 2.5,
          durationSeconds: 0,
          scope: "all",
          scopeId: undefined,
        }),
      ),
    ).toBe("Load per core ≥ 2.5 on all servers");
  });
});

describe("sortAlerts / filterAlerts", () => {
  const alerts: AlertEvent[] = [
    alert({ id: "old-info", severity: "info", startedAt: "2026-01-01T00:01:00.000Z" }),
    alert({
      id: "resolved-crit",
      severity: "critical",
      state: "resolved",
      resolvedAt: "2026-01-01T00:30:00.000Z",
      startedAt: "2026-01-01T00:20:00.000Z",
    }),
    alert({
      id: "new-warn",
      severity: "warning",
      startedAt: "2026-01-01T00:15:00.000Z",
    }),
    alert({
      id: "crit",
      severity: "critical",
      startedAt: "2026-01-01T00:05:00.000Z",
    }),
    alert({
      id: "ack-warn",
      severity: "warning",
      state: "acknowledged",
      acknowledgedAt: "2026-01-01T00:16:00.000Z",
      startedAt: "2026-01-01T00:12:00.000Z",
    }),
  ];

  it("sorts active first, then severity, then newest", () => {
    expect(sortAlerts(alerts).map((a) => a.id)).toEqual([
      "crit",
      "new-warn",
      "ack-warn",
      "old-info",
      "resolved-crit",
    ]);
    expect(isActiveAlert(alerts[1]!)).toBe(false);
    expect(isActiveAlert(alerts[3]!)).toBe(true);
  });

  it("does not mutate the input array", () => {
    const before = alerts.map((a) => a.id);
    sortAlerts(alerts);
    expect(alerts.map((a) => a.id)).toEqual(before);
  });

  it("filters by state, severity, server and search (server/rule name)", () => {
    const rules = [rule()];
    const active = filterAlerts(
      alerts,
      { state: "active", severity: "all", serverId: "all", query: "" },
      { servers: ctx.servers, rules },
    );
    expect(active).toHaveLength(4);
    expect(active.every(isActiveAlert)).toBe(true);

    const resolved = filterAlerts(
      alerts,
      { state: "resolved", severity: "all", serverId: "all", query: "" },
      { servers: ctx.servers, rules },
    );
    expect(resolved.map((a) => a.id)).toEqual(["resolved-crit"]);

    const critical = filterAlerts(
      alerts,
      { state: "all", severity: "critical", serverId: "all", query: "" },
      { servers: ctx.servers, rules },
    );
    expect(critical.map((a) => a.id)).toEqual(["crit", "resolved-crit"]);

    const byServer = filterAlerts(
      alerts,
      { state: "all", severity: "all", serverId: "s2", query: "" },
      { servers: ctx.servers, rules },
    );
    expect(byServer).toHaveLength(0);

    const bySearch = filterAlerts(
      alerts,
      { state: "all", severity: "all", serverId: "all", query: "web-1" },
      { servers: ctx.servers, rules },
    );
    expect(bySearch).toHaveLength(5);

    const byRuleName = filterAlerts(
      alerts,
      { state: "all", severity: "all", serverId: "all", query: "High CPU" },
      { servers: ctx.servers, rules },
    );
    expect(byRuleName).toHaveLength(5);
  });

  it("groups by server preserving sort order", () => {
    const grouped = groupAlertsByServer([
      ...alerts,
      alert({ id: "s2-crit", serverId: "s2", severity: "critical" }),
    ]);
    expect(grouped.get("s2")?.map((a) => a.id)).toEqual(["s2-crit"]);
    expect(grouped.get("s1")?.[0]?.id).toBe("crit");
  });
});

describe("alert rule form validation", () => {
  it("flags empty name", () => {
    expect(validateAlertRuleForm(validForm({ name: "  " }), ctx).name).toBeTruthy();
  });

  it("flags CPU threshold above 100 and below 0", () => {
    expect(
      validateAlertRuleForm(validForm({ metric: "cpu", threshold: "150" }), ctx)
        .threshold,
    ).toBeTruthy();
    expect(
      validateAlertRuleForm(validForm({ metric: "cpu", threshold: "-1" }), ctx)
        .threshold,
    ).toBeTruthy();
    expect(
      validateAlertRuleForm(validForm({ metric: "cpu", threshold: "100" }), ctx)
        .threshold,
    ).toBeUndefined();
    expect(
      validateAlertRuleForm(validForm({ metric: "disk", threshold: "0" }), ctx)
        .threshold,
    ).toBeUndefined();
  });

  it("flags non-numeric threshold", () => {
    expect(
      validateAlertRuleForm(validForm({ threshold: "abc" }), ctx).threshold,
    ).toBeTruthy();
    expect(
      validateAlertRuleForm(validForm({ threshold: "" }), ctx).threshold,
    ).toBeTruthy();
  });

  it("constrains offline threshold to 0..1", () => {
    expect(
      validateAlertRuleForm(validForm({ metric: "offline", threshold: "2" }), ctx)
        .threshold,
    ).toBeTruthy();
    expect(
      validateAlertRuleForm(validForm({ metric: "offline", threshold: "1" }), ctx)
        .threshold,
    ).toBeUndefined();
  });

  it("constrains load per-core thresholds to 0..100, decimals allowed", () => {
    expect(
      validateAlertRuleForm(validForm({ metric: "load", threshold: "12.5" }), ctx)
        .threshold,
    ).toBeUndefined();
    expect(
      validateAlertRuleForm(validForm({ metric: "load", threshold: "100" }), ctx)
        .threshold,
    ).toBeUndefined();
    expect(
      validateAlertRuleForm(validForm({ metric: "load", threshold: "150" }), ctx)
        .threshold,
    ).toBeTruthy();
    expect(
      validateAlertRuleForm(validForm({ metric: "load", threshold: "-1" }), ctx)
        .threshold,
    ).toBeTruthy();
  });

  it("validates duration/cooldown as whole seconds 0..86400", () => {
    expect(
      validateAlertRuleForm(validForm({ durationSeconds: "1.5" }), ctx).durationSeconds,
    ).toBeTruthy();
    expect(
      validateAlertRuleForm(validForm({ cooldownSeconds: "-5" }), ctx).cooldownSeconds,
    ).toBeTruthy();
    expect(
      validateAlertRuleForm(validForm({ durationSeconds: "86401" }), ctx)
        .durationSeconds,
    ).toBeTruthy();
    expect(
      validateAlertRuleForm(validForm({ durationSeconds: "0" }), ctx).durationSeconds,
    ).toBeUndefined();
  });

  it("requires an existing scope target for server/group scope", () => {
    expect(
      validateAlertRuleForm(validForm({ scope: "server", scopeId: "" }), ctx).scopeId,
    ).toBeTruthy();
    expect(
      validateAlertRuleForm(validForm({ scope: "server", scopeId: "gone" }), ctx)
        .scopeId,
    ).toBeTruthy();
    expect(
      validateAlertRuleForm(validForm({ scope: "group", scopeId: "g1" }), ctx).scopeId,
    ).toBeUndefined();
    expect(
      validateAlertRuleForm(validForm({ scope: "group", scopeId: "" }), ctx).scopeId,
    ).toBeTruthy();
    expect(
      validateAlertRuleForm(validForm({ scope: "all", scopeId: "" }), ctx).scopeId,
    ).toBeUndefined();
  });

  it("builds a valid input and omits scopeId for all scope", () => {
    const built = buildAlertRuleInput(validForm({ scope: "all", scopeId: "s1" }), ctx);
    expect(built.errors).toEqual({});
    expect(built.input).toEqual({
      name: "High memory",
      metric: "memory",
      operator: "gte",
      threshold: 85,
      durationSeconds: 60,
      scope: "all",
      severity: "warning",
      cooldownSeconds: 300,
      enabled: true,
    });

    const scoped = buildAlertRuleInput(validForm(), ctx);
    expect(scoped.input?.scopeId).toBe("s1");
  });

  it("returns null input when invalid", () => {
    const built = buildAlertRuleInput(validForm({ name: "" }), ctx);
    expect(built.input).toBeNull();
    expect(built.errors.name).toBeTruthy();
  });

  it("firstInvalidAlertField uses display order", () => {
    expect(firstInvalidAlertField({ threshold: "x", name: "y" })).toBe("name");
    expect(firstInvalidAlertField({})).toBeNull();
  });

  it("visibleAlertFieldErrors honours touched/attempted", () => {
    const errors = { name: "Name is required", threshold: "bad" };
    expect(visibleAlertFieldErrors(errors, {}, false)).toEqual({});
    expect(visibleAlertFieldErrors(errors, { name: true }, false)).toEqual({
      name: "Name is required",
    });
    expect(visibleAlertFieldErrors(errors, {}, true)).toEqual(errors);
  });
});

describe("suggested rules and duplication", () => {
  it("suggests CPU, memory, disk and offline rules for all servers", () => {
    const suggested = suggestedRules();
    expect(suggested.map((r) => r.metric)).toEqual([
      "cpu",
      "memory",
      "disk",
      "offline",
    ]);
    expect(suggested.every((r) => r.scope === "all" && r.enabled)).toBe(true);
    const offline = suggested.find((r) => r.metric === "offline")!;
    expect(offline.operator).toBe("gte");
    expect(offline.threshold).toBe(1);
  });

  it("duplicateRuleInput copies fields with a copy suffix", () => {
    const copy = duplicateRuleInput(rule());
    expect(copy.name).toBe("High CPU copy");
    expect(copy).toMatchObject({
      metric: "cpu",
      operator: "gte",
      threshold: 90,
      durationSeconds: 60,
      scope: "server",
      scopeId: "s1",
      severity: "warning",
      cooldownSeconds: 300,
      enabled: true,
    });
  });
});
