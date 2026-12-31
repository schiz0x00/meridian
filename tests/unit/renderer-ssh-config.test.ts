import { describe, expect, it } from "vitest";
import {
  linkSshHosts,
  matchSshPattern,
  parseSshConfig,
  type SshExistingServer,
  type SshLinkRow,
} from "../../src/renderer/src/lib/ssh-config";

const config = (...lines: string[]) => lines.join("\n");
const host = (text: string, alias: string) =>
  parseSshConfig(text).hosts.find((h) => h.alias === alias)!;

function server(
  name: string,
  address: string,
  extra: Partial<SshExistingServer> = {},
): SshExistingServer {
  return {
    id: `id-${name}`,
    name,
    username: "u",
    host: address,
    port: 22,
    ...extra,
  };
}

function link(
  text: string,
  options: {
    existing?: SshExistingServer[];
    unticked?: string[];
    defaultUser?: string;
  } = {},
): Record<string, SshLinkRow> {
  const parsed = parseSshConfig(text);
  const rows = linkSshHosts(parsed, {
    defaultUser: options.defaultUser ?? "u",
    ticked: new Set(
      parsed.hosts
        .map((h) => h.alias)
        .filter((alias) => !options.unticked?.includes(alias)),
    ),
    existing: options.existing ?? [],
  });
  return Object.fromEntries(rows.map((r) => [r.host.alias, r]));
}

describe("parseSshConfig", () => {
  it("takes the first value, with Host * at the top or at the bottom", () => {
    const specific = ["Host web", "  User deploy", "  Port 2200"];
    const wildcard = ["Host *", "  User root", "  Port 22"];
    expect(host(config(...wildcard, ...specific), "web")).toMatchObject({
      user: "root",
      port: 22,
    });
    expect(host(config(...specific, ...wildcard), "web")).toMatchObject({
      user: "deploy",
      port: 2200,
    });
  });

  it("applies global options, negation and ?", () => {
    const text = config(
      "User global",
      "Host web-? !web-2",
      "  Port 2201",
      "Host web-1 web-2 web-10",
    );
    expect(parseSshConfig(text).hosts.map((h) => [h.alias, h.user, h.port])).toEqual([
      ["web-1", "global", 2201],
      ["web-2", "global", 22],
      ["web-10", "global", 22],
    ]);
  });

  it("reads = syntax, quotes, comments, keyword case and CRLF", () => {
    const text = [
      "# comment",
      'hOsT="web" # trailing',
      "  HOSTNAME = 10.0.0.1 # trailing",
      '  user="deploy"',
      "  Port=2222",
      '  IdentityFile "~/my keys/id#1"',
      "",
    ].join("\r\n");
    expect(parseSshConfig(text).hosts).toEqual([
      expect.objectContaining({
        alias: "web",
        line: 2,
        hostName: "10.0.0.1",
        user: "deploy",
        port: 2222,
        identityFiles: ["~/my keys/id#1"],
        errors: [],
      }),
    ]);
  });

  it("reads single quotes, and keeps one kind of quote inside the other", () => {
    expect(
      host("Host 'web'\n  User 'deploy'\n  IdentityFile \"bob's key\"", "web"),
    ).toMatchObject({ user: "deploy", identityFiles: ["bob's key"], errors: [] });
    expect(host("Host web\n  User 'deploy", "web").errors).toEqual([
      { field: "user", message: "Unterminated quote on line 2" },
    ]);
  });

  it("keeps one row per alias at its first appearance", () => {
    const parsed = parseSshConfig(
      config(
        "Host a b",
        "  IdentityFile one",
        "Host c",
        "Host a",
        "  User later",
        "  IdentityFile two",
        "Host *",
        "  IdentityFile none",
      ),
    );
    expect(parsed.hosts.map((h) => [h.alias, h.line])).toEqual([
      ["a", 1],
      ["b", 1],
      ["c", 3],
    ]);
    expect(parsed.hosts[0]).toMatchObject({
      user: "later",
      identityFiles: ["one", "two"],
    });
  });

  it("matches case-sensitively", () => {
    expect(host(config("Host WEB", "  User x", "Host web"), "web").user).toBe("");
    expect(matchSshPattern("*.example.*", "a.example.com")).toBe(true);
    expect(matchSshPattern("a*b*c", "axxbyy")).toBe(false);
  });

  it("returns nothing for empty text or only wildcards", () => {
    expect(parseSshConfig("").hosts).toEqual([]);
    expect(parseSshConfig("Host * ?x !y\n  User a").hosts).toEqual([]);
  });

  it("expands %h and %% and rejects other tokens", () => {
    expect(host("Host web\nHostName %h.example%%", "web").hostName).toBe(
      "web.example%",
    );
    expect(host("Host web\nHostName %n", "web").errors[0]?.message).toContain("token");
    for (const user of ["%r", "${USER}"]) {
      expect(host(`Host web\nUser ${user}`, "web").errors[0]?.field).toBe("user");
    }
  });

  it("flags an invalid port instead of using 22", () => {
    for (const port of ["0", "70000", "ssh", "0x16", ""]) {
      expect(host(`Host web\nPort ${port}`, "web").errors).toEqual([
        { field: "port", message: "Port must be a whole number between 1 and 65535" },
      ]);
    }
  });

  it("reports Match and Include and applies nothing from them", () => {
    const parsed = parseSshConfig(
      config(
        "Include ~/.ssh/extra",
        "Host a",
        "Match host a",
        "  ProxyJump hidden",
        "  User matched",
        "  Include more",
        "Host b",
        "  User bee",
      ),
    );
    expect(parsed.ignored.map((i) => [i.line, i.directive])).toEqual([
      [1, "Include"],
      [3, "Match"],
      [6, "Include"],
    ]);
    expect(parsed.hosts).toEqual([
      expect.objectContaining({ alias: "a", user: "", jump: null }),
      expect.objectContaining({ alias: "b", user: "bee" }),
    ]);
  });
});

