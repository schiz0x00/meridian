import type {
  AiProviderInput,
  AlertRuleInput,
  AssistantCreateConversationInput,
  AssistantSkillInput,
  AssistantUpdateConversationInput,
  ContainerTemplateInput,
  DiscoveryScanInput,
  FilePurpose,
  GroupInput,
  KeyGenerateInput,
  KeyImportInput,
  ServerInput,
  ServersCreateManyInput,
  SettingsPatch,
  TunnelInput,
  ProxyProfileInput,
  ProxyTestInput,
  SnippetInput,
  WindowAction,
  WolWakeInputPayload,
} from "./schemas";
import type {
  AiProviderSnapshot,
  AiProviderTestResult,
  AlertEvent,
  AlertRule,
  AssistantConversationSummary,
  AssistantConversationView,
  AssistantSkill,
  AssistantToolCall,
  AuthPromptRequest,
  AssistantTurnStatus,
  AssistantUsage,
  AuditEntry,
  BootstrapSnapshot,
  ComposeProject,
  ContainerAction,
  ContainerLogs,
  ContainerOverview,
  ContainerRunSpec,
  ContainerStats,
  ContainerTemplate,
  DockerImage,
  DockerNetwork,
  DockerSystemInfo,
  DockerVolume,
  Group,
  HostKeyInfo,
  KeyInstallResult,
  LockStatus,
  LockUnlockResult,
  SecretsStatus,
  SecretsUnlockResult,
  KeyMeta,
  KnownHostSnapshot,
  LogEntry,
  MetricHistoryPoint,
  MonitoringState,
  ProcessInfo,
  ProcessSignal,
  ProxySnapshot,
  ProxyTestResult,
  ServerRuntimeSnapshot,
  ServerSnapshot,
  ScriptBatch,
  ScriptOutputResult,
  ScriptRunInput,
  ServerTestResult,
  Snippet,
  Settings,
  DiscoveredHost,
  DiscoveryInterface,
  TerminalSession,
  SftpBookmark,
  TerminalAttachResult,
  SftpEntry,
  SftpListing,
  SftpPreviewResult,
  SftpRecentEntry,
  SftpTextFile,
  TemplateDeployResult,
  ToastPayload,
  TransferSnapshot,
  TunnelSnapshot,
  WolWakeResult,
} from "./types";

/* -------------------------------------------------------------------------- */
/* Channels                                                                    */
/* -------------------------------------------------------------------------- */

