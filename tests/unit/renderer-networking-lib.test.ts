import { describe, expect, it } from "vitest";
import {
  BATCH_ADD_MAX_LINES,
  batchDuplicateLines,
  batchIdentityKey,
  batchLineToServerInput,
  broadcastFieldError,
  buildTunnelInput,
  cidrHostCount,
  createDefaultTunnelForm,
  describeTunnel,
  isExposedBind,
  macFieldError,
  normalizeMac,
  parseBatchAddLines,
  parseCidr,
  sshCommandForTunnel,
  trafficRates,
  tunnelBrowserUrl,
  tunnelCopyAddress,
  validateTunnelForm,
} from "../../src/renderer/src/lib/networking";

describe("tunnel form validation", () => {
  it("accepts a valid local tunnel", () => {
    const form = createDefaultTunnelForm({
      name: "DB",
      serverId: "s1",
      type: "local",
      localPort: "5433",
      remoteHost: "db.internal",
      remotePort: "5432",
    });
    expect(validateTunnelForm(form)).toEqual({});
    const built = buildTunnelInput(form);
    expect(built.input).toEqual({
      name: "DB",
      serverId: "s1",
      type: "local",
      bindHost: "127.0.0.1",
      localPort: 5433,
      remoteHost: "db.internal",
      remotePort: 5432,
      autoStart: false,
    });
  });

  it("rejects port 0 and out-of-range ports", () => {
    const form = createDefaultTunnelForm({
      name: "X",
      serverId: "s1",
      localPort: "0",
      remoteHost: "h",
      remotePort: "70000",
    });
    const errors = validateTunnelForm(form);
    expect(errors.localPort).toBeTruthy();
    expect(errors.remotePort).toBeTruthy();
    expect(buildTunnelInput(form).input).toBeNull();
  });

  it("requires a destination for local/remote but not dynamic", () => {
    const local = createDefaultTunnelForm({ name: "X", serverId: "s1" });
    expect(validateTunnelForm(local).remoteHost).toBeTruthy();
    expect(validateTunnelForm(local).remotePort).toBeTruthy();

    const dynamic = createDefaultTunnelForm({
      name: "Proxy",
      serverId: "s1",
      type: "dynamic",
      localPort: "1080",
      remoteHost: "",
      remotePort: "",
    });
    expect(validateTunnelForm(dynamic)).toEqual({});
    // dynamic defaults: remotePort 22 sent to the backend
    expect(buildTunnelInput(dynamic).input?.remotePort).toBe(22);
    expect(buildTunnelInput(dynamic).input?.remoteHost).toBe("");
  });

  it("rejects bad bind host, missing name/server, whitespace destination", () => {
    const form = createDefaultTunnelForm({
      bindHost: "192.168.1.5",
      remoteHost: "two words",
      remotePort: "22",
    });
    const errors = validateTunnelForm(form);
    expect(errors.name).toBeTruthy();
    expect(errors.serverId).toBeTruthy();
    expect(errors.bindHost).toBeTruthy();
    expect(errors.remoteHost).toBeTruthy();
  });

  it("flags the exposed 0.0.0.0 bind", () => {
    expect(isExposedBind("0.0.0.0")).toBe(true);
    expect(isExposedBind("127.0.0.1")).toBe(false);
  });
});