describe("parseSshConfig routes", () => {
  const route = (...lines: string[]) => host(config("Host web", ...lines), "web");

  it("reads every single-hop ProxyJump form", () => {
    const forms: [string, object][] = [
      ["bastion", { name: "bastion" }],
      ["ops@bastion", { name: "bastion", user: "ops" }],
      ["bastion:2200", { name: "bastion", port: 2200 }],
      ["ops@bastion:2200", { name: "bastion", user: "ops", port: 2200 }],
      ["ssh://bastion", { name: "bastion" }],
      ["ssh://ops@bastion:2200/", { name: "bastion", user: "ops", port: 2200 }],
      ["[fe80::1]", { name: "fe80::1" }],
      ["ops@[fe80::1]:2200", { name: "fe80::1", user: "ops", port: 2200 }],
      ["ssh://[::1]:22", { name: "::1", port: 22 }],
    ];
    for (const [value, jump] of forms) {
      expect(route(`ProxyJump ${value}`), value).toMatchObject({
        jump,
        routeError: null,
      });
    }
  });

  it("flags multi-hop, tokens and unreadable values", () => {
    for (const value of ["a,b", "%h", "${J}", "fe80::1", "@a", "a:x", "a b", ""]) {
      const parsed = route(`ProxyJump ${value}`);
      expect(parsed.routeError, value).not.toBeNull();
      expect(parsed.jump).toBeNull();
    }
  });

  it("lets the first of ProxyJump and ProxyCommand win", () => {
    expect(route("ProxyCommand nc %h %p", "ProxyJump b").routeError).toBe(
      "ProxyCommand is not supported",
    );
    expect(route("ProxyJump b", "ProxyCommand nc %h %p")).toMatchObject({
      jump: { name: "b" },
      routeError: null,
    });
  });

  it("reads none as a direct connection", () => {
    for (const lines of [
      ["ProxyJump none"],
      ["ProxyJump none", "ProxyJump b"],
      ["ProxyCommand NONE", "ProxyJump b", "ProxyCommand x"],
      ["ProxyJump none", "ProxyCommand none", "ProxyCommand x"],
    ]) {
      expect(route(...lines), lines.join(", ")).toMatchObject({
        jump: null,
        routeError: null,
      });
    }
  });

  it("still takes a ProxyCommand that follows ProxyJump none", () => {
    for (const lines of [
      ["ProxyJump none", "ProxyCommand x"],
      ["ProxyJump NONE", "ProxyJump b", "ProxyCommand x"],
      ["ProxyJump none", "ProxyCommand x", "ProxyCommand none"],
    ]) {
      expect(route(...lines), lines.join(", ")).toMatchObject({
        jump: null,
        routeError: "ProxyCommand is not supported",
      });
    }
    const rows = link(
      config("Host web", "  ProxyJump none", "Host *", "  ProxyCommand nc %h %p"),
    );
    expect(rows.web).toMatchObject({
      status: "error",
      reason: "ProxyCommand is not supported",
      selectable: false,
    });
  });
});