export const IPC = {
  appBootstrap: "app:bootstrap",
  appWindow: "app:window",
  appOpenExternal: "app:openExternal",
  appShowItemInFolder: "app:showItemInFolder",
  appQuit: "app:quit",
  settingsUpdate: "settings:update",
  logsList: "logs:list",
  logsClear: "logs:clear",
  logsOpenFolder: "logs:openFolder",
  backupExportConfig: "backup:exportConfig",
  backupImportConfig: "backup:importConfig",
  shellPickFile: "shell:pickFile",
  shellPickSaveFile: "shell:pickSaveFile",
  testPing: "test:ping",
  serversList: "servers:list",
  serversCreate: "servers:create",
  serversCreateMany: "servers:createMany",
  serversUpdate: "servers:update",
  serversDelete: "servers:delete",
  serversDuplicate: "servers:duplicate",
  serversTest: "servers:test",
  groupsCreate: "groups:create",
  groupsUpdate: "groups:update",
  groupsDelete: "groups:delete",
  keysList: "keys:list",
  keysGenerate: "keys:generate",
  keysImport: "keys:import",
  keysDelete: "keys:delete",
  keysInstall: "keys:install",
  hostKeysList: "hostKeys:list",
  hostKeysAccept: "hostKeys:accept",
  hostKeysRemove: "hostKeys:remove",
  metricsSnapshot: "metrics:snapshot",
  metricsHistory: "metrics:history",
  metricsRefresh: "metrics:refresh",
  metricsSetPaused: "metrics:setPaused",
  metricsSearchProcesses: "metrics:searchProcesses",
  /* Terminal (T4a) */
  terminalOpen: "terminal:open",
  terminalWrite: "terminal:write",
  terminalResize: "terminal:resize",
  terminalClose: "terminal:close",
  terminalList: "terminal:list",
  terminalAck: "terminal:ack",
  /* T10b: re-attach after renderer reload/unlock; returns replay buffer. */
  terminalAttach: "terminal:attach",
  metricsSignalProcess: "metrics:signalProcess",
  alertsListRules: "alerts:listRules",
  alertsCreateRule: "alerts:createRule",
  alertsUpdateRule: "alerts:updateRule",
  alertsDeleteRule: "alerts:deleteRule",
  alertsList: "alerts:list",
  alertsAcknowledge: "alerts:acknowledge",
  alertsClearResolved: "alerts:clearResolved",
  /* SFTP (T5a) */
  sftpHome: "sftp:home",
  sftpList: "sftp:list",
  sftpStat: "sftp:stat",
  sftpMkdir: "sftp:mkdir",
  sftpRename: "sftp:rename",
  sftpRemove: "sftp:remove",
  sftpChmod: "sftp:chmod",
  sftpReadText: "sftp:readText",
  sftpWriteText: "sftp:writeText",
  sftpWriteTextSudo: "sftp:writeTextSudo",
  sftpUpload: "sftp:upload",
  sftpUploadPaths: "sftp:uploadPaths",
  sftpDownload: "sftp:download",
  sftpTransfers: "sftp:transfers",
  sftpCancelTransfer: "sftp:cancelTransfer",
  sftpClearFinishedTransfers: "sftp:clearFinishedTransfers",
  /* Files extras (T10c) */
  sftpReadPreview: "sftp:readPreview",
  sftpListBookmarks: "sftp:listBookmarks",
  sftpSaveBookmark: "sftp:saveBookmark",
  sftpRemoveBookmark: "sftp:removeBookmark",
  sftpListRecent: "sftp:listRecent",
  sftpRecordRecent: "sftp:recordRecent",
  sftpClearRecent: "sftp:clearRecent",
  sftpCopy: "sftp:copy",
  /* Containers (T6a) */
  containersOverview: "containers:overview",
  containersAction: "containers:action",
  containersInspect: "containers:inspect",
  containersLogs: "containers:logs",
  containersFollowLogs: "containers:followLogs",
  containersStopLogs: "containers:stopLogs",
  containersStats: "containers:stats",
  containersImages: "containers:images",
  containersPullImage: "containers:pullImage",
  containersRemoveImage: "containers:removeImage",
  containersVolumes: "containers:volumes",
  containersNetworks: "containers:networks",
  containersSystem: "containers:system",
  containersComposeProjects: "containers:composeProjects",
  containersComposeAction: "containers:composeAction",
  containersRun: "containers:run",
  containersListTemplates: "containers:listTemplates",
  containersSaveTemplate: "containers:saveTemplate",
  containersDeleteTemplate: "containers:deleteTemplate",
  containersDeployTemplate: "containers:deployTemplate",
  /* Tunnels / WOL / Discovery (T7b) */
  tunnelsList: "tunnels:list",
  tunnelsCreate: "tunnels:create",
  tunnelsUpdate: "tunnels:update",
  tunnelsRemove: "tunnels:remove",
  tunnelsStart: "tunnels:start",
  tunnelsStop: "tunnels:stop",
  wolWake: "wol:wake",
  wolWakeServer: "wol:wakeServer",
  discoveryInterfaces: "discovery:interfaces",
  discoveryScan: "discovery:scan",
  discoveryCancel: "discovery:cancel",
  /* Scripts (T7a) */
  scriptsListSnippets: "scripts:listSnippets",
  scriptsSaveSnippet: "scripts:saveSnippet",
  scriptsDeleteSnippet: "scripts:deleteSnippet",
  scriptsRun: "scripts:run",
  scriptsCancel: "scripts:cancel",
  scriptsBatches: "scripts:batches",
  scriptsOutput: "scripts:output",
  scriptsDeleteBatch: "scripts:deleteBatch",
  scriptsClearHistory: "scripts:clearHistory",
  /* Assistant (T8a) */
  assistantListProviders: "assistant:listProviders",
  assistantSaveProvider: "assistant:saveProvider",
  assistantDeleteProvider: "assistant:deleteProvider",
  assistantTestProvider: "assistant:testProvider",
  assistantListConversations: "assistant:listConversations",
  assistantGetConversation: "assistant:getConversation",
  assistantCreateConversation: "assistant:createConversation",
  assistantUpdateConversation: "assistant:updateConversation",
  assistantDeleteConversation: "assistant:deleteConversation",
  assistantClearConversations: "assistant:clearConversations",
  assistantSend: "assistant:send",
  assistantStop: "assistant:stop",
  assistantResolveTool: "assistant:resolveTool",
  /* Assistant skills (T11a) */
  assistantListSkills: "assistant:listSkills",
  assistantSaveSkill: "assistant:saveSkill",
  assistantDeleteSkill: "assistant:deleteSkill",
  /* Security backend (T8c): app lock */
  lockStatus: "lock:status",
  lockSetPasscode: "lock:setPasscode",
  lockRemovePasscode: "lock:removePasscode",
  lockUnlock: "lock:unlock",
  lockNow: "lock:lockNow",
  lockActivity: "lock:activity",
  /* Security backend (T8c): encrypted backup (additive to the plain pair) */
  backupExportEncrypted: "backup:exportEncrypted",
  backupInspectEncrypted: "backup:inspectEncrypted",
  backupRestoreEncrypted: "backup:restoreEncrypted",
  /* Security backend (T8c): audit log */
  auditList: "audit:list",
  auditClear: "audit:clear",
  /* Secret store passphrase (T12a) */
  secretsStatus: "secrets:status",
  secretsUnlock: "secrets:unlock",
  secretsChangePassphrase: "secrets:changePassphrase",
  /* Proxy profiles (T10e) */
  proxiesList: "proxies:list",
  proxiesSave: "proxies:save",
  proxiesDelete: "proxies:delete",
  proxiesTest: "proxies:test",
  /* Interactive sign-in prompts (T12b) */
  authRespond: "auth:respond",
  authCancel: "auth:cancel",
  authSignIn: "auth:signIn",
} as const;