describe("tunnel descriptions and ssh commands", () => {
  const local = {
    name: "DB",
    type: "local" as const,
    bindHost: "localhost",
    localPort: 8080,
    remoteHost: "db.internal",
    remotePort: 5432,
  };
  it("describes each type on one line", () => {
    expect(describeTunnel(local, "web-1")).toBe(
      "localhost:8080 → db.internal:5432 via web-1",
    );
    expect(describeTunnel({ ...local, type: "dynamic" as const }, "web-1")).toBe(
      "SOCKS5 localhost:8080 via web-1",
    );
    expect(describeTunnel({ ...local, type: "remote" as const }, "web-1")).toBe(
      "web-1:localhost:8080 → db.internal:5432 (this computer)",
    );
  });

  it("builds equivalent ssh -L/-R/-D commands", () => {
    const server = { host: "example.com", username: "deploy", port: 2222 };
    expect(sshCommandForTunnel(local, server)).toBe(
      "ssh -p 2222 -L localhost:8080:db.internal:5432 deploy@example.com",
    );
    expect(
      sshCommandForTunnel({ ...local, type: "remote" as const }, server),
    ).toContain("-R localhost:8080:db.internal:5432");
    expect(
      sshCommandForTunnel({ ...local, type: "dynamic" as const }, server),
    ).toContain("-D localhost:8080");
    expect(sshCommandForTunnel(local, { host: "h", username: "u", port: 22 })).toBe(
      "ssh -L localhost:8080:db.internal:5432 u@h",
    );
    expect(sshCommandForTunnel({ ...local, bindHost: "::1" }, server)).toContain(
      "-L [::1]:8080:",
    );
  });

  it("copies usable addresses and only offers browser tabs for http ports", () => {
    expect(tunnelCopyAddress(local)).toBe("localhost:8080");
    expect(tunnelCopyAddress({ ...local, bindHost: "0.0.0.0" })).toBe("127.0.0.1:8080");
    expect(tunnelCopyAddress({ ...local, type: "dynamic" as const })).toBe(
      "socks5://localhost:8080",
    );
    expect(tunnelBrowserUrl({ ...local, remotePort: 8080 })).toBe(
      "http://localhost:8080/",
    );
    expect(tunnelBrowserUrl({ ...local, remotePort: 5432 })).toBeNull();
    expect(
      tunnelBrowserUrl({ ...local, type: "dynamic" as const, remotePort: 8080 }),
    ).toBeNull();
  });
});

describe("trafficRates", () => {
  it("computes per-second rates from successive counters", () => {
    const rates = trafficRates(
      { bytesIn: 1000, bytesOut: 2000, atMs: 0 },
      { bytesIn: 3000, bytesOut: 6000, atMs: 2000 },
    );
    expect(rates.outPerSec).toBe(1000);
    expect(rates.inPerSec).toBe(2000);
  });

  it("yields zero on counter reset or non-advancing time", () => {
    expect(
      trafficRates(
        { bytesIn: 5000, bytesOut: 5000, atMs: 0 },
        { bytesIn: 10, bytesOut: 10, atMs: 1000 },
      ),
    ).toEqual({ inPerSec: 0, outPerSec: 0 });
    expect(
      trafficRates(
        { bytesIn: 0, bytesOut: 0, atMs: 1000 },
        { bytesIn: 100, bytesOut: 100, atMs: 1000 },
      ),
    ).toEqual({ inPerSec: 0, outPerSec: 0 });
  });
});

describe("parseCidr", () => {
  it("accepts private and loopback ranges with a host count", () => {
    expect(parseCidr("192.168.1.0/24")).toEqual({
      ok: true,
      network: "192.168.1.0",
      prefix: 24,
      total: 256,
      normalized: "192.168.1.0/24",
    });
    expect(cidrHostCount("127.0.0.1/32")).toBe(1);
    expect(cidrHostCount("10.0.0.0/22")).toBe(1024);
  });

  it("masks host bits", () => {
    const r = parseCidr("192.168.1.10/24");
    expect(r.ok && r.normalized).toBe("192.168.1.0/24");
  });

  it("rejects public ranges, oversized ranges and junk", () => {
    expect(parseCidr("8.8.8.0/24")).toEqual({
      ok: false,
      error: expect.stringContaining("private or loopback"),
    });
    expect(parseCidr("172.32.0.0/24").ok).toBe(false);
    expect(parseCidr("192.168.0.0/21")).toEqual({
      ok: false,
      error: expect.stringContaining("/22 or smaller"),
    });
    expect(parseCidr("192.168.1.0").ok).toBe(false);
    expect(parseCidr("999.168.1.0/24").ok).toBe(false);
    expect(parseCidr("192.168.01.0/24").ok).toBe(false);
    expect(parseCidr("").ok).toBe(false);
    expect(cidrHostCount("8.8.8.0/24")).toBeNull();
  });
});

