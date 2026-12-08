import { contextBridge, ipcRenderer } from "electron";
import type { IpcRendererEvent } from "electron";
import { EVENT_CHANNEL } from "../shared/constants";
import { IPC, MeridianError } from "../shared/ipc";
import type { IpcResult, MeridianApi, MeridianEvent } from "../shared/ipc";
import type { WindowAction } from "../shared/ipc";
import type { SettingsPatch } from "../shared/schemas";
import type {
  GroupInput,
  KeyGenerateInput,
  KeyImportInput,
  ServerInput,
} from "../shared/schemas";
import type { FilePurpose } from "../shared/ipc";
import type { HostKeyInfo } from "../shared/types";

/**
 * Unwrap an {@link IpcResult}; on `{ok:false}` throw a plain `Error` with a
 * `CODE: message` prefix. contextBridge drops custom Error properties, so the
 * renderer parses the leading `CODE: ` (see renderer `toMeridianError`).
 */
async function invoke<T>(channel: string, payload: unknown): Promise<T> {
  const result = (await ipcRenderer.invoke(channel, payload)) as IpcResult<T>;
  if (result && result.ok === true) {
    return result.data;
  }
  const serialized =
    result && result.ok === false
      ? result.error
      : { code: "INTERNAL" as const, message: "Unknown IPC error" };
  // Build a typed error internally, then rethrow across contextBridge as a
  // plain Error: contextBridge drops custom Error properties. The renderer
  // parses the leading `CODE: ` prefix.
  const typed = new MeridianError(
    serialized.code,
    serialized.message,
    serialized.details,
  );
  throw new Error(`${typed.code}: ${typed.message}`);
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
  servers: {
    list: () => invoke(IPC.serversList, undefined),
    create: (input: ServerInput) => invoke(IPC.serversCreate, input),
    update: (
      id: string,
      input: ServerInput,
      options?: { clearPassword?: boolean; clearPassphrase?: boolean },
    ) =>
      invoke(IPC.serversUpdate, {
        id,
        input,
        clearPassword: options?.clearPassword ?? false,
        clearPassphrase: options?.clearPassphrase ?? false,
      }),
    remove: (id: string) => invoke(IPC.serversDelete, { id }),
    duplicate: (id: string, name?: string) =>
      invoke(IPC.serversDuplicate, name === undefined ? { id } : { id, name }),
    test: (input: ServerInput & { serverId?: string }) =>
      invoke(IPC.serversTest, input),
  },
  groups: {
    create: (input: GroupInput) => invoke(IPC.groupsCreate, input),
    update: (id: string, input: GroupInput) => invoke(IPC.groupsUpdate, { id, input }),
    remove: (id: string) => invoke(IPC.groupsDelete, { id }),
  },
  keys: {
    list: () => invoke(IPC.keysList, undefined),
    generate: (input: KeyGenerateInput) => invoke(IPC.keysGenerate, input),
    import: (input: KeyImportInput) => invoke(IPC.keysImport, input),
    remove: (id: string) => invoke(IPC.keysDelete, { id }),
    install: (keyId: string, serverId: string) =>
      invoke(IPC.keysInstall, { keyId, serverId }),
  },
  hostKeys: {
    list: () => invoke(IPC.hostKeysList, undefined),
    accept: (hostKey: HostKeyInfo, replace?: boolean) =>
      invoke(IPC.hostKeysAccept, { hostKey, replace: replace ?? false }),
    remove: (host: string, port: number, keyType: string) =>
      invoke(IPC.hostKeysRemove, { host, port, keyType }),
  },
  metrics: {
    snapshot: () => invoke(IPC.metricsSnapshot, undefined),
    history: (serverId: string) => invoke(IPC.metricsHistory, { serverId }),
    refresh: (serverId?: string) =>
      invoke(IPC.metricsRefresh, serverId === undefined ? {} : { serverId }),
    setPaused: (paused: boolean) => invoke(IPC.metricsSetPaused, { paused }),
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