export type IpcChannel = (typeof IPC)[keyof typeof IPC];

/* -------------------------------------------------------------------------- */
/* Errors                                                                      */
/* -------------------------------------------------------------------------- */

export type ErrorCode =
  | "VALIDATION"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "TIMEOUT"
  | "NETWORK"
  | "AUTH_FAILED"
  | "HOST_KEY_UNKNOWN"
  | "HOST_KEY_MISMATCH"
  | "SFTP_NOT_FOUND"
  | "PERMISSION_DENIED"
  | "DOCKER_UNAVAILABLE"
  | "CANCELLED"
  | "LOCKED"
  | "DECRYPT_FAILED"
  | "UNSUPPORTED"
  | "QUOTA"
  /* Assistant (T8a, additive): provider HTTP 429. */
  | "RATE_LIMITED"
  | "INTERNAL";

export interface SerializedError {
  code: ErrorCode;
  message: string;
  details?: unknown;
}

export class MeridianError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "MeridianError";
    this.code = code;
    this.details = details;
  }

  toJSON(): SerializedError {
    return { code: this.code, message: this.message, details: this.details };
  }
}

export function isMeridianError(value: unknown): value is MeridianError {
  return value instanceof MeridianError;
}

/* -------------------------------------------------------------------------- */
/* Envelope                                                                    */
/* -------------------------------------------------------------------------- */

export type IpcResult<T> =
  { ok: true; data: T } | { ok: false; error: SerializedError };

/* -------------------------------------------------------------------------- */
/* Events                                                                      */
/* -------------------------------------------------------------------------- */

