import { contextBridge, ipcRenderer } from "electron";
import type { IpcRendererEvent } from "electron";
import { EVENT_CHANNEL } from "../shared/constants";
import { IPC, MeridianError } from "../shared/ipc";
import type { IpcResult, MeridianApi, MeridianEvent } from "../shared/ipc";
import type { WindowAction } from "../shared/ipc";
import type { SettingsPatch } from "../shared/schemas";
import type { FilePurpose } from "../shared/ipc";

/** Unwrap an {@link IpcResult}; throw a `MeridianError` on `{ok:false}`. */
async function invoke<T>(channel: string, payload: unknown): Promise<T> {
  const result = (await ipcRenderer.invoke(channel, payload)) as IpcResult<T>;
  if (result && result.ok === true) {
    return result.data;
  }
  const serialized =
    result && result.ok === false
      ? result.error
      : { code: "INTERNAL" as const, message: "Unknown IPC error" };
  throw new MeridianError(serialized.code, serialized.message, serialized.details);
}

function isMeridianEvent(payload: unknown): payload is MeridianEvent {
  return (
    typeof payload === "object" &&
    payload !== null &&
    typeof (payload as { type?: unknown }).type === "string"
  );
}

const api: MeridianApi = {
  app: {
    bootstrap: () => invoke(IPC.appBootstrap, undefined),
    window: (action: WindowAction) => invoke(IPC.appWindow, action),
    openExternal: (url: string) => invoke(IPC.appOpenExternal, { url }),
    showItemInFolder: (path: string) => invoke(IPC.appShowItemInFolder, { path }),
    quit: () => invoke(IPC.appQuit, undefined),
  },
  settings: {
    update: (patch: SettingsPatch) => invoke(IPC.settingsUpdate, patch),
  },
  logs: {
    list: (limit?: number) =>
      invoke(IPC.logsList, limit === undefined ? {} : { limit }),
    clear: () => invoke(IPC.logsClear, undefined),
    openFolder: () => invoke(IPC.logsOpenFolder, undefined),
  },
  backup: {
    exportConfig: () => invoke(IPC.backupExportConfig, undefined),
    importConfig: (mode?: "merge" | "replace") =>
      invoke(IPC.backupImportConfig, { mode: mode ?? "merge" }),
  },
  shell: {
    pickFile: (purpose: FilePurpose, multiple?: boolean) =>
      invoke(IPC.shellPickFile, { purpose, multiple: multiple ?? false }),
    pickSaveFile: (purpose: FilePurpose, defaultName?: string) =>
      invoke(IPC.shellPickSaveFile, { purpose, defaultName }),
  },
  test: {
    ping: () => invoke(IPC.testPing, undefined),
  },
  onEvent: (listener: (event: MeridianEvent) => void): (() => void) => {
    const handler = (_event: IpcRendererEvent, payload: unknown): void => {
      if (isMeridianEvent(payload)) listener(payload);
    };
    ipcRenderer.on(EVENT_CHANNEL, handler);
    return () => {
      ipcRenderer.removeListener(EVENT_CHANNEL, handler);
    };
  },
};

// Freeze recursively so the renderer cannot mutate the bridge.
function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

contextBridge.exposeInMainWorld("meridian", deepFreeze(api));
