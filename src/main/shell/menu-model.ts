import type { MenuActionId } from "../../shared/ipc";
import type { ServerRuntimeSnapshot, ServerStatus } from "../../shared/types";

/**
 * Pure menu models (T10d M2/M3): plain descriptions consumed by the thin
 * Electron wrappers in `tray.ts` / `app-menu.ts`. Keeping the models pure
 * makes the locked-redaction rules and platform/dev differences unit
 * testable without Electron.
 */

/* -------------------------------------------------------------------------- */
/* Tray                                                                        */
/* -------------------------------------------------------------------------- */

export interface TrayServerEntry {
  name: string;
  status: ServerStatus;
  cpuPercent?: number;
  memoryPercent?: number;
}

export interface TrayMenuInput {
  locked: boolean;
  hasPasscode: boolean;
  paused: boolean;
  activeAlerts: number;
  servers: TrayServerEntry[];
}

export type TrayMenuItem =
  | { type: "header"; label: string }
  | { type: "server"; label: string; serverName: string }
  | { type: "separator" }
  | {
      type: "action";
      label: string;
      action: "open" | "toggle-pause" | "lock" | "quit";
    };

export const TRAY_MAX_SERVERS = 8;

function severityRank(entry: TrayServerEntry): number {
  if (entry.status === "offline" || entry.status === "error") return 3;
  if (entry.status === "connecting") return 2;
  return 1;
}

function loadFigure(entry: TrayServerEntry): number {
  return Math.max(entry.cpuPercent ?? 0, entry.memoryPercent ?? 0);
}

function formatFigures(entry: TrayServerEntry): string {
  const parts: string[] = [];
  if (entry.cpuPercent !== undefined)
    parts.push(`CPU ${Math.round(entry.cpuPercent)}%`);
  if (entry.memoryPercent !== undefined)
    parts.push(`Mem ${Math.round(entry.memoryPercent)}%`);
  return parts.length > 0 ? ` — ${parts.join(" · ")}` : "";
}

/**
 * Build the tray menu description.
 *
 * While locked this is a fixed redacted menu — no server names, counts or
 * figures reach it (the caller also passes no server data, but the builder
 * enforces the shape regardless of input).
 */
export function buildTrayMenu(input: TrayMenuInput): TrayMenuItem[] {
  if (input.locked) {
    return [
      { type: "header", label: "Meridian is locked" },
      { type: "action", label: "Open Meridian", action: "open" },
      { type: "action", label: "Quit", action: "quit" },
    ];
  }

  const online = input.servers.filter((s) => s.status === "online").length;
  const offline = input.servers.filter(
    (s) => s.status === "offline" || s.status === "error",
  ).length;
  const header = `${online} online · ${offline} offline · ${input.activeAlerts} alerts`;

  const worstFirst = [...input.servers]
    .sort((a, b) => {
      const rank = severityRank(b) - severityRank(a);
      if (rank !== 0) return rank;
      return loadFigure(b) - loadFigure(a);
    })
    .slice(0, TRAY_MAX_SERVERS);

  const items: TrayMenuItem[] = [{ type: "header", label: header }];
  for (const entry of worstFirst) {
    items.push({
      type: "server",
      label: `${entry.name} — ${entry.status}${formatFigures(entry)}`,
      serverName: entry.name,
    });
  }
  if (worstFirst.length > 0) items.push({ type: "separator" });
  items.push({ type: "action", label: "Open Meridian", action: "open" });
  items.push({
    type: "action",
    label: input.paused ? "Resume monitoring" : "Pause monitoring",
    action: "toggle-pause",
  });
  if (input.hasPasscode) {
    items.push({ type: "action", label: "Lock now", action: "lock" });
  }
  items.push({ type: "action", label: "Quit", action: "quit" });
  return items;
}

/** Adapt runtime snapshots + inventory names into tray entries. */
export function trayEntriesFromSnapshots(
  servers: readonly { id: string; name: string }[],
  snapshots: readonly ServerRuntimeSnapshot[],
): TrayServerEntry[] {
  const byId = new Map(snapshots.map((s) => [s.serverId, s]));
  return servers.map((server) => {
    const snap = byId.get(server.id);
    const sample = snap?.lastSample ?? null;
    const entry: TrayServerEntry = {
      name: server.name,
      status: snap?.status ?? "unknown",
    };
    if (sample) {
      entry.cpuPercent = sample.cpu.usagePercent;
      entry.memoryPercent =
        sample.memory.total > 0 ? (sample.memory.used / sample.memory.total) * 100 : 0;
    }
    return entry;
  });
}

