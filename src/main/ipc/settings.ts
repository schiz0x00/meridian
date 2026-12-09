import { settingsPatchSchema, settingsSchema } from "../../shared/schemas";
import { IPC } from "../../shared/ipc";
import type { Settings } from "../../shared/types";
import { deepMerge } from "../store/store";
import { refreshWindowChrome } from "../window";
import { broadcast, registerHandler, type IpcContext } from "./index";

export function registerSettingsIpc(ctx: IpcContext): void {
  const logger = ctx.logger;

  registerHandler(
    IPC.settingsUpdate,
    settingsPatchSchema,
    (patch) => {
      const current: Settings = ctx.store.data.settings;
      // Deep merge nested objects; validate the final settings before persisting.
      const merged = deepMerge<Settings>(current, patch);
      const validated = settingsSchema.parse(merged);

      ctx.store.update((draft) => {
        draft.settings = validated;
      });
      ctx.store.flush();
      // Apply monitoring changes (incl. pauseWhenHidden) without a restart.
      ctx.metricsService?.syncNow();
      // App-lock security settings take effect immediately too (T8c).
      ctx.lockService?.syncSettings();

      broadcast({ type: "settings:changed", settings: validated });
      // The Windows caption-button overlay is coloured to match the theme.
      refreshWindowChrome();
      // T10d: let the shell (tray) react to tray settings immediately.
      ctx.onSettingsChanged?.(validated);
      return validated;
    },
    { logger },
  );
}
