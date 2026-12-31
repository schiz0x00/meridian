import { contextBridge, ipcRenderer, webUtils } from "electron";
import type { IpcRendererEvent } from "electron";
import {
  EVENT_CHANNEL,
  TERMINAL_DATA_CHANNEL,
  TEST_MODE_ARGUMENT,
} from "../shared/constants";
import { IPC, MeridianError } from "../shared/ipc";
import type {
  IpcResult,
  MeridianApi,
  MeridianEvent,
  SftpUploadPathsResult,
} from "../shared/ipc";
import type { WindowAction } from "../shared/ipc";
import type { SettingsPatch } from "../shared/schemas";
import type {
  DiscoveryScanInput,
  GroupInput,
  KeyGenerateInput,
  KeyImportInput,
  ServerInput,
  ServersCreateManyInput,
  TerminalOpenInput,
  TunnelInput,
  WolWakeInputPayload,
} from "../shared/schemas";
import type { FilePurpose } from "../shared/ipc";
import type {
  AiProviderInput,
  AlertRuleInput,
  AssistantCreateConversationInput,
  AssistantSkillInput,
  AssistantUpdateConversationInput,
  ContainerTemplateInput,
  ProxyProfileInput,
  ProxyTestInput,
  SnippetInput,
} from "../shared/schemas";
import type {
  ContainerAction,
  ContainerRunSpec,
  HostKeyInfo,
  ProcessSignal,
  ScriptRunInput,
} from "../shared/types";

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

/** Convert an IPC terminal-data payload to a fresh Uint8Array, or null. */
function toUint8Array(payload: unknown): Uint8Array | null {
  if (payload instanceof Uint8Array) return Uint8Array.from(payload);
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (ArrayBuffer.isView(payload)) {
    return Uint8Array.from(
      new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength),
    );
  }
  if (Array.isArray(payload) && payload.every((v) => typeof v === "number")) {
    return Uint8Array.from(payload as number[]);
  }
  return null;
}

/**
 * Test-mode drop hook (T5c): when `MERIDIAN_TEST_MODE=1`,
 * `MERIDIAN_TEST_DROP_PATHS` (OS-delimiter-separated) stands in for
 * `webUtils.getPathForFile` results that come back empty — Playwright
 * cannot synthesise OS file drags with real paths, so its synthetic
 * `File`s resolve to these paths instead. Honoured ONLY in test mode;
 * inactive (null) otherwise, leaving production behaviour untouched.
 */
function testDropPaths(): string[] | null {
  if (process.env.MERIDIAN_TEST_MODE !== "1") return null;
  // Set by the main process only for an unpackaged build in test mode.
  if (!process.argv.includes(TEST_MODE_ARGUMENT)) return null;
  const raw = process.env.MERIDIAN_TEST_DROP_PATHS;
  if (raw === undefined || raw.length === 0) return null;
  // OS delimiter: ":" on POSIX, ";" on Windows (process.platform).
  const delimiter = process.platform === "win32" ? ";" : ":";
  return raw.split(delimiter).filter((p) => p.length > 0);
}

/** Final segment of a path, handling both `/` and `\` separators. */
function pathBaseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() ?? trimmed;
}

/**
 * Resolve dropped `File`s to local paths in preload (T5c). Files that do
 * not come from the operating system resolve to "" via
 * `webUtils.getPathForFile` and are skipped (reported by name), unless
 * the test-mode hook supplies a path for them.
 */
