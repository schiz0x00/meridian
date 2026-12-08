import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MeridianError } from "../../src/shared/ipc";
import type { TunnelInput } from "../../src/shared/schemas";
import type { ServerProfile, Tunnel } from "../../src/shared/types";
import {
  DiscoveryService,
  formatIPv4,
  isPrivateOrLoopbackIPv4,
  parseCidr,
  parseIPv4,
} from "../../src/main/discovery/service";
import type { ProbeResult } from "../../src/main/discovery/service";
import { createDefaultState } from "../../src/main/store/defaults";
import { JsonStore } from "../../src/main/store/store";
import {
  DeadlineTimer,
  TrafficThrottler,
  TUNNEL_FORWARD_OUT_TIMEOUT_MS,
  TUNNEL_SOCKS_HANDSHAKE_TIMEOUT_MS,
  TUNNEL_TRAFFIC_EMIT_INTERVAL_MS,
  validateTunnelInput,
  withDeadline,
} from "../../src/main/tunnels/service";
import {
  buildSocksGreetingReply,
  buildSocksReply,
  parseSocksGreeting,
  parseSocksRequest,
} from "../../src/main/tunnels/socks5";
import { WolService, buildMagicPacket, parseMac } from "../../src/main/wol/wol";

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

function serverProfile(overrides: Partial<ServerProfile> = {}): ServerProfile {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id: "srv-1",
    name: "fixture",
    host: "127.0.0.1",
    port: 2222,
    username: "user",
    authType: "key",
    keyId: "key-1",
    groupIds: [],
    tags: [],
    notes: "",
    terminalType: "ssh",
    sftpDefaultDir: "/",
    metricsEnabled: false,
    containersEnabled: false,
    containerRuntime: "docker",
    agentForwarding: false,
    keepaliveSeconds: 30,
    hiddenDisks: [],
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function tunnelInput(overrides: Partial<TunnelInput> = {}): TunnelInput {
  return {
    name: "tun",
    serverId: "srv-1",
    type: "local",
    bindHost: "127.0.0.1",
    localPort: 18080,
    remoteHost: "127.0.0.1",
    remotePort: 2222,
    autoStart: false,
    ...overrides,
  };
}

function tunnel(overrides: Partial<Tunnel> = {}): Tunnel {
  const now = "2026-01-01T00:00:00.000Z";
  return {
    id: "tun-1",
    name: "Existing",
    serverId: "srv-1",
    type: "local",
    bindHost: "127.0.0.1",
    localPort: 18081,
    remoteHost: "127.0.0.1",
    remotePort: 2222,
    autoStart: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
    expect.unreachable();
  } catch (error) {
    expect(error).toBeInstanceOf(MeridianError);
    expect((error as MeridianError).code).toBe(code);
  }
}

function makeStore(): JsonStore<ReturnType<typeof createDefaultState>> {
  const dir = mkdtempSync(join(tmpdir(), "meridian-net-unit-"));
  const store = new JsonStore<ReturnType<typeof createDefaultState>>({
    filePath: join(dir, "config.json"),
    defaults: createDefaultState(),
    debounceMs: 0,
  });
  store.load();
  return store;
}

/* -------------------------------------------------------------------------- */
/* Wake-on-LAN                                                                 */
/* -------------------------------------------------------------------------- */

describe("WoL magic packet + MAC parsing", () => {
  it("builds 6×0xFF + 16×MAC from every accepted notation", () => {
    const forms = [
      "aa:bb:cc:dd:ee:ff",
      "AA-BB-CC-DD-EE-FF",
      "aabb.ccdd.eeff",
      "AABBCCDDEEFF",
      "Aa:Bb:Cc:Dd:Ee:Ff",
    ];
    for (const form of forms) {
      const packet = buildMagicPacket(form);
      expect(packet.length).toBe(102);
      expect([...packet.subarray(0, 6)]).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
      const mac = parseMac(form);
      expect([...mac]).toEqual([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
      for (let i = 0; i < 16; i += 1) {
        expect(packet.subarray(6 + i * 6, 12 + i * 6).equals(mac)).toBe(true);
      }
    }
  });

  it("rejects malformed MAC addresses with VALIDATION", () => {
    for (const bad of [
      "",
      "aa:bb:cc:dd:ee",
      "aa:bb:cc:dd:ee:ff:00",
      "gg:bb:cc:dd:ee:ff",
      "aabb.ccdd",
      "aabb.ccdd.eeff.0011",
      "aa/bb/cc/dd/ee/ff",
      "hello world",
      "aabbccddeeff0",
    ]) {
      expectCode(() => buildMagicPacket(bad), "VALIDATION");
    }
  });

  it("wake sends 3 copies via the injected sender with defaults applied", async () => {
    const calls: { mac: string; broadcast: string; port: number }[] = [];
    const wol = new WolService({
      send: async (packet, broadcast, port) => {
        calls.push({ mac: packet.toString("hex", 6, 12), broadcast, port });
      },
    });
    const result = await wol.wake({ mac: "aa:bb:cc:dd:ee:ff" });
    expect(result).toEqual({ sent: 3 });
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual({
      mac: "aabbccddeeff",
      broadcast: "255.255.255.255",
      port: 9,
    });
    await wol.wake({ mac: "aa-bb-cc-dd-ee-ff", broadcast: "192.168.1.255", port: 7 });
    expect(calls[3]).toMatchObject({ broadcast: "192.168.1.255", port: 7 });
  });

  it("wake validates broadcast and port", async () => {
    const wol = new WolService({ send: async () => undefined });
    await expect(
      wol.wake({ mac: "aa:bb:cc:dd:ee:ff", broadcast: "999.1.1.1" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(
      wol.wake({ mac: "aa:bb:cc:dd:ee:ff", broadcast: "::1" }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(wol.wake({ mac: "aa:bb:cc:dd:ee:ff", port: 0 })).rejects.toMatchObject(
      { code: "VALIDATION" },
    );
    await expect(
      wol.wake({ mac: "aa:bb:cc:dd:ee:ff", port: 65536 }),
    ).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(wol.wake({ mac: "nope" })).rejects.toMatchObject({
      code: "VALIDATION",
    });
  });

  it("wakeServer uses the stored MAC/broadcast and refuses profiles without one", async () => {
    const store = makeStore();
    store.update((draft) => {
      draft.servers.push(
        serverProfile({
          id: "with-mac",
          wolMac: "AA:BB:CC:DD:EE:FF",
          wolBroadcast: "10.0.0.255",
        }),
        serverProfile({ id: "no-mac" }),
      );
    });
    const seen: string[] = [];
    const wol = new WolService({
      store,
      send: async (_packet, broadcast) => {
        seen.push(broadcast);
      },
    });
    expect(await wol.wakeServer("with-mac")).toEqual({ sent: 3 });
    expect(seen).toEqual(["10.0.0.255", "10.0.0.255", "10.0.0.255"]);
    await expect(wol.wakeServer("no-mac")).rejects.toMatchObject({
      code: "VALIDATION",
    });
    await expect(wol.wakeServer("missing")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

/* -------------------------------------------------------------------------- */
/* CIDR helpers                                                                */
/* -------------------------------------------------------------------------- */

describe("CIDR helpers + limits", () => {
  it("parses and formats IPv4 strictly", () => {
    expect(parseIPv4("192.168.0.1")).toBe(0xc0a80001);
    expect(formatIPv4(0xc0a80001)).toBe("192.168.0.1");
    expect(parseIPv4("256.0.0.1")).toBeNull();
    expect(parseIPv4("192.168.1")).toBeNull();
    expect(parseIPv4("192.168.01.1")).toBeNull();
    expect(parseIPv4("::1")).toBeNull();
  });

  it("classifies private/loopback ranges with exact boundaries", () => {
    const cases: [string, boolean][] = [
      ["10.0.0.1", true],
      ["172.15.0.1", false],
      ["172.16.0.1", true],
      ["172.31.255.1", true],
      ["172.32.0.1", false],
      ["192.168.1.1", true],
      ["192.169.1.1", false],
      ["169.254.1.1", true],
      ["169.255.1.1", false],
      ["127.0.0.1", true],
      ["127.55.0.9", true],
      ["8.8.8.8", false],
      ["0.0.0.0", false],
    ];
    for (const [ip, expected] of cases) {
      expect(isPrivateOrLoopbackIPv4(parseIPv4(ip)!)).toBe(expected);
    }
  });

  it("enumerates hosts for /32 and /30, normalising host bits", () => {
    expect(parseCidr("127.0.0.1/32").hosts).toEqual(["127.0.0.1"]);
    const p30 = parseCidr("192.168.1.7/30");
    expect(p30.network).toBe("192.168.1.4");
    expect(p30.total).toBe(4);
    expect(p30.hosts).toEqual([
      "192.168.1.4",
      "192.168.1.5",
      "192.168.1.6",
      "192.168.1.7",
    ]);
    expect(parseCidr("10.0.0.0/22").total).toBe(1024);
  });

  it("rejects public ranges, oversized ranges and malformed CIDRs", () => {
    for (const bad of [
      "8.8.8.0/24",
      "192.168.0.0/16",
      "10.0.0.0/21",
      "10.0.0.0/33",
      "10.0.0.0",
      "10.0.0.0/",
      "256.0.0.0/24",
      "10.0.0.0/-1",
      "not-a-cidr",
      "",
    ]) {
      expectCode(() => parseCidr(bad), "VALIDATION");
    }
  });
});

/* -------------------------------------------------------------------------- */
/* SOCKS5 parsing                                                              */
/* -------------------------------------------------------------------------- */

describe("SOCKS5 parsing + replies", () => {
  it("parses greetings incrementally and rejects bad versions", () => {
    expect(parseSocksGreeting(Buffer.from([0x05]))).toBeNull();
    expect(parseSocksGreeting(Buffer.from([0x05, 0x02, 0x00]))).toBeNull();
    const parsed = parseSocksGreeting(Buffer.from([0x05, 0x02, 0x00, 0x02, 0x99]));
    expect(parsed?.methods).toEqual([0, 2]);
    expect(parsed?.consumed).toBe(4);
    expectCode(() => parseSocksGreeting(Buffer.from([0x04, 0x01, 0x00])), "VALIDATION");
  });

  it("parses IPv4, domain and IPv6 CONNECT requests", () => {
    const v4 = Buffer.from([0x05, 0x01, 0x00, 0x01, 127, 0, 0, 1, 0x1f, 0x90]);
    expect(parseSocksRequest(v4)).toMatchObject({
      command: 1,
      host: "127.0.0.1",
      port: 8080,
    });

    const domain = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03, 9]),
      Buffer.from("localhost", "utf8"),
      Buffer.from([0x00, 0x16]),
    ]);
    expect(parseSocksRequest(domain)).toMatchObject({ host: "localhost", port: 22 });

    const v6addr = Buffer.alloc(16);
    v6addr[15] = 1;
    const v6 = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x04]),
      v6addr,
      Buffer.from([0x01, 0xbb]),
    ]);
    const parsed6 = parseSocksRequest(v6);
    expect(parsed6?.port).toBe(443);
    expect(parsed6?.host).toContain("1");

    expect(parseSocksRequest(v4.subarray(0, 5))).toBeNull();
    expectCode(
      () => parseSocksRequest(Buffer.from([0x05, 0x01, 0x00, 0x09, 1, 2, 3])),
      "VALIDATION",
    );
  });

  it("builds greeting and success/error replies", () => {
    expect([...buildSocksGreetingReply(0x00)]).toEqual([0x05, 0x00]);
    expect([...buildSocksGreetingReply(0xff)]).toEqual([0x05, 0xff]);
    const ok = buildSocksReply(0x00);
    expect(ok.length).toBe(10);
    expect([...ok]).toEqual([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]);
    expect(buildSocksReply(0x05)[1]).toBe(0x05);
  });
});

/* -------------------------------------------------------------------------- */
/* Tunnel validation + counter throttling                                      */
/* -------------------------------------------------------------------------- */

describe("tunnel input validation", () => {
  const servers = [{ id: "srv-1" }];

  it("accepts the allowed bind hosts and trims fields", () => {
    for (const bindHost of ["127.0.0.1", "::1", "localhost", "0.0.0.0", "LOCALHOST"]) {
      const out = validateTunnelInput(
        tunnelInput({ bindHost, name: "  padded  " }),
        servers,
        [],
      );
      expect(out.name).toBe("padded");
      expect(out.bindHost).toBe(
        bindHost.toLowerCase() === "localhost" ? "localhost" : bindHost,
      );
    }
  });

  it("rejects non-allowlisted bind hosts, bad ports and missing server/remote host", () => {
    expectCode(
      () => validateTunnelInput(tunnelInput({ bindHost: "192.168.1.5" }), servers, []),
      "VALIDATION",
    );
    expectCode(
      () => validateTunnelInput(tunnelInput({ bindHost: "example.com" }), servers, []),
      "VALIDATION",
    );
    expectCode(
      () => validateTunnelInput(tunnelInput({ localPort: 0 }), servers, []),
      "VALIDATION",
    );
    expectCode(
      () => validateTunnelInput(tunnelInput({ localPort: 65536 }), servers, []),
      "VALIDATION",
    );
    expectCode(
      () => validateTunnelInput(tunnelInput({ remotePort: 0 }), servers, []),
      "VALIDATION",
    );
    expectCode(
      () => validateTunnelInput(tunnelInput({ remoteHost: " " }), servers, []),
      "VALIDATION",
    );
    expectCode(
      () => validateTunnelInput(tunnelInput({ name: "" }), servers, []),
      "VALIDATION",
    );
    expectCode(
      () => validateTunnelInput(tunnelInput({ serverId: "missing" }), servers, []),
      "NOT_FOUND",
    );
  });

  it("enforces unique names case-insensitively, excluding self on update", () => {
    const existing = [tunnel()];
    expectCode(
      () => validateTunnelInput(tunnelInput({ name: "existing" }), servers, existing),
      "CONFLICT",
    );
    expectCode(
      () => validateTunnelInput(tunnelInput({ name: "EXISTING" }), servers, existing),
      "CONFLICT",
    );
    const ok = validateTunnelInput(
      tunnelInput({ name: "Existing" }),
      servers,
      existing,
      "tun-1",
    );
    expect(ok.name).toBe("Existing");
  });

  it("allows an empty remote host for dynamic tunnels only", () => {
    expect(
      validateTunnelInput(tunnelInput({ type: "dynamic", remoteHost: "" }), servers, [])
        .remoteHost,
    ).toBe("");
    expectCode(
      () =>
        validateTunnelInput(
          tunnelInput({ type: "remote", remoteHost: "" }),
          servers,
          [],
        ),
      "VALIDATION",
    );
  });
});

describe("traffic counter throttling", () => {
  it("emits at most once per second", () => {
    const throttler = new TrafficThrottler();
    expect(throttler.tryEmit(0)).toBe(true);
    expect(throttler.tryEmit(1)).toBe(false);
    expect(throttler.tryEmit(TUNNEL_TRAFFIC_EMIT_INTERVAL_MS - 1)).toBe(false);
    expect(throttler.tryEmit(TUNNEL_TRAFFIC_EMIT_INTERVAL_MS)).toBe(true);
    expect(throttler.shouldEmit(TUNNEL_TRAFFIC_EMIT_INTERVAL_MS + 1)).toBe(false);
  });
});

describe("handshake/channel deadlines (fake timers)", () => {
  it("defaults are 10 s handshake and 20 s forward-out", () => {
    expect(TUNNEL_SOCKS_HANDSHAKE_TIMEOUT_MS).toBe(10_000);
    expect(TUNNEL_FORWARD_OUT_TIMEOUT_MS).toBe(20_000);
  });

  it("withDeadline rejects TIMEOUT at the deadline, fires onTimeout once, cleans up late resolves", async () => {
    vi.useFakeTimers();
    try {
      const onTimeout = vi.fn();
      const onLateResolve = vi.fn();
      let resolveLate: (value: string) => void = () => undefined;
      const pending = new Promise<string>((resolve) => {
        resolveLate = resolve;
      });
      const raced = withDeadline(pending, TUNNEL_SOCKS_HANDSHAKE_TIMEOUT_MS, {
        onTimeout,
        onLateResolve,
      });
      const assertion = expect(raced).rejects.toMatchObject({ code: "TIMEOUT" });
      await vi.advanceTimersByTimeAsync(TUNNEL_SOCKS_HANDSHAKE_TIMEOUT_MS - 1);
      expect(onTimeout).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await assertion;
      expect(onTimeout).toHaveBeenCalledTimes(1);
      // A late resolution is routed to cleanup, never delivered.
      resolveLate("late-channel");
      await Promise.resolve();
      await Promise.resolve();
      expect(onLateResolve).toHaveBeenCalledWith("late-channel");
    } finally {
      vi.useRealTimers();
    }
  });

  it("withDeadline resolves before the deadline and clears its timer", async () => {
    vi.useFakeTimers();
    try {
      const onTimeout = vi.fn();
      await expect(
        withDeadline(Promise.resolve("ok"), 5_000, { onTimeout }),
      ).resolves.toBe("ok");
      expect(onTimeout).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("DeadlineTimer fires once, destroys via callback, and clear() disarms it", async () => {
    vi.useFakeTimers();
    try {
      const socket = { destroy: vi.fn() };
      const fired = new DeadlineTimer(300, () => socket.destroy());
      expect(fired.active).toBe(true);
      await vi.advanceTimersByTimeAsync(300);
      expect(socket.destroy).toHaveBeenCalledTimes(1);
      expect(fired.expired).toBe(true);
      expect(fired.active).toBe(false);

      const never = vi.fn();
      const cleared = new DeadlineTimer(300, never);
      cleared.clear();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(never).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Discovery with a fake connector (no real sockets)                           */
/* -------------------------------------------------------------------------- */

describe("discovery service with injected connector", () => {
  it("finds hosts, filters non-SSH banners, tags known servers, caps concurrency at 64", async () => {
    const store = makeStore();
    store.update((draft) => {
      draft.servers.push(
        serverProfile({ id: "known-1", host: "192.168.1.5", port: 2222 }),
      );
    });
    let active = 0;
    let maxActive = 0;
    const connector = async (host: string): Promise<ProbeResult | null> => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      if (host === "192.168.1.5")
        return { banner: "SSH-2.0-OpenSSH_9.6\r\n", latencyMs: 3 };
      if (host === "192.168.1.6")
        return { banner: "HTTP/1.1 200 OK\r\n", latencyMs: 4 };
      return null;
    };
    const events: string[] = [];
    const discovery = new DiscoveryService({
      store,
      emit: (event) => {
        events.push(event.type);
      },
      connector,
    });
    // /25 = 128 hosts: enough in flight to saturate the 64-worker pool.
    const { scanId } = await discovery.scan({ cidr: "192.168.1.0/25", port: 2222 });
    const found = await discovery.whenDone(scanId);
    expect(maxActive).toBeLessThanOrEqual(64);
    expect(maxActive).toBeGreaterThan(1);
    expect(found.map((h) => h.host)).toEqual(["192.168.1.5", "192.168.1.6"]);
    // SSH banner is kept; the HTTP banner is filtered out (host still found).
    expect(found[0]?.banner).toContain("SSH-2.0");
    expect(found[0]?.knownServerId).toBe("known-1");
    expect(found[1]?.banner).toBeUndefined();
    expect(events).toContain("discovery:progress");
    expect(events[events.length - 1]).toBe("discovery:done");
  });

  it("rejects a second concurrent scan with CONFLICT", async () => {
    const discovery = new DiscoveryService({
      emit: () => undefined,
      connector: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return null;
      },
    });
    const { scanId } = await discovery.scan({ cidr: "192.168.2.0/25", port: 22 });
    await expect(
      discovery.scan({ cidr: "192.168.2.0/25", port: 22 }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await discovery.whenDone(scanId);
  });

  it("cancel stops promptly even when the connector never resolves", async () => {
    const done: boolean[] = [];
    const discovery = new DiscoveryService({
      emit: (event) => {
        if (event.type === "discovery:done") done.push(event.cancelled);
      },
      connector: () => new Promise<ProbeResult | null>(() => undefined),
    });
    const { scanId } = await discovery.scan({ cidr: "10.0.0.0/30", port: 22 });
    const donePromise = discovery.whenDone(scanId);
    await discovery.cancel(scanId);
    await donePromise;
    expect(done).toEqual([true]);
    await expect(discovery.whenDone(scanId)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(discovery.cancel("missing")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("interfaces() returns non-internal IPv4 entries from the injected source", () => {
    const discovery = new DiscoveryService({
      emit: () => undefined,
      networkInterfacesFn: () => ({
        eth0: [
          {
            address: "192.168.1.10",
            netmask: "255.255.255.0",
            family: "IPv4",
            internal: false,
            mac: "aa:bb:cc:dd:ee:ff",
            cidr: "192.168.1.10/24",
          },
          {
            address: "fe80::1",
            netmask: "ffff::",
            family: "IPv6",
            internal: false,
            mac: "aa:bb:cc:dd:ee:ff",
            scopeid: 0,
            cidr: "fe80::1/64",
          },
        ],
        lo: [
          {
            address: "127.0.0.1",
            netmask: "255.0.0.0",
            family: "IPv4",
            internal: true,
            mac: "00:00:00:00:00:00",
            cidr: "127.0.0.1/8",
          },
        ],
      }),
    });
    expect(discovery.interfaces()).toEqual([
      {
        name: "eth0",
        address: "192.168.1.10",
        netmask: "255.255.255.0",
        cidr: "192.168.1.10/24",
      },
    ]);
  });
});