describe("linkSshHosts", () => {
  const pair = config("Host web", "  ProxyJump bastion", "Host bastion");

  it("links a row listed later in the batch", () => {
    const rows = link(pair);
    expect(rows.web).toMatchObject({
      status: "ok",
      jump: { name: "bastion", line: 2 },
    });
    expect(rows.bastion).toMatchObject({ status: "ok", jump: null });
  });

  it("links an existing server by address", () => {
    const rows = link(pair, { existing: [server("jumpbox", "BASTION")] });
    expect(rows.web).toMatchObject({
      status: "ok",
      jump: { name: "jumpbox", serverId: "id-jumpbox" },
    });
    expect(rows.bastion?.reason).toBe("already exists");
  });

  it("picks the namesake among several matches, else calls it ambiguous", () => {
    const named = link(pair, {
      existing: [server("x", "bastion"), server("bastion", "bastion")],
    });
    expect(named.web?.jump?.serverId).toBe("id-bastion");
    const ambiguous = link(pair, {
      existing: [server("x", "bastion"), server("y", "bastion")],
    });
    expect(ambiguous.web).toMatchObject({ status: "error", selectable: false });
    expect(ambiguous.web?.reason).toContain("more than one");
  });

  it("links an existing server by name when the config has no such host", () => {
    const text = config("Host web", "  ProxyJump gate");
    const gate = server("gate", "203.0.113.1", { username: "ops", port: 2200 });
    expect(link(text, { existing: [gate] }).web?.jump?.serverId).toBe("id-gate");
    expect(
      link(text, { existing: [gate, { ...gate, id: "2", port: 1 }] }).web?.reason,
    ).toContain("more than one");
    for (const value of ["root@gate", "gate:22"]) {
      const rows = link(config("Host web", `  ProxyJump ${value}`), {
        existing: [gate],
      });
      expect(rows.web?.reason).toBe("Jump host 'gate' was not found");
    }
    expect(link(text).web?.reason).toBe("Jump host 'gate' was not found");
  });

  it("does not match an explicit user or port that differs from the row", () => {
    for (const value of ["root@bastion", "bastion:2200"]) {
      const rows = link(config("Host web", `  ProxyJump ${value}`, "Host bastion"));
      expect(rows.web?.reason).toContain("was not found");
    }
  });

  it("follows the bastion being unticked and ticked again", () => {
    const off = link(pair, { unticked: ["bastion"] });
    expect(off.web).toMatchObject({
      status: "error",
      reason: "Jump host 'bastion' is not selected",
      selectable: true,
    });
    expect(link(pair).web?.status).toBe("ok");
  });

  it("flags rows behind a bastion that cannot be added", () => {
    const rows = link(
      config(
        "Host web",
        "  ProxyJump mid",
        "Host mid",
        "  ProxyJump bad",
        "Host bad",
        "  Port nope",
      ),
    );
    expect(rows.web).toMatchObject({
      reason: "Jump host 'mid' can't be added",
      selectable: false,
    });
    expect(rows.mid?.reason).toBe("Jump host 'bad' can't be added");
  });

  it("links a chain and blocks it at any unticked step", () => {
    const text = config("Host a", "  ProxyJump b", "Host b", "  ProxyJump c", "Host c");
    const rows = link(text);
    expect([rows.a?.jump?.line, rows.b?.jump?.line]).toEqual([2, 3]);
    const off = link(text, { unticked: ["c"] });
    expect(off.b?.reason).toBe("Jump host 'c' is not selected");
    expect(off.a?.reason).toBe("Jump host 'b' can't be added");
  });

  it("flags a bastion that jumps through itself and everything behind it", () => {
    const rows = link(
      config("Host web", "Host bastion", "Host *", "  ProxyJump bastion"),
    );
    expect(rows.bastion?.reason).toContain("ProxyJump none");
    expect(rows.bastion?.selectable).toBe(false);
    expect(rows.web?.reason).toBe("Jump host 'bastion' can't be added");
    const fixed = link(
      config(
        "Host bastion",
        "  ProxyJump none",
        "Host web",
        "Host *",
        "  ProxyJump bastion",
      ),
    );
    expect([fixed.bastion?.status, fixed.web?.status]).toEqual(["ok", "ok"]);
  });

  it("flags cycles and their dependants", () => {
    const rows = link(
      config(
        "Host a",
        "  ProxyJump b",
        "Host b",
        "  ProxyJump a",
        "Host c",
        "  ProxyJump a",
      ),
    );
    expect(rows.a?.reason).toContain("loop");
    expect(rows.b?.reason).toContain("loop");
    expect(rows.c?.reason).toBe("Jump host 'a' can't be added");
    expect(Object.values(rows).some((r) => r.selectable)).toBe(false);
  });

  it("applies the default user to rows and jump hosts", () => {
    const missing = link(pair, { defaultUser: "" });
    expect(missing.bastion?.reason).toContain("Default user");
    const filled = link(pair, {
      defaultUser: "ops",
      existing: [server("jb", "bastion", { username: "ops" })],
    });
    expect(filled.web?.username).toBe("ops");
    expect(filled.web?.jump?.serverId).toBe("id-jb");
  });

  it("flags duplicates of existing servers and of earlier ticked rows", () => {
    const text = config("Host one two", "  HostName same");
    expect(link(text).two?.reason).toBe("already exists");
    expect(link(text, { unticked: ["one"] }).two?.status).toBe("ok");
    expect(link(text, { existing: [server("s", "same")] }).one).toMatchObject({
      reason: "already exists",
      selectable: false,
    });
  });

  it("never links rows with one address into a loop", () => {
    const rows = link(
      config(
        "Host first",
        "  HostName k",
        "  ProxyJump j",
        "Host second",
        "  HostName k",
        "Host j",
        "  ProxyJump second",
      ),
    );
    expect(rows.first?.reason).toBe("already exists");
    expect(rows.second?.status).toBe("ok");
    expect(rows.j).toMatchObject({ status: "ok", jump: { line: 2 } });
  });

  it("does not stand in another alias for the named jump host", () => {
    const text = config(
      "Host web",
      "  ProxyJump bastion",
      "Host bastion db",
      "  HostName k",
    );
    expect(link(text).web?.jump?.line).toBe(2);
    const off = link(text, { unticked: ["bastion"] });
    expect(off.web?.reason).toBe("Jump host 'bastion' is not selected");

    const blocked = link(
      config(
        "Host web",
        "  ProxyJump bastion",
        "Host bastion",
        "  HostName k",
        "  ProxyCommand nc %h %p",
        "Host db",
        "  HostName k",
      ),
    );
    expect(blocked.web?.reason).toBe("Jump host 'bastion' can't be added");
  });

  it("flags rows with a route it cannot reproduce", () => {
    const rows = link(config("Host web", "  ProxyCommand nc %h %p"));
    expect(rows.web).toMatchObject({ status: "error", selectable: false });
  });
});