function resolveDroppedPaths(files: File[]): {
  paths: string[];
  skipped: { name: string; reason: string }[];
} {
  const testPaths = testDropPaths();
  const paths: string[] = [];
  const skipped: { name: string; reason: string }[] = [];
  files.forEach((file, index) => {
    let localPath = "";
    try {
      localPath = webUtils.getPathForFile(file);
    } catch {
      localPath = "";
    }
    if (localPath === "" && testPaths !== null) {
      localPath =
        testPaths.find((candidate) => pathBaseName(candidate) === file.name) ??
        testPaths[index] ??
        "";
    }
    if (localPath === "") {
      skipped.push({
        name: file.name || "unnamed file",
        reason: "File is not available from the operating system",
      });
    } else {
      paths.push(localPath);
    }
  });
  return { paths, skipped };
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
    exportEncrypted: (input: { passphrase: string }) =>
      invoke(IPC.backupExportEncrypted, input),
    inspectEncrypted: (input: { passphrase: string }) =>
      invoke(IPC.backupInspectEncrypted, input),
    restoreEncrypted: (input: { token: string; mode: "merge" | "replace" }) =>
      invoke(IPC.backupRestoreEncrypted, input),
  },
  /* Security backend (T8c) */
  lock: {
    status: () => invoke(IPC.lockStatus, undefined),
    setPasscode: (input: { current?: string; next: string }) =>
      invoke(IPC.lockSetPasscode, input),
    removePasscode: (input: { current: string }) =>
      invoke(IPC.lockRemovePasscode, input),
    unlock: (input: { passcode: string }) => invoke(IPC.lockUnlock, input),
    lockNow: () => invoke(IPC.lockNow, undefined),
    activity: () => invoke(IPC.lockActivity, undefined),
  },
  audit: {
    list: (input?: {
      limit?: number;
      before?: string | number;
      action?: string;
      outcome?: "ok" | "error";
    }) => invoke(IPC.auditList, input ?? {}),
    clear: () => invoke(IPC.auditClear, undefined),
  },
  /* Secret store passphrase (T12a) */
  secrets: {
    status: () => invoke(IPC.secretsStatus, undefined),
    unlock: (input: { passphrase: string }) => invoke(IPC.secretsUnlock, input),
    changePassphrase: (input: { current: string; next: string }) =>
      invoke(IPC.secretsChangePassphrase, input),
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
    createMany: (input: ServersCreateManyInput) => invoke(IPC.serversCreateMany, input),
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
    signalProcess: (serverId: string, pid: number, signal: ProcessSignal) =>
      invoke(IPC.metricsSignalProcess, { serverId, pid, signal }),
    searchProcesses: (serverId: string, query: string, limit?: number) =>
      invoke(
        IPC.metricsSearchProcesses,
        limit === undefined ? { serverId, query } : { serverId, query, limit },
      ),
  },
  alerts: {
    listRules: () => invoke(IPC.alertsListRules, undefined),
    createRule: (input: AlertRuleInput) => invoke(IPC.alertsCreateRule, input),
    updateRule: (id: string, input: AlertRuleInput) =>
      invoke(IPC.alertsUpdateRule, { id, input }),
    deleteRule: (id: string) => invoke(IPC.alertsDeleteRule, { id }),
    list: () => invoke(IPC.alertsList, undefined),
    acknowledge: (id: string) => invoke(IPC.alertsAcknowledge, { id }),
    clearResolved: () => invoke(IPC.alertsClearResolved, undefined),
  },
  /* Terminal (T4a) */
  terminal: {
    open: (input: TerminalOpenInput) => invoke(IPC.terminalOpen, input),
    write: (sessionId: string, data: string) =>
      invoke(IPC.terminalWrite, { sessionId, data }),
    resize: (sessionId: string, cols: number, rows: number) =>
      invoke(IPC.terminalResize, { sessionId, cols, rows }),
    close: (sessionId: string) => invoke(IPC.terminalClose, { sessionId }),
    list: () => invoke(IPC.terminalList, undefined),
    attach: (sessionId: string) => invoke(IPC.terminalAttach, { sessionId }),
    ack: (sessionId: string, bytes: number) =>
      invoke(IPC.terminalAck, { sessionId, bytes }),
    onData: (
      listener: (sessionId: string, data: Uint8Array, seq?: number) => void,
    ): (() => void) => {
      const handler = (
        _event: IpcRendererEvent,
        sessionId: unknown,
        data: unknown,
        seq: unknown,
      ): void => {
        if (typeof sessionId !== "string") return;
        const bytes = toUint8Array(data);
        if (bytes)
          listener(sessionId, bytes, typeof seq === "number" ? seq : undefined);
      };
      ipcRenderer.on(TERMINAL_DATA_CHANNEL, handler);
      return () => {
        ipcRenderer.removeListener(TERMINAL_DATA_CHANNEL, handler);
      };
    },
  },
  /* SFTP (T5a) */
  sftp: {
    home: (serverId: string) => invoke(IPC.sftpHome, { serverId }),
    list: (serverId: string, path: string) => invoke(IPC.sftpList, { serverId, path }),
    stat: (serverId: string, path: string) => invoke(IPC.sftpStat, { serverId, path }),
    mkdir: (serverId: string, path: string) =>
      invoke(IPC.sftpMkdir, { serverId, path }),
    rename: (serverId: string, from: string, to: string) =>
      invoke(IPC.sftpRename, { serverId, from, to }),
    remove: (serverId: string, path: string, recursive?: boolean) =>
      invoke(IPC.sftpRemove, { serverId, path, recursive: recursive ?? false }),
    chmod: (serverId: string, path: string, mode: number) =>
      invoke(IPC.sftpChmod, { serverId, path, mode }),
    readText: (serverId: string, path: string) =>
      invoke(IPC.sftpReadText, { serverId, path }),
    writeText: (
      serverId: string,
      path: string,
      content: string,
      options?: { expectedModifiedAt?: string; create?: boolean },
    ) =>
      invoke(IPC.sftpWriteText, {
        serverId,
        path,
        content,
        ...(options?.expectedModifiedAt !== undefined
          ? { expectedModifiedAt: options.expectedModifiedAt }
          : {}),
        create: options?.create ?? false,
      }),
    writeTextSudo: (
      serverId: string,
      path: string,
      content: string,
      options?: { expectedModifiedAt?: string },
    ) =>
      invoke(IPC.sftpWriteTextSudo, {
        serverId,
        path,
        content,
        ...(options?.expectedModifiedAt !== undefined
          ? { expectedModifiedAt: options.expectedModifiedAt }
          : {}),
      }),
    upload: (serverId: string, remoteDir: string) =>
      invoke(IPC.sftpUpload, { serverId, remoteDir }),
    uploadDropped: async (
      serverId: string,
      remoteDir: string,
      files: File[],
    ): Promise<SftpUploadPathsResult> => {
      const { paths, skipped } = resolveDroppedPaths(files);
      if (paths.length === 0) {
        return { transfers: [], skipped };
      }
      const result = await invoke<SftpUploadPathsResult>(IPC.sftpUploadPaths, {
        serverId,
        remoteDir,
        paths,
      });
      return { transfers: result.transfers, skipped: [...skipped, ...result.skipped] };
    },
    download: (serverId: string, remotePath: string) =>
      invoke(IPC.sftpDownload, { serverId, remotePath }),
    transfers: () => invoke(IPC.sftpTransfers, undefined),
    cancelTransfer: (id: string) => invoke(IPC.sftpCancelTransfer, { id }),
    clearFinishedTransfers: () => invoke(IPC.sftpClearFinishedTransfers, undefined),
    readPreview: (
      serverId: string,
      path: string,
      options?: { offset?: number; tail?: boolean },
    ) =>
      invoke(IPC.sftpReadPreview, {
        serverId,
        path,
        ...(options?.offset !== undefined ? { offset: options.offset } : {}),
        ...(options?.tail !== undefined ? { tail: options.tail } : {}),
      }),
    listBookmarks: (serverId: string) => invoke(IPC.sftpListBookmarks, { serverId }),
    saveBookmark: (input: {
      serverId: string;
      path: string;
      name?: string;
      kind?: "folder" | "file";
      id?: string;
    }) => invoke(IPC.sftpSaveBookmark, input),
    removeBookmark: (serverId: string, id: string) =>
      invoke(IPC.sftpRemoveBookmark, { serverId, id }),
    listRecent: (serverId: string) => invoke(IPC.sftpListRecent, { serverId }),
    recordRecent: (input: {
      serverId: string;
      path: string;
      kind: "folder" | "file";
    }) => invoke(IPC.sftpRecordRecent, input),
    clearRecent: (serverId: string) => invoke(IPC.sftpClearRecent, { serverId }),
    copy: (input: {
      sourceServerId: string;
      sourcePath: string;
      destinationServerId: string;
      destinationDir: string;
      overwrite?: boolean;
    }) => invoke(IPC.sftpCopy, input),
  },
  /* Containers (T6a) */
  containers: {
    overview: (serverId: string) => invoke(IPC.containersOverview, { serverId }),
    action: (
      serverId: string,
      containerId: string,
      action: ContainerAction,
      options?: { force?: boolean; removeVolumes?: boolean },
    ) =>
      invoke(IPC.containersAction, {
        serverId,
        containerId,
        action,
        force: options?.force ?? false,
        removeVolumes: options?.removeVolumes ?? false,
      }),
    inspect: (serverId: string, containerId: string) =>
      invoke(IPC.containersInspect, { serverId, containerId }),
    logs: (
      serverId: string,
      containerId: string,
      options?: { tail?: number; timestamps?: boolean },
    ) =>
      invoke(IPC.containersLogs, {
        serverId,
        containerId,
        ...(options?.tail !== undefined ? { tail: options.tail } : {}),
        ...(options?.timestamps !== undefined
          ? { timestamps: options.timestamps }
          : {}),
      }),
    followLogs: (
      serverId: string,
      containerId: string,
      options?: { tail?: number; timestamps?: boolean },
    ) =>
      invoke(IPC.containersFollowLogs, {
        serverId,
        containerId,
        ...(options?.tail !== undefined ? { tail: options.tail } : {}),
        ...(options?.timestamps !== undefined
          ? { timestamps: options.timestamps }
          : {}),
      }),
    stopLogs: (streamId: string) => invoke(IPC.containersStopLogs, { streamId }),
    stats: (serverId: string) => invoke(IPC.containersStats, { serverId }),
    images: (serverId: string) => invoke(IPC.containersImages, { serverId }),
    pullImage: (serverId: string, reference: string) =>
      invoke(IPC.containersPullImage, { serverId, reference }),
    removeImage: (serverId: string, imageId: string, force?: boolean) =>
      invoke(IPC.containersRemoveImage, { serverId, imageId, force: force ?? false }),
    volumes: (serverId: string) => invoke(IPC.containersVolumes, { serverId }),
    networks: (serverId: string) => invoke(IPC.containersNetworks, { serverId }),
    system: (serverId: string) => invoke(IPC.containersSystem, { serverId }),
    composeProjects: (serverId: string) =>
      invoke(IPC.containersComposeProjects, { serverId }),
    composeAction: (
      serverId: string,
      project: string,
      action: "up" | "down" | "restart" | "stop",
    ) => invoke(IPC.containersComposeAction, { serverId, project, action }),
    run: (serverId: string, spec: ContainerRunSpec) =>
      invoke(IPC.containersRun, { serverId, spec }),
    listTemplates: () => invoke(IPC.containersListTemplates, undefined),
    saveTemplate: (input: ContainerTemplateInput, id?: string) =>
      invoke(IPC.containersSaveTemplate, id === undefined ? { input } : { input, id }),
    deleteTemplate: (id: string) => invoke(IPC.containersDeleteTemplate, { id }),
    deployTemplate: (id: string, serverIds: string[]) =>
      invoke(IPC.containersDeployTemplate, { id, serverIds }),
  },
  /* Tunnels / WOL / Discovery (T7b) */
  tunnels: {
    list: () => invoke(IPC.tunnelsList, undefined),
    create: (input: TunnelInput) => invoke(IPC.tunnelsCreate, input),
    update: (id: string, input: TunnelInput) =>
      invoke(IPC.tunnelsUpdate, { id, input }),
    remove: (id: string) => invoke(IPC.tunnelsRemove, { id }),
    start: (id: string) => invoke(IPC.tunnelsStart, { id }),
    stop: (id: string) => invoke(IPC.tunnelsStop, { id }),
  },
  wol: {
    wake: (input: WolWakeInputPayload) => invoke(IPC.wolWake, input),
    wakeServer: (serverId: string) => invoke(IPC.wolWakeServer, { serverId }),
  },
  discovery: {
    interfaces: () => invoke(IPC.discoveryInterfaces, undefined),
    scan: (input: DiscoveryScanInput) => invoke(IPC.discoveryScan, input),
    cancel: (scanId: string) => invoke(IPC.discoveryCancel, { scanId }),
  },
  /* Scripts (T7a) */
  scripts: {
    listSnippets: () => invoke(IPC.scriptsListSnippets, undefined),
    saveSnippet: (input: SnippetInput, id?: string) =>
      invoke(IPC.scriptsSaveSnippet, id === undefined ? { input } : { input, id }),
    deleteSnippet: (id: string) => invoke(IPC.scriptsDeleteSnippet, { id }),
    run: (input: ScriptRunInput) => invoke(IPC.scriptsRun, input),
    cancel: (batchId: string, serverId?: string) =>
      invoke(
        IPC.scriptsCancel,
        serverId === undefined ? { batchId } : { batchId, serverId },
      ),
    batches: () => invoke(IPC.scriptsBatches, undefined),
    output: (runId: string) => invoke(IPC.scriptsOutput, { runId }),
    deleteBatch: (batchId: string) => invoke(IPC.scriptsDeleteBatch, { batchId }),
    clearHistory: () => invoke(IPC.scriptsClearHistory, undefined),
  },
  /* Assistant (T8a) */
  assistant: {
    listProviders: () => invoke(IPC.assistantListProviders, undefined),
    saveProvider: (input: AiProviderInput, id?: string) =>
      invoke(IPC.assistantSaveProvider, id === undefined ? { input } : { input, id }),
    deleteProvider: (id: string) => invoke(IPC.assistantDeleteProvider, { id }),
    testProvider: (id: string) => invoke(IPC.assistantTestProvider, { id }),
    listConversations: () => invoke(IPC.assistantListConversations, undefined),
    getConversation: (id: string) => invoke(IPC.assistantGetConversation, { id }),
    createConversation: (input: AssistantCreateConversationInput) =>
      invoke(IPC.assistantCreateConversation, input),
    updateConversation: (
      id: string,
      patch: AssistantUpdateConversationInput["patch"],
    ) => invoke(IPC.assistantUpdateConversation, { id, patch }),
    deleteConversation: (id: string) => invoke(IPC.assistantDeleteConversation, { id }),
    clearConversations: () => invoke(IPC.assistantClearConversations, undefined),
    send: (conversationId: string, text: string) =>
      invoke(IPC.assistantSend, { conversationId, text }),
    stop: (conversationId: string) => invoke(IPC.assistantStop, { conversationId }),
    resolveTool: (requestId: string, decision: "approve" | "deny", note?: string) =>
      invoke(
        IPC.assistantResolveTool,
        note === undefined ? { requestId, decision } : { requestId, decision, note },
      ),
    /* Assistant skills (T11a) */
    listSkills: () => invoke(IPC.assistantListSkills, undefined),
    saveSkill: (input: AssistantSkillInput, id?: string) =>
      invoke(IPC.assistantSaveSkill, id === undefined ? { input } : { input, id }),
    deleteSkill: (id: string) => invoke(IPC.assistantDeleteSkill, { id }),
  },
  /* Proxy profiles (T10e) */
  proxies: {
    list: () => invoke(IPC.proxiesList, undefined),
    save: (
      input: ProxyProfileInput,
      id?: string,
      options?: { clearPassword?: boolean },
    ) =>
      invoke(IPC.proxiesSave, {
        input,
        ...(id === undefined ? {} : { id }),
        clearPassword: options?.clearPassword ?? false,
      }),
    remove: (id: string) => invoke(IPC.proxiesDelete, { id }),
    test: (input: ProxyTestInput) => invoke(IPC.proxiesTest, input),
  },
  /* Interactive sign-in prompts (T12b) */
  auth: {
    respond: (requestId: string, answers: string[]) =>
      invoke(IPC.authRespond, { requestId, answers }),
    cancel: (requestId: string) => invoke(IPC.authCancel, { requestId }),
    signIn: (serverId: string) => invoke(IPC.authSignIn, { serverId }),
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
