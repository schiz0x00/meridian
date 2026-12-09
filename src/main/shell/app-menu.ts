import { Menu } from "electron";
import type { MenuItemConstructorOptions } from "electron";
import type { MenuActionId } from "../../shared/ipc";
import { buildAppMenuModel, type AppMenuModel } from "./menu-model";

/**
 * Thin Electron wrapper for the native application menu (T10d M3). All
 * policy (platform layout, dev-only items) lives in the pure
 * {@link buildAppMenuModel}; this wrapper only translates the model to
 * Electron menu items and forwards actions to the renderer via the
 * `menu:action` event (DevTools/Reload-fullscreen roles stay native).
 */

export interface AppMenuDeps {
  /** Send an action to the renderer (via the existing event channel). */
  sendAction: (action: MenuActionId) => void;
  /** Toggle DevTools on the main window (dev/test only). */
  toggleDevTools: () => void;
  /** Reload the main window (dev/test only). */
  reload: () => void;
  /** `MERIDIAN_TEST_MODE=1` or not packaged. */
  showDevTools: boolean;
  platform?: string;
}

function toTemplate(
  model: AppMenuModel,
  deps: AppMenuDeps,
): MenuItemConstructorOptions[] {
  return model.map((item) => {
    if (item.type === "separator") return { type: "separator" as const };
    const out: MenuItemConstructorOptions = {};
    if (item.label !== undefined) out.label = item.label;
    if (item.role !== undefined) {
      out.role = item.role as MenuItemConstructorOptions["role"];
    }
    if (item.accelerator !== undefined) out.accelerator = item.accelerator;
    if (item.submenu !== undefined) out.submenu = toTemplate(item.submenu, deps);
    if (item.action !== undefined) {
      const action = item.action;
      out.click = () => {
        if (action === "devtools") {
          deps.toggleDevTools();
          return;
        }
        if (action === "reload") {
          deps.reload();
          return;
        }
        deps.sendAction(action);
      };
    }
    return out;
  });
}

/** Build and install the application menu. Never throws. */
export function installAppMenu(deps: AppMenuDeps): void {
  try {
    const model = buildAppMenuModel({
      platform: deps.platform ?? process.platform,
      showDevTools: deps.showDevTools,
    });
    const menu = Menu.buildFromTemplate(toTemplate(model, deps));
    Menu.setApplicationMenu(menu);
  } catch {
    // A menu failure must never break startup.
  }
}