/* -------------------------------------------------------------------------- */
/* Application menu                                                            */
/* -------------------------------------------------------------------------- */

export interface AppMenuItemModel {
  label?: string;
  role?: string;
  accelerator?: string;
  action?: MenuActionId;
  submenu?: AppMenuModel;
  type?: "separator";
}

export type AppMenuModel = AppMenuItemModel[];

export interface AppMenuOptions {
  platform: string;
  /** Packaged production builds never offer Reload/DevTools. */
  showDevTools: boolean;
}

const sep: AppMenuItemModel = { type: "separator" };

function actionItem(
  label: string,
  action: MenuActionId,
  accelerator?: string,
): AppMenuItemModel {
  return accelerator !== undefined ? { label, action, accelerator } : { label, action };
}

/**
 * Build the native application-menu model for the platform.
 * macOS gets the app menu (About/Hide/Quit), the standard Edit roles (so
 * copy/paste work in every field), View, Window and Help. Other platforms
 * get File/Edit/View/Window/Help equivalents; the Electron wrapper hides
 * the menu bar (frameless window) while keeping the accelerators live.
 * Reload and DevTools appear only when `showDevTools` is true (test mode
 * or unpackaged builds).
 */
export function buildAppMenuModel(options: AppMenuOptions): AppMenuModel {
  const isMac = options.platform === "darwin";
  const devItems: AppMenuItemModel[] = options.showDevTools
    ? [
        actionItem("Reload", "reload", "CmdOrCtrl+R"),
        actionItem("Toggle Developer Tools", "devtools", "CmdOrCtrl+Shift+I"),
        sep,
      ]
    : [];

  const editMenu: AppMenuItemModel = {
    label: "Edit",
    submenu: [
      { label: "Undo", role: "undo", accelerator: "CmdOrCtrl+Z" },
      { label: "Redo", role: "redo", accelerator: "Shift+CmdOrCtrl+Z" },
      sep,
      { label: "Cut", role: "cut", accelerator: "CmdOrCtrl+X" },
      { label: "Copy", role: "copy", accelerator: "CmdOrCtrl+C" },
      { label: "Paste", role: "paste", accelerator: "CmdOrCtrl+V" },
      { label: "Select All", role: "selectAll", accelerator: "CmdOrCtrl+A" },
    ],
  };

  const viewMenu: AppMenuItemModel = {
    label: "View",
    submenu: [
      ...devItems,
      actionItem("Command Palette", "command-palette", "CmdOrCtrl+K"),
      { label: "Toggle Full Screen", role: "togglefullscreen" },
    ],
  };

  const windowMenu: AppMenuItemModel = {
    label: "Window",
    submenu: [
      actionItem("New Terminal", "new-terminal", "CmdOrCtrl+Shift+T"),
      { label: "Minimize", role: "minimize", accelerator: "CmdOrCtrl+M" },
      { label: "Close Window", role: "close", accelerator: "CmdOrCtrl+W" },
    ],
  };

  const helpMenu: AppMenuItemModel = {
    label: "Help",
    submenu: [actionItem("Settings", "settings", "CmdOrCtrl+,")],
  };

  if (isMac) {
    return [
      {
        label: "Meridian",
        submenu: [
          { label: "About Meridian", role: "about" },
          sep,
          actionItem("Settings…", "settings", "CmdOrCtrl+,"),
          actionItem("Lock Now", "lock-now", "CmdOrCtrl+Alt+L"),
          sep,
          { label: "Hide Meridian", role: "hide", accelerator: "CmdOrCtrl+H" },
          {
            label: "Hide Others",
            role: "hideOthers",
            accelerator: "CmdOrCtrl+Option+H",
          },
          { label: "Show All", role: "unhide" },
          sep,
          { label: "Quit Meridian", role: "quit", accelerator: "CmdOrCtrl+Q" },
        ],
      },
      editMenu,
      viewMenu,
      windowMenu,
      helpMenu,
    ];
  }

  return [
    {
      label: "File",
      submenu: [
        actionItem("New Terminal", "new-terminal", "CmdOrCtrl+Shift+T"),
        actionItem("Command Palette", "command-palette", "CmdOrCtrl+K"),
        sep,
        actionItem("Settings…", "settings", "CmdOrCtrl+,"),
        actionItem("Lock Now", "lock-now", "CmdOrCtrl+Alt+L"),
        sep,
        { label: "Quit", role: "quit", accelerator: "CmdOrCtrl+Q" },
      ],
    },
    editMenu,
    viewMenu,
    windowMenu,
    helpMenu,
  ];
}
