import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TunnelSnapshot } from "../../src/shared/types";

const listTunnelsMock = vi.fn();
const createTunnelMock = vi.fn();
const updateTunnelMock = vi.fn();
const removeTunnelMock = vi.fn();
const startTunnelMock = vi.fn();
const stopTunnelMock = vi.fn();
const interfacesMock = vi.fn();
const scanMock = vi.fn();
const cancelMock = vi.fn();

vi.mock("../../src/renderer/src/api/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/renderer/src/api/client")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      listTunnels: (...a: unknown[]) => listTunnelsMock(...a),
      createTunnel: (...a: unknown[]) => createTunnelMock(...a),
      updateTunnel: (...a: unknown[]) => updateTunnelMock(...a),
      removeTunnel: (...a: unknown[]) => removeTunnelMock(...a),
      startTunnel: (...a: unknown[]) => startTunnelMock(...a),
      stopTunnel: (...a: unknown[]) => stopTunnelMock(...a),
      discoveryInterfaces: (...a: unknown[]) => interfacesMock(...a),
      discoveryScan: (...a: unknown[]) => scanMock(...a),
      discoveryCancel: (...a: unknown[]) => cancelMock(...a),
    },
  };
});

import { useDiscoveryStore } from "../../src/renderer/src/state/discovery";
import {
  duplicateTunnelName,
  useTunnelsStore,
} from "../../src/renderer/src/state/tunnels";
import { useUiStore } from "../../src/renderer/src/state/ui";