describe("MAC addresses", () => {
  it("normalises every common notation to colon upper-case", () => {
    expect(normalizeMac("aa:bb:cc:dd:ee:ff")).toBe("AA:BB:CC:DD:EE:FF");
    expect(normalizeMac("AA-BB-CC-DD-EE-FF")).toBe("AA:BB:CC:DD:EE:FF");
    expect(normalizeMac("aabb.ccdd.eeff")).toBe("AA:BB:CC:DD:EE:FF");
    expect(normalizeMac("aabbccddeeff")).toBe("AA:BB:CC:DD:EE:FF");
    expect(normalizeMac("not-a-mac")).toBeNull();
    expect(normalizeMac("aa:bb:cc:dd:ee")).toBeNull();
  });

  it("field errors allow empty but reject junk", () => {
    expect(macFieldError("")).toBeNull();
    expect(macFieldError("junk")).toBeTruthy();
    expect(macFieldError("aa:bb:cc:dd:ee:ff")).toBeNull();
    expect(broadcastFieldError("")).toBeNull();
    expect(broadcastFieldError("255.255.255.255")).toBeNull();
    expect(broadcastFieldError("999.1.1.1")).toBeTruthy();
    expect(broadcastFieldError("localhost")).toBeTruthy();
  });
});

describe("parseBatchAddLines", () => {
  it("parses name,user,host,port with spaces tolerated and port defaulted", () => {
    const lines = parseBatchAddLines(
      " web-1 , deploy , 192.168.1.10 , 2222 \n# comment\n\ndb-1,admin,192.168.1.11\n",
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual(
      expect.objectContaining({
        lineNumber: 1,
        name: "web-1",
        username: "deploy",
        host: "192.168.1.10",
        port: 2222,
        ok: true,
      }),
    );
    expect(lines[1]).toEqual(
      expect.objectContaining({ lineNumber: 4, port: 22, ok: true }),
    );
  });

  it("reports per-line errors without dropping valid lines", () => {
    const lines = parseBatchAddLines(
      "onlyname\nweb,,host,99999\nweb,u,two words,22\nok,u,host,22,extra",
    );
    expect(lines).toHaveLength(4);
    expect(lines[0]?.ok).toBe(false);
    expect(lines[0]?.errors.join(" ")).toContain("Expected name,user,host");
    expect(lines[1]?.errors.join(" ")).toContain("User is required");
    expect(lines[1]?.errors.join(" ")).toContain("Port must be");
    expect(lines[2]?.errors.join(" ")).toContain("Host must not contain whitespace");
    expect(lines[3]?.errors.join(" ")).toContain("Too many fields");
  });

  it("builds server inputs with shared auth settings", () => {
    const [line] = parseBatchAddLines("web-1,deploy,10.0.0.5,2222");
    const pw = batchLineToServerInput(line!, {
      authType: "password",
      password: "secret",
    });
    expect(pw).toEqual(
      expect.objectContaining({
        name: "web-1",
        username: "deploy",
        host: "10.0.0.5",
        port: 2222,
        authType: "password",
        password: "secret",
        sftpDefaultDir: "/",
      }),
    );
    const key = batchLineToServerInput(line!, { authType: "key", keyId: "k1" });
    expect(key.keyId).toBe("k1");
    expect(key.password).toBeUndefined();
  });

  it("flags duplicates of existing servers and earlier batch lines", () => {
    const lines = parseBatchAddLines(
      "a,deploy,EXAMPLE.com,22\nb,deploy,example.com,22\nc,deploy,other.com,2222\nd,deploy,example.com,2222",
    );
    const dupes = batchDuplicateLines(lines, [
      { username: "deploy", host: "example.com", port: 22 },
    ]);
    expect(batchIdentityKey("deploy", "EXAMPLE.com", 22)).toBe("deploy@example.com:22");
    expect(dupes.get(1)).toBe("already exists");
    expect(dupes.get(2)).toBe("already exists");
    expect(dupes.has(3)).toBe(false);
    expect(dupes.has(4)).toBe(false);
  });

  it("carries shared group/tags into built inputs and caps at 200 lines", () => {
    const [line] = parseBatchAddLines("web-1,deploy,10.0.0.5");
    const input = batchLineToServerInput(line!, {
      authType: "password",
      password: "x",
      groupIds: ["g1"],
      tags: ["web"],
    });
    expect(input.groupIds).toEqual(["g1"]);
    expect(input.tags).toEqual(["web"]);
    expect(BATCH_ADD_MAX_LINES).toBe(200);
  });
});