export type MeridianEvent =
  | { type: "settings:changed"; settings: Settings }
  | { type: "toast"; toast: ToastPayload }
  | { type: "monitoring:state"; state: MonitoringState }
  | { type: "servers:changed"; servers: ServerSnapshot[] }
  | { type: "groups:changed"; groups: Group[] }
  | { type: "keys:changed"; keys: KeyMeta[] }
  | { type: "hostkeys:changed"; knownHosts: KnownHostSnapshot[] }
  | {
      type: "metrics:update";
      runtime: ServerRuntimeSnapshot;
      point: MetricHistoryPoint | null;
    }
  /* Terminal (T4a) */
  | { type: "terminal:sessions"; sessions: TerminalSession[] }
  | {
      type: "terminal:exit";
      sessionId: string;
      reason: "closed" | "disconnected" | "error";
      exitCode?: number;
      message?: string;
    }
  /* Alerts */
  | { type: "alerts:rules"; rules: AlertRule[] }
  | { type: "alerts:changed"; alerts: AlertEvent[]; activeCount: number }
  /* SFTP (T5a) */
  | { type: "sftp:transfer"; transfer: TransferSnapshot }
  /* Containers (T6a) */
  | { type: "containers:log"; streamId: string; chunk: string }
  | {
      type: "containers:logEnd";
      streamId: string;
      reason: "stopped" | "exited" | "error";
      message?: string;
    }
  | { type: "containers:templates"; templates: ContainerTemplate[] }
  /* Tunnels / Discovery (T7b) */
  | { type: "tunnels:changed"; tunnels: TunnelSnapshot[] }
  | {
      type: "discovery:progress";
      scanId: string;
      scanned: number;
      total: number;
      found: DiscoveredHost[];
    }
  | {
      type: "discovery:done";
      scanId: string;
      found: DiscoveredHost[];
      cancelled: boolean;
    }
  /* Scripts (T7a) */
  | { type: "scripts:snippets"; snippets: Snippet[] }
  | { type: "scripts:batch"; batch: ScriptBatch }
  | { type: "scripts:output"; runId: string; batchId: string; chunk: string }
  /* Assistant (T8a) */
  | { type: "assistant:providers"; providers: AiProviderSnapshot[] }
  | { type: "assistant:conversations"; conversations: AssistantConversationSummary[] }
  | {
      type: "assistant:delta";
      conversationId: string;
      turnId: string;
      kind: "text" | "thinking";
      text: string;
    }
  | {
      type: "assistant:tool";
      conversationId: string;
      turnId: string;
      call: AssistantToolCall;
    }
  | {
      type: "assistant:turn";
      conversationId: string;
      turnId: string;
      status: AssistantTurnStatus;
      error?: string;
      usage?: AssistantUsage;
    }
  | { type: "assistant:conversation"; conversation: AssistantConversationView }
  /* Assistant skills (T11a) */
  | { type: "assistant:skills"; skills: AssistantSkill[] }
  /* Security backend (T8c) */
  | { type: "lock:state"; status: LockStatus }
  /* Secret store (T12a): emitted after a successful passphrase unlock so
     the renderer re-reads bootstrap and startup secret reads resume. */
  | { type: "secrets:state"; status: SecretsStatus }
  /* Native window state the title bar lays itself out around. */
  | { type: "window:state"; fullscreen: boolean }
  | { type: "audit:appended"; entry: AuditEntry }
  /* Proxy profiles (T10e) */
  | { type: "proxies:changed"; proxies: ProxySnapshot[] }
  /* Native shell (T10d): application-menu actions and notification clicks.
     Actions are handled by the renderer via its existing navigation/actions;
     `alertId`/`batchId` carry notification-click navigation targets. */
  /* Interactive sign-in prompts (T12b): server text only, never secrets. */
  | ({ type: "auth:prompt" } & AuthPromptRequest)
  | { type: "auth:done"; requestId: string }
  | {
      type: "menu:action";
      action: MenuActionId;
      alertId?: string;
      batchId?: string;
      serverId?: string;
    };

/** Enumerated native-menu / notification actions (T10d). */
export type MenuActionId =
  | "new-terminal"
  | "command-palette"
  | "settings"
  | "lock-now"
  | "reload"
  | "devtools"
  | "open-alert"
  | "open-batch";

/* -------------------------------------------------------------------------- */
/* Results                                                                     */
/* -------------------------------------------------------------------------- */

export interface WindowActionResult {
  maximized: boolean;
}

/** Fleet (T10a): result of `servers:createMany`. */
export interface ServersCreateManyResult {
  created: ServerSnapshot[];
  skipped: { line: number; reason: string }[];
}

export interface BackupExportResult {
  canceled: boolean;
  path?: string;
}

/** One dropped path the main process refused to upload (T5c). */
export interface SftpUploadSkipped {
  name: string;
  reason: string;
}

/** Result of a drag-and-drop upload (T5c): queued transfers + skipped items. */
export interface SftpUploadPathsResult {
  transfers: TransferSnapshot[];
  skipped: SftpUploadSkipped[];
}