function tunnel(overrides: Partial<TunnelSnapshot> = {}): TunnelSnapshot {
  return {
    id: "t1",
    name: "DB tunnel",
    serverId: "s1",
    type: "local",
    bindHost: "127.0.0.1",
    localPort: 5433,
    remoteHost: "db.internal",
    remotePort: 5432,
    autoStart: false,
    exposed: false,
    runtime: {
      tunnelId: "t1",
      state: "stopped",
      bytesIn: 0,
      bytesOut: 0,
      connections: 0,
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function reset(): void {
  useTunnelsStore.setState({
    tunnels: [],
    loading: false,
    loaded: false,
    error: null,
    busy: {},
    rowErrors: {},
    rates: {},
    counters: {},
  });
  useDiscoveryStore.setState({
    interfaces: [],
    interfacesLoading: false,
    interfacesError: null,
    interfacesLoaded: false,
    scanId: null,
    scanning: false,
    scanned: 0,
    total: 0,
    results: [],
    done: false,
    cancelled: false,
    error: null,
    starting: false,
    cancelling: false,
  });
  useUiStore.setState({ toasts: [] });
  for (const m of [
    listTunnelsMock,
    createTunnelMock,
    updateTunnelMock,
    removeTunnelMock,
    startTunnelMock,
    stopTunnelMock,
    interfacesMock,
    scanMock,
    cancelMock,
  ]) {
    m.mockReset();
  }
}

beforeEach(reset);

describe("tunnels store load/applyChanged", () => {
  it("loads tunnels at app start", async () => {
    listTunnelsMock.mockResolvedValue([tunnel()]);
    await useTunnelsStore.getState().load();
    const s = useTunnelsStore.getState();
    expect(s.tunnels).toHaveLength(1);
    expect(s.loaded).toBe(true);
    expect(s.error).toBeNull();
  });

  it("records load errors without marking loaded", async () => {
    listTunnelsMock.mockRejectedValue(new Error("INTERNAL: boom"));
    await useTunnelsStore.getState().load();
    expect(useTunnelsStore.getState().error).toBe("boom");
    expect(useTunnelsStore.getState().loaded).toBe(false);
  });

  it("computes traffic rates from successive running counters", () => {
    const store = useTunnelsStore.getState();
    store.applyChanged([tunnel()], 0);
    store.applyChanged(
      [
        tunnel({
          runtime: {
            tunnelId: "t1",
            state: "running",
            bytesIn: 1000,
            bytesOut: 2000,
            connections: 1,
          },
        }),
      ],
      1000,
    );
    expect(useTunnelsStore.getState().rates.t1).toEqual({
      outPerSec: 1000,
      inPerSec: 2000,
    });
  });
});

describe("tunnels store actions", () => {
  it("create appends the created tunnel", async () => {
    createTunnelMock.mockResolvedValue(tunnel({ id: "t9" }));
    const ok = await useTunnelsStore.getState().create({
      name: "DB tunnel",
      serverId: "s1",
      type: "local",
      bindHost: "127.0.0.1",
      localPort: 5433,
      remoteHost: "db.internal",
      remotePort: 5432,
      autoStart: false,
    });
    expect(ok).toBe(true);
    expect(useTunnelsStore.getState().tunnels.map((t) => t.id)).toEqual(["t9"]);
  });

  it("start failure lands on the row (CONFLICT port in use)", async () => {
    useTunnelsStore.setState({ tunnels: [tunnel()] });
    startTunnelMock.mockRejectedValue(
      new Error("CONFLICT: Port 5433 on 127.0.0.1 is already in use"),
    );
    const ok = await useTunnelsStore.getState().start("t1");
    expect(ok).toBe(false);
    expect(useTunnelsStore.getState().rowErrors.t1).toContain("already in use");
    expect(useTunnelsStore.getState().busy.t1).toBe(false);
    expect(useUiStore.getState().toasts[0]?.kind).toBe("error");
  });

  it("start success clears the row error", async () => {
    useTunnelsStore.setState({
      tunnels: [tunnel()],
      rowErrors: { t1: "boom" },
    });
    startTunnelMock.mockResolvedValue(
      tunnel({
        runtime: {
          tunnelId: "t1",
          state: "running",
          bytesIn: 0,
          bytesOut: 0,
          connections: 0,
        },
      }),
    );
    const ok = await useTunnelsStore.getState().start("t1");
    expect(ok).toBe(true);
    expect(useTunnelsStore.getState().rowErrors.t1).toBeUndefined();
    expect(useTunnelsStore.getState().tunnels[0]?.runtime.state).toBe("running");
  });

  it("duplicate creates a uniquely named stopped copy", async () => {
    useTunnelsStore.setState({
      tunnels: [tunnel(), tunnel({ id: "t2", name: "DB tunnel copy" })],
    });
    createTunnelMock.mockResolvedValue(tunnel({ id: "t3", name: "DB tunnel copy 2" }));
    const ok = await useTunnelsStore.getState().duplicate(tunnel({ autoStart: true }));
    expect(ok).toBe(true);
    expect(createTunnelMock).toHaveBeenCalledWith(
      expect.objectContaining({ name: "DB tunnel copy 2", autoStart: false }),
    );
    expect(duplicateTunnelName(tunnel(), [tunnel()])).toBe("DB tunnel copy");
  });

  it("remove drops the tunnel and its row error", async () => {
    useTunnelsStore.setState({
      tunnels: [tunnel()],
      rowErrors: { t1: "boom" },
    });
    removeTunnelMock.mockResolvedValue(undefined);
    const ok = await useTunnelsStore.getState().remove("t1");
    expect(ok).toBe(true);
    expect(useTunnelsStore.getState().tunnels).toHaveLength(0);
    expect(useTunnelsStore.getState().rowErrors.t1).toBeUndefined();
  });
});

describe("discovery store", () => {
  it("loads interfaces", async () => {
    interfacesMock.mockResolvedValue([
      { name: "eth0", address: "192.168.1.10", netmask: "255.255.255.0" },
    ]);
    await useDiscoveryStore.getState().loadInterfaces();
    expect(useDiscoveryStore.getState().interfaces).toHaveLength(1);
    expect(useDiscoveryStore.getState().interfacesLoaded).toBe(true);
  });

  it("startScan stores the scanId and enters scanning state", async () => {
    scanMock.mockResolvedValue({ scanId: "scan-1" });
    const ok = await useDiscoveryStore.getState().startScan("127.0.0.1/32", 2222);
    expect(ok).toBe(true);
    expect(scanMock).toHaveBeenCalledWith({ cidr: "127.0.0.1/32", port: 2222 });
    const s = useDiscoveryStore.getState();
    expect(s.scanId).toBe("scan-1");
    expect(s.scanning).toBe(true);
    expect(s.results).toEqual([]);
  });

  it("progress/done from a stale scanId are ignored", () => {
    const store = useDiscoveryStore.getState();
    store.applyProgress("scan-1", 1, 4, []);
    store.applyProgress("other", 99, 99, [
      { host: "10.0.0.1", port: 22, latencyMs: 1 },
    ]);
    expect(useDiscoveryStore.getState().scanned).toBe(1);
    store.applyDone(
      "scan-1",
      [{ host: "127.0.0.1", port: 2222, banner: "SSH-2.0-x", latencyMs: 2 }],
      false,
    );
    const s = useDiscoveryStore.getState();
    expect(s.done).toBe(true);
    expect(s.scanning).toBe(false);
    expect(s.results).toHaveLength(1);
    expect(s.scanned).toBe(4);
  });

  it("rejected scan surfaces the error (e.g. public CIDR)", async () => {
    scanMock.mockRejectedValue(
      new Error("VALIDATION: CIDR must be a private or loopback range: 8.8.8.0/24"),
    );
    const ok = await useDiscoveryStore.getState().startScan("8.8.8.0/24", 22);
    expect(ok).toBe(false);
    expect(useDiscoveryStore.getState().error).toContain("private or loopback");
    expect(useDiscoveryStore.getState().scanning).toBe(false);
  });

  it("cancelScan calls the API with the active scanId", async () => {
    cancelMock.mockResolvedValue(undefined);
    useDiscoveryStore.setState({ scanId: "scan-9", scanning: true });
    const ok = await useDiscoveryStore.getState().cancelScan();
    expect(ok).toBe(true);
    expect(cancelMock).toHaveBeenCalledWith("scan-9");
  });
});
