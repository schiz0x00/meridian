import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MetricHistoryPoint, ServerRuntimeSnapshot } from "../../src/shared/types";

const snapshotMock = vi.fn();
const historyMock = vi.fn();
const refreshMock = vi.fn();
const setPausedMock = vi.fn();

vi.mock("../../src/renderer/src/api/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/renderer/src/api/client")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      metricsSnapshot: (...a: unknown[]) => snapshotMock(...a),
      metricsHistory: (...a: unknown[]) => historyMock(...a),
      metricsRefresh: (...a: unknown[]) => refreshMock(...a),
      metricsSetPaused: (...a: unknown[]) => setPausedMock(...a),
    },
  };
});

import { useMetricsStore } from "../../src/renderer/src/state/metrics";
import { useAppStore } from "../../src/renderer/src/state/app";

function point(t: number, cpu = 10): MetricHistoryPoint {
  return {
    t,
    cpu,
    memory: 50,
    disk: 10,
    load1: 1,
    netRx: 0,
    netTx: 0,
    diskRead: 0,
    diskWrite: 0,
  };
}

function runtime(serverId: string): ServerRuntimeSnapshot {
  return {
    serverId,
    status: "online",
    health: { state: "nominal", score: 100, reasons: [] },
    latencyMs: 5,
    lastSample: null,
    updatedAt: new Date().toISOString(),
  };
}

function reset(): void {
  useMetricsStore.setState({
    runtimeById: {},
    historyById: {},
    historyLoadedById: {},
    monitoring: null,
    loading: false,
    error: null,
    refreshingAll: false,
    refreshingById: {},
    pausedBusy: false,
  });
  useAppStore.setState({ snapshot: null });
  snapshotMock.mockReset();
  historyMock.mockReset();
  refreshMock.mockReset();
  setPausedMock.mockReset();
}

beforeEach(reset);

describe("metrics store", () => {
  it("applyUpdate stores runtime and appends point de-duplicated by t", () => {
    const store = useMetricsStore.getState();
    store.applyUpdate(runtime("s1"), point(100));
    store.applyUpdate(runtime("s1"), point(100, 99));
    store.applyUpdate(runtime("s1"), point(200));
    const state = useMetricsStore.getState();
    expect(state.runtimeById.s1?.status).toBe("online");
    expect(state.historyById.s1?.map((p) => p.t)).toEqual([100, 200]);
    expect(state.historyById.s1?.[0]?.cpu).toBe(10);
  });

  it("applyUpdate with null point updates runtime only", () => {
    useMetricsStore.getState().applyUpdate(runtime("s1"), null);
    expect(useMetricsStore.getState().runtimeById.s1).toBeTruthy();
    expect(useMetricsStore.getState().historyById.s1).toBeUndefined();
  });

  it("history cap keeps newest points (from settings when present)", () => {
    // Default cap is 720; shrink via app snapshot settings.
    const snap = useAppStore.getState().snapshot;
    void snap;
    // Drive cap through many points using a small explicit check on the
    // helper path: set settings with historyPoints=60 (schema minimum).
    useAppStore.setState({
      snapshot: {
        version: "test",
        platform: "linux",
        isTestMode: true,
        servers: [],
        groups: [],
        keys: [],
        settings: {
          theme: "dark",
          density: "comfortable",
          reduceMotion: false,
          terminal: {
            fontFamily: "mono",
            fontSize: 13,
            themeId: "x",
            cursorStyle: "block",
            cursorBlink: false,
            scrollback: 1000,
          },
          monitoring: { intervalSeconds: 5, pauseWhenHidden: false, historyPoints: 60 },
          notifications: { alerts: true, scripts: true, desktop: false },
          security: { autoLockMinutes: 0, lockOnMinimize: false },
          network: { proxyId: null },
          assistant: { defaultProviderId: null },
        },
        alertRules: [],
        tunnels: [],
        snippets: [],
        knownHosts: [],
        assistant: { providers: [], conversationCount: 0 },
        window: { width: 1200, height: 800, maximized: false },
        monitoring: {
          active: true,
          paused: false,
          intervalSeconds: 5,
          serversMonitored: 1,
        },
        secrets: { mode: "test", locked: false },
      } as never,
    });
    for (let i = 0; i < 70; i += 1) {
      useMetricsStore.getState().applyUpdate(runtime("s1"), point(i));
    }
    const hist = useMetricsStore.getState().historyById.s1!;
    expect(hist).toHaveLength(60);
    expect(hist[0]!.t).toBe(10);
    expect(hist[hist.length - 1]!.t).toBe(69);
  });

  it("ensureHistory loads lazily once and de-duplicates with live points", async () => {
    historyMock.mockResolvedValue([point(100), point(200)]);
    useMetricsStore.getState().applyUpdate(runtime("s1"), point(200, 42));
    await useMetricsStore.getState().ensureHistory("s1");
    await useMetricsStore.getState().ensureHistory("s1");
    expect(historyMock).toHaveBeenCalledTimes(1);
    const hist = useMetricsStore.getState().historyById.s1!;
    // Incoming history wins on duplicate t.
    expect(hist.map((p) => p.t)).toEqual([100, 200]);
    expect(hist[1]!.cpu).toBe(10);
  });

  it("prune drops runtime/history for deleted servers", () => {
    useMetricsStore.getState().applyUpdate(runtime("gone"), point(1));
    useMetricsStore.getState().applyUpdate(runtime("kept"), point(2));
    useMetricsStore.getState().prune(["kept"]);
    const state = useMetricsStore.getState();
    expect(state.runtimeById.gone).toBeUndefined();
    expect(state.historyById.gone).toBeUndefined();
    expect(state.runtimeById.kept).toBeTruthy();
  });

  it("loadSnapshot prunes to valid ids", async () => {
    snapshotMock.mockResolvedValue([runtime("a"), runtime("b")]);
    useMetricsStore.getState().applyUpdate(runtime("stale"), point(1));
    await useMetricsStore.getState().loadSnapshot(["a"]);
    const state = useMetricsStore.getState();
    expect(Object.keys(state.runtimeById)).toEqual(["a"]);
    expect(state.historyById.stale).toBeUndefined();
    expect(state.error).toBeNull();
  });

  it("refresh calls API and reloads snapshot; failure surfaces error state", async () => {
    refreshMock.mockResolvedValue(undefined);
    snapshotMock.mockResolvedValue([runtime("s1")]);
    const ok = await useMetricsStore.getState().refresh("s1");
    expect(ok).toBe(true);
    expect(refreshMock).toHaveBeenCalledWith("s1");
    expect(useMetricsStore.getState().runtimeById.s1).toBeTruthy();

    refreshMock.mockRejectedValue(new Error("NETWORK: refused"));
    const bad = await useMetricsStore.getState().refresh("s1");
    expect(bad).toBe(false);
  });

  it("setPaused updates monitoring state", async () => {
    setPausedMock.mockResolvedValue({
      active: true,
      paused: true,
      intervalSeconds: 5,
      serversMonitored: 1,
    });
    const ok = await useMetricsStore.getState().setPaused(true);
    expect(ok).toBe(true);
    expect(useMetricsStore.getState().monitoring?.paused).toBe(true);
  });
});