export interface BackupImportCounts {
  servers: number;
  groups: number;
  keys: number;
  snippets: number;
  containerTemplates: number;
  tunnels: number;
  alertRules: number;
  proxyProfiles: number;
  /* Assistant (T8a, additive optional). */
  assistantProviders?: number;
  assistantConversations?: number;
  /* Assistant skills (T11a, additive optional). */
  assistantSkills?: number;
}

export interface BackupImportResult {
  canceled: boolean;
  mode: "merge" | "replace";
  imported?: BackupImportCounts;
}

/* -------------------------------------------------------------------------- */
/* Encrypted backup + audit results (T8c)                                      */
/* -------------------------------------------------------------------------- */

/** Per-collection record counts carried by an encrypted backup. */
export interface BackupCounts {
  servers: number;
  groups: number;
  keys: number;
  snippets: number;
  containerTemplates: number;
  tunnels: number;
  alertRules: number;
  proxyProfiles: number;
  providers: number;
  knownHosts: number;
  secrets: number;
  /** Files extras (T10c r1, additive optional): bookmark count. */
  bookmarks?: number;
  /** Assistant skills (T11a, additive optional): skill count. */
  assistantSkills?: number;
}

export interface BackupExportEncryptedResult {
  canceled: boolean;
  path?: string;
  counts?: BackupCounts;
}

export interface BackupInspectEncryptedResult {
  canceled: boolean;
  /** Single-use token (5-minute TTL) identifying the decrypted backup in main. */
  token?: string;
  createdAt?: string;
  appVersion?: string;
  counts?: BackupCounts;
}

/**
 * Restore outcome. The flat count fields mirror `imported` for convenience;
 * `skipped` reports records a merge left untouched because their id already
 * existed locally.
 */
export interface BackupRestoreEncryptedResult extends BackupCounts {
  mode: "merge" | "replace";
  imported: BackupCounts;
  skipped: BackupCounts;
}

/** Input for `audit.list`. `before` is an ISO timestamp or epoch milliseconds. */
export interface AuditListInput {
  limit?: number;
  before?: string | number;
  action?: string;
  outcome?: "ok" | "error";
}

/* -------------------------------------------------------------------------- */
/* Preload API                                                                 */
/* -------------------------------------------------------------------------- */

