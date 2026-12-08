import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AlertEvent, AlertRule } from "../../src/shared/types";

const listRulesMock = vi.fn();
const createRuleMock = vi.fn();
const updateRuleMock = vi.fn();
const deleteRuleMock = vi.fn();
const listMock = vi.fn();
const acknowledgeMock = vi.fn();
const clearResolvedMock = vi.fn();

vi.mock("../../src/renderer/src/api/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/renderer/src/api/client")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      listAlertRules: (...a: unknown[]) => listRulesMock(...a),
      createAlertRule: (...a: unknown[]) => createRuleMock(...a),
      updateAlertRule: (...a: unknown[]) => updateRuleMock(...a),
      deleteAlertRule: (...a: unknown[]) => deleteRuleMock(...a),
      listAlerts: (...a: unknown[]) => listMock(...a),
      acknowledgeAlert: (...a: unknown[]) => acknowledgeMock(...a),
      clearResolvedAlerts: (...a: unknown[]) => clearResolvedMock(...a),
    },
  };
});

import { useAlertsStore } from "../../src/renderer/src/state/alerts";
import { useUiStore } from "../../src/renderer/src/state/ui";

function rule(overrides: Partial<AlertRule> = {}): AlertRule {
  return {
    id: "r1",
    name: "High memory",
    metric: "memory",
    operator: "gte",
    threshold: 1,
    durationSeconds: 0,
    scope: "all",
    severity: "warning",
    cooldownSeconds: 0,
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
    message: "Memory 42% ≥ 1% on web-1",
    value: 42,
    startedAt: "2026-01-01T00:10:00.000Z",
    ...overrides,
  };
}

function reset(): void {
  useAlertsStore.setState({
    rules: [],
    alerts: [],
    activeCount: 0,
    loading: false,
    loaded: false,
    error: null,
    busy: {},
  });
  useUiStore.setState({ toasts: [] });
  for (const mock of [
    listRulesMock,
    createRuleMock,
    updateRuleMock,
    deleteRuleMock,
    listMock,
    acknowledgeMock,
    clearResolvedMock,
  ]) {
    mock.mockReset();
  }
}

beforeEach(reset);

describe("alerts store load", () => {
  it("loads rules and alerts and counts active", async () => {
    listRulesMock.mockResolvedValue([rule()]);
    listMock.mockResolvedValue([
      alert(),
      alert({ id: "a2", state: "resolved", resolvedAt: "2026-01-01T00:20:00.000Z" }),
    ]);
    await useAlertsStore.getState().load();
    const state = useAlertsStore.getState();
    expect(state.rules).toHaveLength(1);
    expect(state.alerts).toHaveLength(2);
    expect(state.activeCount).toBe(1);
    expect(state.loaded).toBe(true);
    expect(state.error).toBeNull();
  });

  it("records load errors without marking loaded", async () => {
    listRulesMock.mockRejectedValue(new Error("INTERNAL: boom"));
    listMock.mockResolvedValue([]);
    await useAlertsStore.getState().load();
    const state = useAlertsStore.getState();
    expect(state.error).toBe("boom");
    expect(state.loaded).toBe(false);
  });
});

describe("applyAlertsChanged", () => {
  it("returns no fresh alerts on the initial event (no toast)", () => {
    const fresh = useAlertsStore.getState().applyAlertsChanged([alert()], 1);
    expect(fresh).toEqual([]);
    expect(useAlertsStore.getState().loaded).toBe(true);
    expect(useAlertsStore.getState().activeCount).toBe(1);
  });

  it("returns newly appeared active alerts only after load", () => {
    const store = useAlertsStore.getState();
    store.applyAlertsChanged([alert()], 1);
    const fresh = store.applyAlertsChanged(
      [
        alert(),
        alert({ id: "a2", message: "new" }),
        alert({ id: "a3", state: "resolved", resolvedAt: "2026-01-01T00:11:00.000Z" }),
      ],
      2,
    );
    expect(fresh.map((a) => a.id)).toEqual(["a2"]);
  });

  it("re-applying the same alerts yields no fresh alerts", () => {
    const store = useAlertsStore.getState();
    store.applyAlertsChanged([alert()], 1);
    expect(store.applyAlertsChanged([alert()], 1)).toEqual([]);
  });
});

