import { Menu, Tray, nativeImage } from "electron";
import type { NativeImage } from "electron";
import { buildTrayMenu, trayEntriesFromSnapshots } from "./menu-model";
import type { ServerRuntimeSnapshot } from "../../shared/types";
import type { SshLogger } from "../ssh/connection";

/**
 * Thin Electron wrapper for the system tray (T10d M2). The menu content is
 * the pure {@link buildTrayMenu} model; this wrapper owns the `Tray`,
 * generates a 16x16 tray image at runtime with `nativeImage` (no binary
 * assets), throttles rebuilds to at most once every 2 seconds, and treats
 * every failure as non-fatal (logged, never crashes startup).
 */

export const TRAY_REBUILD_INTERVAL_MS = 2_000;

export interface TrayDeps {
  logger?: SshLogger;
  /** Current fleet/lock/settings snapshot for the pure builder. */
  getInput: () => {
    locked: boolean;
    hasPasscode: boolean;
    paused: boolean;
    activeAlerts: number;
    servers: { id: string; name: string }[];
    snapshots: ServerRuntimeSnapshot[];
  };
  onOpen: () => void;
  onTogglePause: () => void;
  onLock: () => void;
  onQuit: () => void;
  rebuildIntervalMs?: number;
}

/** Generate a simple tray glyph at runtime (16x16 teal rounded square + M). */
export function createTrayImage(): NativeImage {
  const size = 16;
  const pixels = Buffer.alloc(size * size * 4, 0);
  const set = (x: number, y: number, r: number, g: number, b: number, a: number) => {
    const i = (y * size + x) * 4;
    pixels[i] = r;
    pixels[i + 1] = g;
    pixels[i + 2] = b;
    pixels[i + 3] = a;
  };
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      set(x, y, 20, 184, 166, 255);
    }
  }
  // White "M" glyph.
  const m: Array<[number, number]> = [
    [3, 11],
    [3, 10],
    [3, 9],
    [3, 8],
    [3, 7],
    [3, 6],
    [3, 5],
    [4, 6],
    [4, 7],
    [4, 8],
    [5, 9],
    [6, 9],
    [7, 9],
    [8, 8],
    [8, 7],
    [8, 6],
    [9, 6],
    [9, 7],
    [9, 8],
    [9, 9],
    [9, 10],
    [9, 11],
    [10, 5],
    [11, 5],
    [12, 5],
    [12, 6],
    [12, 7],
    [12, 8],
    [12, 9],
    [12, 10],
    [12, 11],
  ];
  for (const [x, y] of m) set(x, y, 255, 255, 255, 255);
  const image = nativeImage.createFromBitmap(pixels, { width: size, height: size });
  return image.resize({ width: size, height: size });
}

export class TrayManager {
  private tray: Tray | null = null;
  private enabled = false;
  private lastBuiltAt = 0;
  private pendingTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private readonly intervalMs: number;

  constructor(private readonly deps: TrayDeps) {
    this.intervalMs = deps.rebuildIntervalMs ?? TRAY_REBUILD_INTERVAL_MS;
  }

  get isEnabled(): boolean {
    return this.tray !== null;
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.destroyTray();
      return;
    }
    if (this.tray) {
      this.refresh(true);
      return;
    }
    try {
      const tray = new Tray(createTrayImage());
      tray.setToolTip("Meridian");
      tray.on("click", () => this.deps.onOpen());
      tray.on("right-click", () => this.refresh(true));
      this.tray = tray;
      this.refresh(true);
      this.startPolling();
    } catch (error) {
      this.tray = null;
      this.deps.logger?.warn("Tray creation failed; continuing without tray", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Rebuild the menu (throttled unless `force`). */
  refresh(force = false): void {
    if (!this.tray) return;
    const now = Date.now();
    const elapsed = now - this.lastBuiltAt;
    if (!force && elapsed < this.intervalMs) {
      this.scheduleRefresh(this.intervalMs - elapsed);
      return;
    }
    this.lastBuiltAt = now;
    try {
      const input = this.deps.getInput();
      const model = buildTrayMenu({
        locked: input.locked,
        hasPasscode: input.hasPasscode,
        paused: input.paused,
        activeAlerts: input.activeAlerts,
        servers: trayEntriesFromSnapshots(input.servers, input.snapshots),
      });
      const template = model.map((item) => {
        switch (item.type) {
          case "header":
            return { label: item.label, enabled: false as const };
          case "separator":
            return { type: "separator" as const };
          case "server":
            return {
              label: item.label,
              click: () => this.deps.onOpen(),
            };
          case "action":
            return {
              label: item.label,
              click: () => {
                if (item.action === "open") this.deps.onOpen();
                else if (item.action === "toggle-pause") this.deps.onTogglePause();
                else if (item.action === "lock") this.deps.onLock();
                else this.deps.onQuit();
              },
            };
        }
      });
      const menu = Menu.buildFromTemplate(template);
      this.tray.setContextMenu(menu);
    } catch (error) {
      this.deps.logger?.warn("Tray menu rebuild failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  destroy(): void {
    this.enabled = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    this.destroyTray();
  }

  private startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => this.refresh(false), this.intervalMs);
    this.pollTimer.unref?.();
  }

  private scheduleRefresh(delayMs: number): void {
    if (this.pendingTimer) return;
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      this.refresh(false);
    }, delayMs);
    this.pendingTimer.unref?.();
  }

  private destroyTray(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (!this.tray) return;
    try {
      this.tray.destroy();
    } catch {
      // Best effort.
    }
    this.tray = null;
  }
}