export interface MeridianApi {
  readonly app: {
    bootstrap(): Promise<BootstrapSnapshot>;
    window(action: WindowAction): Promise<WindowActionResult>;
    openExternal(url: string): Promise<void>;
    showItemInFolder(path: string): Promise<void>;
    quit(): Promise<void>;
  };
  readonly settings: {
    update(patch: SettingsPatch): Promise<Settings>;
  };
  readonly logs: {
    list(limit?: number): Promise<LogEntry[]>;
    clear(): Promise<void>;
    openFolder(): Promise<void>;
  };
  readonly backup: {
    exportConfig(): Promise<BackupExportResult>;
    importConfig(mode?: "merge" | "replace"): Promise<BackupImportResult>;
    exportEncrypted(input: {
      passphrase: string;
    }): Promise<BackupExportEncryptedResult>;
    inspectEncrypted(input: {
      passphrase: string;
    }): Promise<BackupInspectEncryptedResult>;
    restoreEncrypted(input: {
      token: string;
      mode: "merge" | "replace";
    }): Promise<BackupRestoreEncryptedResult>;
  };
  /* Security backend (T8c) */
  readonly lock: {
    status(): Promise<LockStatus>;
    setPasscode(input: { current?: string; next: string }): Promise<LockStatus>;
    removePasscode(input: { current: string }): Promise<LockStatus>;
    unlock(input: { passcode: string }): Promise<LockUnlockResult>;
    lockNow(): Promise<LockStatus>;
    activity(): Promise<void>;
  };
  readonly audit: {
    list(input?: AuditListInput): Promise<AuditEntry[]>;
    clear(): Promise<void>;
  };
  /* Secret store passphrase (T12a) */
  readonly secrets: {
    status(): Promise<SecretsStatus>;
    unlock(input: { passphrase: string }): Promise<SecretsUnlockResult>;
    changePassphrase(input: {
      current: string;
      next: string;
    }): Promise<SecretsUnlockResult>;
  };
  readonly shell: {
    pickFile(purpose: FilePurpose, multiple?: boolean): Promise<string[]>;
    pickSaveFile(purpose: FilePurpose, defaultName?: string): Promise<string | null>;
  };
  readonly test: {
    ping(): Promise<{ pong: true; now: number }>;
  };
  readonly servers: {
    list(): Promise<ServerSnapshot[]>;
    create(input: ServerInput): Promise<ServerSnapshot>;
    createMany(input: ServersCreateManyInput): Promise<ServersCreateManyResult>;
    update(
      id: string,
      input: ServerInput,
      options?: { clearPassword?: boolean; clearPassphrase?: boolean },
    ): Promise<ServerSnapshot>;
    remove(id: string): Promise<{ deleted: true }>;
    duplicate(id: string, name?: string): Promise<ServerSnapshot>;
    test(input: ServerInput & { serverId?: string }): Promise<ServerTestResult>;
  };
  readonly groups: {
    create(input: GroupInput): Promise<Group>;
    update(id: string, input: GroupInput): Promise<Group>;
    remove(id: string): Promise<{ deleted: true }>;
  };
  readonly keys: {
    list(): Promise<KeyMeta[]>;
    generate(input: KeyGenerateInput): Promise<KeyMeta>;
    import(input: KeyImportInput): Promise<KeyMeta>;
    remove(id: string): Promise<{ deleted: true }>;
    install(keyId: string, serverId: string): Promise<KeyInstallResult>;
  };
  readonly hostKeys: {
    list(): Promise<KnownHostSnapshot[]>;
    accept(hostKey: HostKeyInfo, replace?: boolean): Promise<KnownHostSnapshot>;
    remove(host: string, port: number, keyType: string): Promise<{ removed: boolean }>;
  };
  readonly metrics: {
    snapshot(): Promise<ServerRuntimeSnapshot[]>;
    history(serverId: string): Promise<MetricHistoryPoint[]>;
    refresh(serverId?: string): Promise<void>;
    setPaused(paused: boolean): Promise<MonitoringState>;
    /* Process signals */
    signalProcess(
      serverId: string,
      pid: number,
      signal: ProcessSignal,
    ): Promise<{ delivered: true }>;
    /** On-demand search over all processes (not just the top-200 sample). */
    searchProcesses(
      serverId: string,
      query: string,
      limit?: number,
    ): Promise<ProcessInfo[]>;
  };
  /* Alerts */
  readonly alerts: {
    listRules(): Promise<AlertRule[]>;
    createRule(input: AlertRuleInput): Promise<AlertRule>;
    updateRule(id: string, input: AlertRuleInput): Promise<AlertRule>;
    deleteRule(id: string): Promise<{ deleted: true }>;
    list(): Promise<AlertEvent[]>;
    acknowledge(id: string): Promise<AlertEvent>;
    clearResolved(): Promise<{ removed: number }>;
  };
  /* Terminal (T4a) */
  readonly terminal: {
    open(input: {
      serverId: string;
      cols: number;
      rows: number;
      sessionMode?: "plain" | "tmux" | "zellij";
      sessionName?: string;
    }): Promise<TerminalSession>;
    /** T10b: re-attach to a live/just-ended session; returns bounded replay. */
    attach(sessionId: string): Promise<TerminalAttachResult>;
    write(sessionId: string, data: string): Promise<void>;
    resize(sessionId: string, cols: number, rows: number): Promise<void>;
    close(sessionId: string): Promise<void>;
    list(): Promise<TerminalSession[]>;
    /**
     * Flow control: report `bytes` of output the renderer has processed.
     * Acks for unknown/ended sessions resolve silently; over-acking clamps
     * to zero outstanding. A UI that never acks stalls after ~2 MiB.
     */
    ack(sessionId: string, bytes: number): Promise<void>;
    /**
     * Raw output bytes for every session owned by this window. `seq` (T10b)
     * is the stream byte offset where this chunk starts; chunks arrive in
     * order, so a re-attaching renderer can de-duplicate replay vs live.
     */
    onData(
      listener: (sessionId: string, data: Uint8Array, seq?: number) => void,
    ): () => void;
  };
  /* SFTP (T5a) */
  readonly sftp: {
    /** realpath(".") */
    home(serverId: string): Promise<string>;
    list(serverId: string, path: string): Promise<SftpListing>;
    stat(serverId: string, path: string): Promise<SftpEntry>;
    mkdir(serverId: string, path: string): Promise<void>;
    rename(serverId: string, from: string, to: string): Promise<void>;
    remove(serverId: string, path: string, recursive?: boolean): Promise<void>;
    chmod(serverId: string, path: string, mode: number): Promise<void>;
    readText(serverId: string, path: string): Promise<SftpTextFile>;
    writeText(
      serverId: string,
      path: string,
      content: string,
      options?: { expectedModifiedAt?: string; create?: boolean },
    ): Promise<SftpEntry>;
    /**
     * Replace an existing text file through sudo, keeping its owner and mode.
     * Main asks for the sudo password itself if one is needed.
     */
    writeTextSudo(
      serverId: string,
      path: string,
      content: string,
      options?: { expectedModifiedAt?: string },
    ): Promise<SftpEntry>;
    /** Opens a file picker in main. */
    upload(serverId: string, remoteDir: string): Promise<TransferSnapshot[]>;
    /**
     * Upload files dropped from the desktop. Path resolution happens in
     * preload (`webUtils.getPathForFile`); the renderer never sees local
     * paths and cannot invoke the underlying channel with paths of its
     * own choosing — this method only accepts `File` objects.
     */
    uploadDropped(
      serverId: string,
      remoteDir: string,
      files: File[],
    ): Promise<SftpUploadPathsResult>;
    /** Opens a save dialog in main; null if cancelled. */
    download(serverId: string, remotePath: string): Promise<TransferSnapshot | null>;
    transfers(): Promise<TransferSnapshot[]>;
    cancelTransfer(id: string): Promise<void>;
    clearFinishedTransfers(): Promise<void>;
    /* Files extras (T10c) */
    readPreview(
      serverId: string,
      path: string,
      options?: { offset?: number; tail?: boolean },
    ): Promise<SftpPreviewResult>;
    listBookmarks(serverId: string): Promise<SftpBookmark[]>;
    saveBookmark(input: {
      serverId: string;
      path: string;
      name?: string;
      kind?: "folder" | "file";
      id?: string;
    }): Promise<SftpBookmark>;
    removeBookmark(serverId: string, id: string): Promise<void>;
    listRecent(serverId: string): Promise<SftpRecentEntry[]>;
    recordRecent(input: {
      serverId: string;
      path: string;
      kind: "folder" | "file";
    }): Promise<void>;
    clearRecent(serverId: string): Promise<void>;
    copy(input: {
      sourceServerId: string;
      sourcePath: string;
      destinationServerId: string;
      destinationDir: string;
      overwrite?: boolean;
    }): Promise<TransferSnapshot>;
  };
  /* Containers (T6a) */
  readonly containers: {
    overview(serverId: string): Promise<ContainerOverview>;
    action(
      serverId: string,
      containerId: string,
      action: ContainerAction,
      options?: { force?: boolean; removeVolumes?: boolean },
    ): Promise<void>;
    inspect(serverId: string, containerId: string): Promise<string>;
    logs(
      serverId: string,
      containerId: string,
      options?: { tail?: number; timestamps?: boolean },
    ): Promise<ContainerLogs>;
    followLogs(
      serverId: string,
      containerId: string,
      options?: { tail?: number; timestamps?: boolean },
    ): Promise<{ streamId: string }>;
    stopLogs(streamId: string): Promise<void>;
    stats(serverId: string): Promise<ContainerStats[]>;
    images(serverId: string): Promise<DockerImage[]>;
    pullImage(serverId: string, reference: string): Promise<{ output: string }>;
    removeImage(serverId: string, imageId: string, force?: boolean): Promise<void>;
    volumes(serverId: string): Promise<DockerVolume[]>;
    networks(serverId: string): Promise<DockerNetwork[]>;
    system(serverId: string): Promise<DockerSystemInfo>;
    composeProjects(serverId: string): Promise<ComposeProject[]>;
    composeAction(
      serverId: string,
      project: string,
      action: "up" | "down" | "restart" | "stop",
    ): Promise<{ output: string }>;
    run(serverId: string, spec: ContainerRunSpec): Promise<{ containerId: string }>;
    listTemplates(): Promise<ContainerTemplate[]>;
    saveTemplate(
      input: ContainerTemplateInput,
      id?: string,
    ): Promise<ContainerTemplate>;
    deleteTemplate(id: string): Promise<void>;
    deployTemplate(id: string, serverIds: string[]): Promise<TemplateDeployResult[]>;
  };
  /* Tunnels / WOL / Discovery (T7b) */
  readonly tunnels: {
    list(): Promise<TunnelSnapshot[]>;
    create(input: TunnelInput): Promise<TunnelSnapshot>;
    update(id: string, input: TunnelInput): Promise<TunnelSnapshot>;
    remove(id: string): Promise<void>;
    start(id: string): Promise<TunnelSnapshot>;
    stop(id: string): Promise<TunnelSnapshot>;
  };
  readonly wol: {
    wake(input: WolWakeInputPayload): Promise<WolWakeResult>;
    wakeServer(serverId: string): Promise<WolWakeResult>;
  };
  readonly discovery: {
    interfaces(): Promise<DiscoveryInterface[]>;
    scan(input: DiscoveryScanInput): Promise<{ scanId: string }>;
    cancel(scanId: string): Promise<void>;
  };
  /* Scripts (T7a) */
  readonly scripts: {
    listSnippets(): Promise<Snippet[]>;
    saveSnippet(input: SnippetInput, id?: string): Promise<Snippet>;
    deleteSnippet(id: string): Promise<void>;
    run(input: ScriptRunInput): Promise<ScriptBatch>;
    cancel(batchId: string, serverId?: string): Promise<void>;
    batches(): Promise<ScriptBatch[]>;
    output(runId: string): Promise<ScriptOutputResult>;
    deleteBatch(batchId: string): Promise<void>;
    clearHistory(): Promise<{ removed: number }>;
  };
  /* Assistant (T8a) */
  readonly assistant: {
    listProviders(): Promise<AiProviderSnapshot[]>;
    saveProvider(input: AiProviderInput, id?: string): Promise<AiProviderSnapshot>;
    deleteProvider(id: string): Promise<void>;
    testProvider(id: string): Promise<AiProviderTestResult>;
    listConversations(): Promise<AssistantConversationSummary[]>;
    getConversation(id: string): Promise<AssistantConversationView>;
    createConversation(
      input: AssistantCreateConversationInput,
    ): Promise<AssistantConversationView>;
    updateConversation(
      id: string,
      patch: AssistantUpdateConversationInput["patch"],
    ): Promise<AssistantConversationView>;
    deleteConversation(id: string): Promise<void>;
    clearConversations(): Promise<{ removed: number }>;
    send(conversationId: string, text: string): Promise<{ turnId: string }>;
    stop(conversationId: string): Promise<void>;
    resolveTool(
      requestId: string,
      decision: "approve" | "deny",
      note?: string,
    ): Promise<void>;
    /* Assistant skills (T11a) */
    listSkills(): Promise<AssistantSkill[]>;
    saveSkill(input: AssistantSkillInput, id?: string): Promise<AssistantSkill>;
    deleteSkill(id: string): Promise<{ deleted: true; name: string }>;
  };
  /* Proxy profiles (T10e) */
  readonly proxies: {
    list(): Promise<ProxySnapshot[]>;
    save(
      input: ProxyProfileInput,
      id?: string,
      options?: { clearPassword?: boolean },
    ): Promise<ProxySnapshot>;
    remove(id: string): Promise<{ deleted: true }>;
    test(input: ProxyTestInput): Promise<ProxyTestResult>;
  };
  /* Interactive sign-in prompts (T12b). Answers go main-only, never logged. */
  readonly auth: {
    respond(requestId: string, answers: string[]): Promise<void>;
    cancel(requestId: string): Promise<void>;
    signIn(serverId: string): Promise<{ signedIn: true }>;
  };
  onEvent(listener: (event: MeridianEvent) => void): () => void;
}

export type {
  AuditEntry,
  DiscoveredHost,
  DiscoveryInterface,
  FilePurpose,
  LockStatus,
  LockUnlockResult,
  LogEntry,
  MetricHistoryPoint,
  MonitoringState,
  SecretsStatus,
  SecretsUnlockResult,
  ServerRuntimeSnapshot,
  Settings,
  TerminalSession,
  ToastPayload,
  TunnelSnapshot,
  TunnelInput,
  WindowAction,
  WolWakeResult,
};
