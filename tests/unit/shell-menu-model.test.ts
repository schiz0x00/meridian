import { describe, expect, it } from "vitest";
import {
  buildAppMenuModel,
  buildTrayMenu,
  type AppMenuModel,
  type TrayMenuInput,
} from "../../src/main/shell/menu-model";

function flatten(
  model: AppMenuModel,
): Array<{ label?: string; role?: string; action?: string }> {
  const out: Array<{ label?: string; role?: string; action?: string }> = [];
  const walk = (items: AppMenuModel) => {
    for (const item of items) {
      out.push({ label: item.label, role: item.role, action: item.action });
      if (item.submenu) walk(item.submenu);
    }
  };
  walk(model);
  return out;
}

const trayBase: TrayMenuInput = {
  locked: false,
  hasPasscode: true,
  paused: false,
  activeAlerts: 2,
  servers: [
    { name: "web-1", status: "online", cpuPercent: 12, memoryPercent: 40 },
    { name: "db-1", status: "offline" },
    { name: "hot-1", status: "online", cpuPercent: 95, memoryPercent: 91 },
  ],
};

describe("buildTrayMenu (T10d M2)", () => {
  it("summarises the fleet worst-first with figures", () => {
    const items = buildTrayMenu(trayBase);
    expect(items[0]).toEqual({
      type: "header",
      label: "2 online · 1 offline · 2 alerts",
    });
    const servers = items.filter((i) => i.type === "server");
    expect(servers.map((s) => (s.type === "server" ? s.serverName : ""))).toEqual([
      "db-1",
      "hot-1",
      "web-1",
    ]);
    const hot = servers.find((s) => s.type === "server" && s.serverName === "hot-1");
    expect(hot?.label).toContain("CPU 95%");
    expect(hot?.label).toContain("Mem 91%");
    const actions = items
      .filter((i) => i.type === "action")
      .map((i) => (i.type === "action" ? i.action : ""));
    expect(actions).toEqual(["open", "toggle-pause", "lock", "quit"]);
  });

  it("shows Resume when paused and hides Lock now without a passcode", () => {
    const items = buildTrayMenu({ ...trayBase, paused: true, hasPasscode: false });
    const labels = items
      .map((i) => (i.type === "separator" ? "" : i.label))
      .join(" | ");
    expect(labels).toContain("Resume monitoring");
    expect(labels).not.toContain("Lock now");
  });

  it("caps the server list at 8", () => {
    const servers = Array.from({ length: 20 }, (_, i) => ({
      name: `s${i}`,
      status: "online" as const,
      cpuPercent: i,
    }));
    const items = buildTrayMenu({ ...trayBase, servers });
    expect(items.filter((i) => i.type === "server")).toHaveLength(8);
  });

  it("while locked shows only the redacted menu — no names or figures", () => {
    const items = buildTrayMenu({ ...trayBase, locked: true });
    expect(items).toEqual([
      { type: "header", label: "Meridian is locked" },
      { type: "action", label: "Open Meridian", action: "open" },
      { type: "action", label: "Quit", action: "quit" },
    ]);
    const text = JSON.stringify(items);
    expect(text).not.toContain("web-1");
    expect(text).not.toContain("hot-1");
    expect(text).not.toContain("95%");
    expect(text).not.toContain("online");
  });
});

describe("buildAppMenuModel (T10d M3)", () => {
  it("macOS: app menu with About/Hide/Quit and standard Edit roles", () => {
    const flat = flatten(
      buildAppMenuModel({ platform: "darwin", showDevTools: false }),
    );
    const roles = flat.map((f) => f.role).filter(Boolean);
    expect(roles).toContain("about");
    expect(roles).toContain("hide");
    expect(roles).toContain("quit");
    expect(roles).toContain("copy");
    expect(roles).toContain("paste");
    expect(roles).toContain("selectAll");
    const actions = flat.map((f) => f.action).filter(Boolean);
    expect(actions).toContain("new-terminal");
    expect(actions).toContain("command-palette");
    expect(actions).toContain("settings");
    expect(actions).toContain("lock-now");
  });

  it("no Reload or DevTools in production", () => {
    const flat = flatten(buildAppMenuModel({ platform: "win32", showDevTools: false }));
    const actions = flat.map((f) => f.action);
    expect(actions).not.toContain("reload");
    expect(actions).not.toContain("devtools");
  });

  it("Reload and DevTools appear only with showDevTools", () => {
    const flat = flatten(buildAppMenuModel({ platform: "linux", showDevTools: true }));
    const actions = flat.map((f) => f.action);
    expect(actions).toContain("reload");
    expect(actions).toContain("devtools");
  });

  it("non-mac menu has File/Edit/View/Window/Help top level", () => {
    const model = buildAppMenuModel({ platform: "linux", showDevTools: false });
    expect(model.map((m) => m.label)).toEqual([
      "File",
      "Edit",
      "View",
      "Window",
      "Help",
    ]);
  });
});
