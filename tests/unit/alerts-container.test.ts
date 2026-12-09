import { describe, expect, it } from "vitest";
import type {
  AlertRule,
  DockerContainer,
  ServerRuntimeSnapshot,
} from "../../src/shared/types";
import {
  createAlertTrackingState,
  evaluateAlertRule,
  formatAlertMessage,
  getContainerMetricValue,
} from "../../src/main/alerts/evaluate";

function container(name: string, state: DockerContainer["state"]): DockerContainer {
  return {
    id: `id-${name}`,
    name,
    image: "img:latest",
    state,
    status: state,
    ports: [],
    createdAt: new Date(0).toISOString(),
  };
}

function snapshot(containers?: DockerContainer[]): ServerRuntimeSnapshot {
  return {
    serverId: "srv1",
    status: "online",
    health: { state: "nominal", score: 100, reasons: [] },
    latencyMs: 1,
    lastSample: null,
    ...(containers !== undefined ? { containers } : {}),
    updatedAt: new Date(0).toISOString(),
  };
}

function rule(overrides: Partial<AlertRule> = {}): AlertRule {
  return {
    id: "r1",
    name: "db down",
    metric: "container",
    operator: "eq",
    threshold: 0,
    durationSeconds: 0,
    scope: "server",
    scopeId: "srv1",
    severity: "critical",
    cooldownSeconds: 0,
    enabled: true,
    containerName: "db",
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  };
}

describe("container alert metric (T10d M6b)", () => {
  it("value is 1 running / 0 not running or absent / null unknown", () => {
    expect(getContainerMetricValue(snapshot([container("/db", "running")]), "db")).toBe(
      1,
    );
    expect(getContainerMetricValue(snapshot([container("db", "exited")]), "db")).toBe(
      0,
    );
    expect(getContainerMetricValue(snapshot([]), "db")).toBe(0);
    expect(getContainerMetricValue(snapshot(), "db")).toBeNull();
    expect(
      getContainerMetricValue(snapshot([container("db", "running")]), undefined),
    ).toBeNull();
  });

  it("fires when the named container is not running, resolves when running", () => {
    const tracking = createAlertTrackingState();
    const fired = evaluateAlertRule(
      rule(),
      snapshot([container("db", "exited")]),
      tracking,
      { nowMs: 1_000, createId: () => "alert-1" },
    );
    expect(fired.transition).toBe("fire");
    expect(fired.value).toBe(0);

    const resolved = evaluateAlertRule(
      rule(),
      snapshot([container("db", "running")]),
      fired.tracking,
      { nowMs: 2_000 },
    );
    expect(resolved.transition).toBe("resolve");
  });

  it("unknown (failed fetch) neither fires nor resolves", () => {
    const tracking = createAlertTrackingState();
    const unknown = evaluateAlertRule(rule(), snapshot(), tracking, { nowMs: 1_000 });
    expect(unknown.transition).toBe("none");
    expect(unknown.value).toBeNull();
    expect(unknown.tracking).toEqual(tracking);

    // An already-active alert stays active on unknown.
    const active = { ...tracking, activeAlertId: "alert-1", conditionSince: 500 };
    const still = evaluateAlertRule(rule(), snapshot(), active, { nowMs: 2_000 });
    expect(still.transition).toBe("none");
    expect(still.tracking.activeAlertId).toBe("alert-1");
  });

  it("message names the container", () => {
    expect(formatAlertMessage(rule(), 0, "web-1")).toContain(
      "Container 'db' not running",
    );
    expect(formatAlertMessage(rule(), 0, "web-1")).toContain("web-1");
  });
});