describe("rule actions", () => {
  it("createRule appends the created rule", async () => {
    createRuleMock.mockResolvedValue(rule({ id: "r9" }));
    const ok = await useAlertsStore.getState().createRule({
      name: "High memory",
      metric: "memory",
      operator: "gte",
      threshold: 1,
      durationSeconds: 0,
      scope: "all",
      severity: "warning",
      cooldownSeconds: 0,
      enabled: true,
    });
    expect(ok).toBe(true);
    expect(useAlertsStore.getState().rules.map((r) => r.id)).toEqual(["r9"]);
    expect(useAlertsStore.getState().busy.create).toBe(false);
  });

  it("createRule failure sets error state and toasts", async () => {
    createRuleMock.mockRejectedValue(new Error("VALIDATION: bad rule"));
    const ok = await useAlertsStore.getState().createRule({
      name: "x",
      metric: "cpu",
      operator: "gte",
      threshold: 90,
      durationSeconds: 0,
      scope: "all",
      severity: "warning",
      cooldownSeconds: 0,
      enabled: true,
    });
    expect(ok).toBe(false);
    expect(useAlertsStore.getState().error).toBe("bad rule");
    expect(useUiStore.getState().toasts[0]?.kind).toBe("error");
  });

  it("setRuleEnabled sends the full rule input with the new enabled flag", async () => {
    useAlertsStore.setState({ rules: [rule()] });
    updateRuleMock.mockResolvedValue(rule({ enabled: false }));
    const ok = await useAlertsStore.getState().setRuleEnabled(rule(), false);
    expect(ok).toBe(true);
    expect(updateRuleMock).toHaveBeenCalledWith(
      "r1",
      expect.objectContaining({
        name: "High memory",
        enabled: false,
      }),
    );
    expect(useAlertsStore.getState().rules[0]?.enabled).toBe(false);
  });

  it("deleteRule removes the rule locally", async () => {
    useAlertsStore.setState({ rules: [rule(), rule({ id: "r2" })] });
    deleteRuleMock.mockResolvedValue({ deleted: true });
    const ok = await useAlertsStore.getState().deleteRule("r1");
    expect(ok).toBe(true);
    expect(useAlertsStore.getState().rules.map((r) => r.id)).toEqual(["r2"]);
  });
});

describe("alert actions", () => {
  it("acknowledge updates the alert in place", async () => {
    useAlertsStore.setState({ alerts: [alert()], activeCount: 1, loaded: true });
    acknowledgeMock.mockResolvedValue(
      alert({ state: "acknowledged", acknowledgedAt: "2026-01-01T00:12:00.000Z" }),
    );
    const ok = await useAlertsStore.getState().acknowledge("a1");
    expect(ok).toBe(true);
    expect(acknowledgeMock).toHaveBeenCalledWith("a1");
    expect(useAlertsStore.getState().alerts[0]?.state).toBe("acknowledged");
  });

  it("acknowledgeAllActive only calls the API for unacknowledged active alerts", async () => {
    useAlertsStore.setState({
      alerts: [
        alert(),
        alert({
          id: "a2",
          state: "acknowledged",
          acknowledgedAt: "2026-01-01T00:12:00.000Z",
        }),
        alert({ id: "a3", state: "resolved", resolvedAt: "2026-01-01T00:12:00.000Z" }),
      ],
      loaded: true,
    });
    acknowledgeMock.mockImplementation(async (id: string) =>
      alert({ id, state: "acknowledged", acknowledgedAt: "2026-01-01T00:13:00.000Z" }),
    );
    const ok = await useAlertsStore.getState().acknowledgeAllActive();
    expect(ok).toBe(true);
    expect(acknowledgeMock).toHaveBeenCalledTimes(1);
    expect(acknowledgeMock).toHaveBeenCalledWith("a1");
    expect(useAlertsStore.getState().busy.acknowledgeAll).toBe(false);
  });

  it("clearResolved drops resolved alerts locally", async () => {
    useAlertsStore.setState({
      alerts: [
        alert(),
        alert({ id: "a2", state: "resolved", resolvedAt: "2026-01-01T00:12:00.000Z" }),
      ],
      loaded: true,
    });
    clearResolvedMock.mockResolvedValue({ removed: 1 });
    const ok = await useAlertsStore.getState().clearResolved();
    expect(ok).toBe(true);
    expect(useAlertsStore.getState().alerts.map((a) => a.id)).toEqual(["a1"]);
  });

  it("failed acknowledge sets error state", async () => {
    useAlertsStore.setState({ alerts: [alert()], loaded: true });
    acknowledgeMock.mockRejectedValue(new Error("NOT_FOUND: gone"));
    const ok = await useAlertsStore.getState().acknowledge("a1");
    expect(ok).toBe(false);
    expect(useAlertsStore.getState().error).toBe("gone");
    expect(useAlertsStore.getState().busy.a1).toBe(false);
  });
});
