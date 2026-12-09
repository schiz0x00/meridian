import { describe, expect, it } from "vitest";
import {
  formatRoute,
  parseRoute,
  routeTitle,
  SETTINGS_SECTIONS,
  type Route,
} from "../../src/renderer/src/lib/router";

describe("parseRoute", () => {
  it("empty hash -> overview", () => {
    expect(parseRoute("")).toEqual({ name: "overview" });
    expect(parseRoute("#")).toEqual({ name: "overview" });
    expect(parseRoute("#/")).toEqual({ name: "overview" });
  });

  it("parses fleet routes", () => {
    expect(parseRoute("#/overview")).toEqual({ name: "overview" });
    expect(parseRoute("#/servers")).toEqual({ name: "servers" });
    expect(parseRoute("#/alerts")).toEqual({ name: "alerts" });
  });

  it("parses server detail with id", () => {
    expect(parseRoute("#/servers/abc-123")).toEqual({ name: "server", id: "abc-123" });
    expect(parseRoute("#/servers/abc%20def")).toEqual({
      name: "server",
      id: "abc def",
    });
  });

  it("parses operate routes with optional serverId", () => {
    expect(parseRoute("#/terminal")).toEqual({ name: "terminal" });
    expect(parseRoute("#/terminal/s1")).toEqual({ name: "terminal", serverId: "s1" });
    expect(parseRoute("#/files/s1")).toEqual({ name: "files", serverId: "s1" });
    expect(parseRoute("#/containers/s1")).toEqual({
      name: "containers",
      serverId: "s1",
    });
    expect(parseRoute("#/processes/s1")).toEqual({ name: "processes", serverId: "s1" });
  });

  it("parses tools routes", () => {
    expect(parseRoute("#/scripts")).toEqual({ name: "scripts" });
    expect(parseRoute("#/tunnels")).toEqual({ name: "tunnels" });
    expect(parseRoute("#/assistant")).toEqual({ name: "assistant" });
    expect(parseRoute("#/keys")).toEqual({ name: "keys" });
    expect(parseRoute("#/logs")).toEqual({ name: "logs" });
    expect(parseRoute("#/discovery")).toEqual({ name: "discovery" });
  });

  it("parses settings with optional section", () => {
    expect(parseRoute("#/settings")).toEqual({ name: "settings" });
    expect(parseRoute("#/settings/appearance")).toEqual({
      name: "settings",
      section: "appearance",
    });
    expect(parseRoute("#/settings/terminal")).toEqual({
      name: "settings",
      section: "terminal",
    });
  });

  it("unknown route -> notFound", () => {
    expect(parseRoute("#/nope")).toEqual({ name: "notFound" });
    expect(parseRoute("#/servers/a/b")).toEqual({ name: "notFound" });
    expect(parseRoute("#/overview/extra")).toEqual({ name: "notFound" });
    expect(parseRoute("#/settings/a/b")).toEqual({ name: "notFound" });
  });

  it("tolerates trailing slashes and leading #", () => {
    expect(parseRoute("#/servers/")).toEqual({ name: "servers" });
    expect(parseRoute("/servers")).toEqual({ name: "servers" });
  });
});

describe("formatRoute", () => {
  const cases: Array<[Route, string]> = [
    [{ name: "overview" }, "#/overview"],
    [{ name: "servers" }, "#/servers"],
    [{ name: "server", id: "x" }, "#/servers/x"],
    [{ name: "alerts" }, "#/alerts"],
    [{ name: "terminal" }, "#/terminal"],
    [{ name: "terminal", serverId: "s" }, "#/terminal/s"],
    [{ name: "files" }, "#/files"],
    [{ name: "files", serverId: "s" }, "#/files/s"],
    [{ name: "containers", serverId: "s" }, "#/containers/s"],
    [{ name: "processes", serverId: "s" }, "#/processes/s"],
    [{ name: "scripts" }, "#/scripts"],
    [{ name: "tunnels" }, "#/tunnels"],
    [{ name: "assistant" }, "#/assistant"],
    [{ name: "keys" }, "#/keys"],
    [{ name: "settings" }, "#/settings"],
    [{ name: "settings", section: "terminal" }, "#/settings/terminal"],
    [{ name: "logs" }, "#/logs"],
    [{ name: "discovery" }, "#/discovery"],
    [{ name: "notFound" }, "#/not-found"],
  ];

  it.each(cases)("format %j -> %s", (route, expected) => {
    expect(formatRoute(route)).toBe(expected);
  });

  it("encodes segments", () => {
    expect(formatRoute({ name: "server", id: "a b" })).toBe("#/servers/a%20b");
  });
});

describe("round trip", () => {
  const rtCases: Route[] = [
    { name: "overview" },
    { name: "server", id: "x" },
    { name: "terminal", serverId: "s" },
    { name: "settings", section: "terminal" },
    { name: "files" },
  ];
  it.each(rtCases)("parse(format(%j)) round-trips", (route) => {
    expect(parseRoute(formatRoute(route))).toEqual(route);
  });
});

describe("SETTINGS_SECTIONS", () => {
  it("has all ten sections", () => {
    expect(SETTINGS_SECTIONS).toEqual([
      "appearance",
      "monitoring",
      "terminal",
      "security",
      "notifications",
      "network",
      "assistant",
      "data",
      "logs",
      "about",
    ]);
  });
});

describe("routeTitle", () => {
  it("returns readable titles", () => {
    expect(routeTitle({ name: "overview" })).toBe("Fleet overview");
    expect(routeTitle({ name: "notFound" })).toBe("Not found");
  });
});
