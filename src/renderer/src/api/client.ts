import type {
  AlertEvent,
  AlertRule,
  BootstrapSnapshot,
  ScriptBatch,
  ScriptOutputResult,
  ScriptRunInput,
  Snippet,
  SftpBookmark,
  SftpEntry,
  SftpListing,
  SftpPreviewResult,
  SftpRecentEntry,
  SftpTextFile,
  TransferSnapshot,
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
  KeyMeta,
  KnownHostSnapshot,
  LogEntry,
  MonitoringState,
  SecretsStatus,
  SecretsUnlockResult,
  MetricHistoryPoint,
  ServerRuntimeSnapshot,
  ProcessSignal,
  ServerSnapshot,
  ServerTestResult,
  Settings,
  TerminalSession,
  TerminalAttachResult,
  TemplateDeployResult,
  ToastPayload,
  ProxySnapshot,
  ProxyTestResult,
  TunnelSnapshot,
  WolWakeResult,
  DiscoveryInterface,
  AiProviderSnapshot,
  AiProviderTestResult,
  AssistantConversationSummary,
  AssistantConversationView,
  AssistantSkill,
} from "@shared/types";
import type {
  AuditListInput,
  BackupExportEncryptedResult,
  BackupExportResult,
  BackupImportResult,
  BackupInspectEncryptedResult,
  BackupRestoreEncryptedResult,
  LockStatus,
  LockUnlockResult,
  MeridianApi,
  SftpUploadPathsResult,
  WindowAction,
  WindowActionResult,
} from "@shared/ipc";
import type { AuditEntry } from "@shared/types";
import type {
  AlertRuleInput,
  ContainerTemplateInput,
  DiscoveryScanInput,
  GroupInput,
  SnippetInput,
  KeyGenerateInput,
  KeyImportInput,
  ServerInput,
  ServersCreateManyInput,
  SettingsPatch,
  FilePurpose,
  TunnelInput,
  WolWakeInputPayload,
  AiProviderInput,
  AssistantCreateConversationInput,
  AssistantSkillInput,
  AssistantUpdateConversationInput,
  ProxyProfileInput,
  ProxyTestInput,
} from "@shared/schemas";
import type { MeridianEvent } from "@shared/ipc";

/* -------------------------------------------------------------------------- */
/* Errors                                                                      */
/* -------------------------------------------------------------------------- */

/** Renderer-side error type. `code` mirrors the IPC error code when known. */
export class MeridianApiError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "MeridianApiError";
    this.code = code;
    this.details = details;
  }
}

const CODE_PREFIX = /^([A-Z][A-Z0-9_]+):\s*/;

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === "string") return msg;
  }
  return String(error);
}

function isDuckTypedCode(
  error: unknown,
): error is { code: string; message?: unknown; details?: unknown } {
  return (
    typeof error === "object" &&
    error !== null &&
    typeof (error as { code?: unknown }).code === "string" &&
    (error as { code: string }).code.length > 0
  );
}

/**
 * Normalize any thrown value into a {@link MeridianApiError}.
 *
 * The preload bridge throws plain `Error`s; a leading `CODE: ` prefix is
 * parsed when present. Duck-typed `{code}` objects are honored. Falls back to
 * code `"INTERNAL"`. Errors are never swallowed.
 */
export function toMeridianError(error: unknown): MeridianApiError {
  if (error instanceof MeridianApiError) return error;

  if (isDuckTypedCode(error)) {
    const message = messageOf(error);
    const details = (error as { details?: unknown }).details;
    return new MeridianApiError(error.code, message, details);
  }

  let message = messageOf(error);
  let code = "INTERNAL";
  const match = CODE_PREFIX.exec(message);
  if (match && match[1]) {
    code = match[1];
    message = message.slice(match[0].length);
  }
  return new MeridianApiError(code, message);
}

/* -------------------------------------------------------------------------- */
/* Typed client                                                                */
/* -------------------------------------------------------------------------- */

function bridge(): MeridianApi {
  const api = (window as unknown as { meridian?: MeridianApi }).meridian;
  if (!api) {
    throw new MeridianApiError(
      "INTERNAL",
      "Meridian bridge is unavailable; the preload script did not load.",
    );
  }
  return api;
}

/**
 * Central `LOCKED:` handling (T8d): while the app is locked every gated API
 * call rejects with a `LOCKED:` error. The lock store registers one handler
 * here; `call()` invokes it for any such rejection so the UI flips to the
 * lock screen instead of surfacing an error toast. The handler is a registry
 * (not a direct import of the lock store) to avoid an import cycle.
 */
let lockedHandler: (() => void) | null = null;

export function registerLockedHandler(handler: (() => void) | null): void {
  lockedHandler = handler;
}

/** True when a normalized error means the app lock is engaged. */
export function isLockedError(error: unknown): boolean {
  return toMeridianError(error).code === "LOCKED";
}

/** Wrap a bridge call, normalizing errors. */
async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    const err = toMeridianError(error);
    // T12a: a secret-store LOCKED rejection is not the app lock — the
    // passphrase screen (state/secrets.ts) owns that transition, and the
    // app-lock store must not flip to locked for it.
    if (err.code === "LOCKED" && !/secret store is locked/i.test(err.message)) {
      try {
        lockedHandler?.();
      } catch {
        // The lock transition must never mask the original error.
      }
    }
    throw err;
  }
}

export const api = {
  /* app */
  bootstrap(): Promise<BootstrapSnapshot> {
    return call(() => bridge().app.bootstrap());
  },
  window(action: WindowAction): Promise<WindowActionResult> {
    return call(() => bridge().app.window(action));
  },
  openExternal(url: string): Promise<void> {
    return call(() => bridge().app.openExternal(url));
  },
  showItemInFolder(path: string): Promise<void> {
    return call(() => bridge().app.showItemInFolder(path));
  },
  quit(): Promise<void> {
    return call(() => bridge().app.quit());
  },

  /* settings */
  updateSettings(patch: SettingsPatch): Promise<Settings> {
    return call(() => bridge().settings.update(patch));
  },

  /* logs */
  listLogs(limit?: number): Promise<LogEntry[]> {
    return call(() => bridge().logs.list(limit));
  },
  clearLogs(): Promise<void> {
    return call(() => bridge().logs.clear());
  },
  openLogFolder(): Promise<void> {
    return call(() => bridge().logs.openFolder());
  },

  /* backup */
  exportConfig(): Promise<BackupExportResult> {
    return call(() => bridge().backup.exportConfig());
  },
  importConfig(mode?: "merge" | "replace"): Promise<BackupImportResult> {
    return call(() => bridge().backup.importConfig(mode));
  },
  exportEncrypted(passphrase: string): Promise<BackupExportEncryptedResult> {
    return call(() => bridge().backup.exportEncrypted({ passphrase }));
  },
  inspectEncrypted(passphrase: string): Promise<BackupInspectEncryptedResult> {
    return call(() => bridge().backup.inspectEncrypted({ passphrase }));
  },
  restoreEncrypted(input: {
    token: string;
    mode: "merge" | "replace";
  }): Promise<BackupRestoreEncryptedResult> {
    return call(() => bridge().backup.restoreEncrypted(input));
  },

  /* app lock (T8d) */
  lockStatus(): Promise<LockStatus> {
    return call(() => bridge().lock.status());
  },
  lockSetPasscode(input: { current?: string; next: string }): Promise<LockStatus> {
    return call(() => bridge().lock.setPasscode(input));
  },
  lockRemovePasscode(current: string): Promise<LockStatus> {
    return call(() => bridge().lock.removePasscode({ current }));
  },
  lockUnlock(passcode: string): Promise<LockUnlockResult> {
    return call(() => bridge().lock.unlock({ passcode }));
  },
  lockNow(): Promise<LockStatus> {
    return call(() => bridge().lock.lockNow());
  },
  lockActivity(): Promise<void> {
    return call(() => bridge().lock.activity());
  },

  /* secret store passphrase (T12a) */
  secretsStatus(): Promise<SecretsStatus> {
    return call(() => bridge().secrets.status());
  },
  secretsUnlock(passphrase: string): Promise<SecretsUnlockResult> {
    return call(() => bridge().secrets.unlock({ passphrase }));
  },
  secretsChangePassphrase(input: {
    current: string;
    next: string;
  }): Promise<SecretsUnlockResult> {
    return call(() => bridge().secrets.changePassphrase(input));
  },

  /* audit log (T8d) */
  listAudit(input?: AuditListInput): Promise<AuditEntry[]> {
    return call(() => bridge().audit.list(input));
  },
  clearAudit(): Promise<void> {
    return call(() => bridge().audit.clear());
  },

  /* servers */
  listServers(): Promise<ServerSnapshot[]> {
    return call(() => bridge().servers.list());
  },
  createServer(input: ServerInput): Promise<ServerSnapshot> {
    return call(() => bridge().servers.create(input));
  },
  createManyServers(
    input: ServersCreateManyInput,
  ): Promise<import("@shared/ipc").ServersCreateManyResult> {
    return call(() => bridge().servers.createMany(input));
  },
  updateServer(
    id: string,
    input: ServerInput,
    options?: { clearPassword?: boolean; clearPassphrase?: boolean },
  ): Promise<ServerSnapshot> {
    return call(() => bridge().servers.update(id, input, options));
  },
  removeServer(id: string): Promise<{ deleted: true }> {
    return call(() => bridge().servers.remove(id));
  },
  deleteServer(id: string): Promise<{ deleted: true }> {
    return call(() => bridge().servers.remove(id));
  },
  duplicateServer(id: string, name?: string): Promise<ServerSnapshot> {
    return call(() => bridge().servers.duplicate(id, name));
  },
  testServer(input: ServerInput & { serverId?: string }): Promise<ServerTestResult> {
    return call(() => bridge().servers.test(input));
  },

  /* groups */
  createGroup(input: GroupInput): Promise<Group> {
    return call(() => bridge().groups.create(input));
  },
  updateGroup(id: string, input: GroupInput): Promise<Group> {
    return call(() => bridge().groups.update(id, input));
  },
  removeGroup(id: string): Promise<{ deleted: true }> {
    return call(() => bridge().groups.remove(id));
  },
  deleteGroup(id: string): Promise<{ deleted: true }> {
    return call(() => bridge().groups.remove(id));
  },

  /* keys */
  listKeys(): Promise<KeyMeta[]> {
    return call(() => bridge().keys.list());
  },
  generateKey(input: KeyGenerateInput): Promise<KeyMeta> {
    return call(() => bridge().keys.generate(input));
  },
  importKey(input: KeyImportInput): Promise<KeyMeta> {
    return call(() => bridge().keys.import(input));
  },
  removeKey(id: string): Promise<{ deleted: true }> {
    return call(() => bridge().keys.remove(id));
  },
  deleteKey(id: string): Promise<{ deleted: true }> {
    return call(() => bridge().keys.remove(id));
  },
  installKey(keyId: string, serverId: string): Promise<KeyInstallResult> {
    return call(() => bridge().keys.install(keyId, serverId));
  },

  /* host keys */
  listHostKeys(): Promise<KnownHostSnapshot[]> {
    return call(() => bridge().hostKeys.list());
  },
  acceptHostKey(hostKey: HostKeyInfo, replace?: boolean): Promise<KnownHostSnapshot> {
    return call(() => bridge().hostKeys.accept(hostKey, replace));
  },
  removeHostKey(
    host: string,
    port: number,
    keyType: string,
  ): Promise<{ removed: boolean }> {
    return call(() => bridge().hostKeys.remove(host, port, keyType));
  },

  /* shell */
  pickFile(purpose: FilePurpose, multiple?: boolean): Promise<string[]> {
    return call(() => bridge().shell.pickFile(purpose, multiple));
  },
  pickSaveFile(purpose: FilePurpose, defaultName?: string): Promise<string | null> {
    return call(() => bridge().shell.pickSaveFile(purpose, defaultName));
  },

  /* metrics */
  metricsSnapshot(): Promise<ServerRuntimeSnapshot[]> {
    return call(() => bridge().metrics.snapshot());
  },
  metricsHistory(serverId: string): Promise<MetricHistoryPoint[]> {
    return call(() => bridge().metrics.history(serverId));
  },
  metricsRefresh(serverId?: string): Promise<void> {
    return call(() => bridge().metrics.refresh(serverId));
  },
  metricsSetPaused(paused: boolean): Promise<MonitoringState> {
    return call(() => bridge().metrics.setPaused(paused));
  },
  /* terminal */
  openTerminal(input: {
    serverId: string;
    cols: number;
    rows: number;
    sessionMode?: "plain" | "tmux" | "zellij";
    sessionName?: string;
  }): Promise<TerminalSession> {
    return call(() => bridge().terminal.open(input));
  },
  attachTerminal(sessionId: string): Promise<TerminalAttachResult> {
    return call(() => bridge().terminal.attach(sessionId));
  },
  writeTerminal(sessionId: string, data: string): Promise<void> {
    return call(() => bridge().terminal.write(sessionId, data));
  },
  resizeTerminal(sessionId: string, cols: number, rows: number): Promise<void> {
    return call(() => bridge().terminal.resize(sessionId, cols, rows));
  },
  closeTerminal(sessionId: string): Promise<void> {
    return call(() => bridge().terminal.close(sessionId));
  },
  listTerminals(): Promise<TerminalSession[]> {
    return call(() => bridge().terminal.list());
  },
  ackTerminal(sessionId: string, bytes: number): Promise<void> {
    return call(() => bridge().terminal.ack(sessionId, bytes));
  },
  onTerminalData(
    listener: (sessionId: string, data: Uint8Array, seq?: number) => void,
  ): () => void {
    return bridge().terminal.onData(listener);
  },
  /* sftp (Files page) */
  sftp: {
    home(serverId: string): Promise<string> {
      return call(() => bridge().sftp.home(serverId));
    },
    list(serverId: string, path: string): Promise<SftpListing> {
      return call(() => bridge().sftp.list(serverId, path));
    },
    stat(serverId: string, path: string): Promise<SftpEntry> {
      return call(() => bridge().sftp.stat(serverId, path));
    },
    mkdir(serverId: string, path: string): Promise<void> {
      return call(() => bridge().sftp.mkdir(serverId, path));
    },
    rename(serverId: string, from: string, to: string): Promise<void> {
      return call(() => bridge().sftp.rename(serverId, from, to));
    },
    remove(serverId: string, path: string, recursive?: boolean): Promise<void> {
      return call(() => bridge().sftp.remove(serverId, path, recursive));
    },
    chmod(serverId: string, path: string, mode: number): Promise<void> {
      return call(() => bridge().sftp.chmod(serverId, path, mode));
    },
    readText(serverId: string, path: string): Promise<SftpTextFile> {
      return call(() => bridge().sftp.readText(serverId, path));
    },
    writeText(
      serverId: string,
      path: string,
      content: string,
      options?: { expectedModifiedAt?: string; create?: boolean },
    ): Promise<SftpEntry> {
      return call(() => bridge().sftp.writeText(serverId, path, content, options));
    },
    writeTextSudo(
      serverId: string,
      path: string,
      content: string,
      options?: { expectedModifiedAt?: string },
    ): Promise<SftpEntry> {
      return call(() => bridge().sftp.writeTextSudo(serverId, path, content, options));
    },
    upload(serverId: string, remoteDir: string): Promise<TransferSnapshot[]> {
      return call(() => bridge().sftp.upload(serverId, remoteDir));
    },
    uploadDropped(
      serverId: string,
      remoteDir: string,
      files: File[],
    ): Promise<SftpUploadPathsResult> {
      return call(() => bridge().sftp.uploadDropped(serverId, remoteDir, files));
    },
    download(serverId: string, remotePath: string): Promise<TransferSnapshot | null> {
      return call(() => bridge().sftp.download(serverId, remotePath));
    },
    transfers(): Promise<TransferSnapshot[]> {
      return call(() => bridge().sftp.transfers());
    },
    cancelTransfer(id: string): Promise<void> {
      return call(() => bridge().sftp.cancelTransfer(id));
    },
    clearFinishedTransfers(): Promise<void> {
      return call(() => bridge().sftp.clearFinishedTransfers());
    },
    readPreview(
      serverId: string,
      path: string,
      options?: { offset?: number; tail?: boolean },
    ): Promise<SftpPreviewResult> {
      return call(() => bridge().sftp.readPreview(serverId, path, options));
    },
    listBookmarks(serverId: string): Promise<SftpBookmark[]> {
      return call(() => bridge().sftp.listBookmarks(serverId));
    },
    saveBookmark(input: {
      serverId: string;
      path: string;
      name?: string;
      kind?: "folder" | "file";
      id?: string;
    }): Promise<SftpBookmark> {
      return call(() => bridge().sftp.saveBookmark(input));
    },
    removeBookmark(serverId: string, id: string): Promise<void> {
      return call(() => bridge().sftp.removeBookmark(serverId, id));
    },
    listRecent(serverId: string): Promise<SftpRecentEntry[]> {
      return call(() => bridge().sftp.listRecent(serverId));
    },
    recordRecent(input: {
      serverId: string;
      path: string;
      kind: "folder" | "file";
    }): Promise<void> {
      return call(() => bridge().sftp.recordRecent(input));
    },
    clearRecent(serverId: string): Promise<void> {
      return call(() => bridge().sftp.clearRecent(serverId));
    },
    copy(input: {
      sourceServerId: string;
      sourcePath: string;
      destinationServerId: string;
      destinationDir: string;
      overwrite?: boolean;
    }): Promise<TransferSnapshot> {
      return call(() => bridge().sftp.copy(input));
    },
  },
  signalProcess(
    serverId: string,
    pid: number,
    signal: ProcessSignal,
  ): Promise<{ delivered: true }> {
    return call(() => bridge().metrics.signalProcess(serverId, pid, signal));
  },
  searchProcesses(
    serverId: string,
    query: string,
    limit?: number,
  ): Promise<import("@shared/types").ProcessInfo[]> {
    return call(() => bridge().metrics.searchProcesses(serverId, query, limit));
  },

  /* alerts */
  listAlertRules(): Promise<AlertRule[]> {
    return call(() => bridge().alerts.listRules());
  },
  createAlertRule(input: AlertRuleInput): Promise<AlertRule> {
    return call(() => bridge().alerts.createRule(input));
  },
  updateAlertRule(id: string, input: AlertRuleInput): Promise<AlertRule> {
    return call(() => bridge().alerts.updateRule(id, input));
  },
  deleteAlertRule(id: string): Promise<{ deleted: true }> {
    return call(() => bridge().alerts.deleteRule(id));
  },
  listAlerts(): Promise<AlertEvent[]> {
    return call(() => bridge().alerts.list());
  },
  acknowledgeAlert(id: string): Promise<AlertEvent> {
    return call(() => bridge().alerts.acknowledge(id));
  },
  clearResolvedAlerts(): Promise<{ removed: number }> {
    return call(() => bridge().alerts.clearResolved());
  },

  /* scripts */
  listSnippets(): Promise<Snippet[]> {
    return call(() => bridge().scripts.listSnippets());
  },
  saveSnippet(input: SnippetInput, id?: string): Promise<Snippet> {
    return call(() => bridge().scripts.saveSnippet(input, id));
  },
  deleteSnippet(id: string): Promise<void> {
    return call(() => bridge().scripts.deleteSnippet(id));
  },
  runScript(input: ScriptRunInput): Promise<ScriptBatch> {
    return call(() => bridge().scripts.run(input));
  },
  cancelScriptBatch(batchId: string, serverId?: string): Promise<void> {
    return call(() => bridge().scripts.cancel(batchId, serverId));
  },
  listScriptBatches(): Promise<ScriptBatch[]> {
    return call(() => bridge().scripts.batches());
  },
  scriptOutput(runId: string): Promise<ScriptOutputResult> {
    return call(() => bridge().scripts.output(runId));
  },
  deleteScriptBatch(batchId: string): Promise<void> {
    return call(() => bridge().scripts.deleteBatch(batchId));
  },
  clearScriptHistory(): Promise<{ removed: number }> {
    return call(() => bridge().scripts.clearHistory());
  },

  scripts: {
    listSnippets(): Promise<Snippet[]> {
      return call(() => bridge().scripts.listSnippets());
    },
    saveSnippet(input: SnippetInput, id?: string): Promise<Snippet> {
      return call(() => bridge().scripts.saveSnippet(input, id));
    },
    deleteSnippet(id: string): Promise<void> {
      return call(() => bridge().scripts.deleteSnippet(id));
    },
    run(input: ScriptRunInput): Promise<ScriptBatch> {
      return call(() => bridge().scripts.run(input));
    },
    cancel(batchId: string, serverId?: string): Promise<void> {
      return call(() => bridge().scripts.cancel(batchId, serverId));
    },
    batches(): Promise<ScriptBatch[]> {
      return call(() => bridge().scripts.batches());
    },
    output(runId: string): Promise<ScriptOutputResult> {
      return call(() => bridge().scripts.output(runId));
    },
    deleteBatch(batchId: string): Promise<void> {
      return call(() => bridge().scripts.deleteBatch(batchId));
    },
    clearHistory(): Promise<{ removed: number }> {
      return call(() => bridge().scripts.clearHistory());
    },
  },

  /* containers */
  containersOverview(serverId: string): Promise<ContainerOverview> {
    return call(() => bridge().containers.overview(serverId));
  },
  containersAction(
    serverId: string,
    containerId: string,
    action: ContainerAction,
    options?: { force?: boolean; removeVolumes?: boolean },
  ): Promise<void> {
    return call(() =>
      bridge().containers.action(serverId, containerId, action, options),
    );
  },
  containersInspect(serverId: string, containerId: string): Promise<string> {
    return call(() => bridge().containers.inspect(serverId, containerId));
  },
  containersLogs(
    serverId: string,
    containerId: string,
    options?: { tail?: number; timestamps?: boolean },
  ): Promise<ContainerLogs> {
    return call(() => bridge().containers.logs(serverId, containerId, options));
  },
  containersFollowLogs(
    serverId: string,
    containerId: string,
    options?: { tail?: number; timestamps?: boolean },
  ): Promise<{ streamId: string }> {
    return call(() => bridge().containers.followLogs(serverId, containerId, options));
  },
  containersStopLogs(streamId: string): Promise<void> {
    return call(() => bridge().containers.stopLogs(streamId));
  },
  containersStats(serverId: string): Promise<ContainerStats[]> {
    return call(() => bridge().containers.stats(serverId));
  },
  containersImages(serverId: string): Promise<DockerImage[]> {
    return call(() => bridge().containers.images(serverId));
  },
  containersPullImage(
    serverId: string,
    reference: string,
  ): Promise<{ output: string }> {
    return call(() => bridge().containers.pullImage(serverId, reference));
  },
  containersRemoveImage(
    serverId: string,
    imageId: string,
    force?: boolean,
  ): Promise<void> {
    return call(() => bridge().containers.removeImage(serverId, imageId, force));
  },
  containersVolumes(serverId: string): Promise<DockerVolume[]> {
    return call(() => bridge().containers.volumes(serverId));
  },
  containersNetworks(serverId: string): Promise<DockerNetwork[]> {
    return call(() => bridge().containers.networks(serverId));
  },
  containersSystem(serverId: string): Promise<DockerSystemInfo> {
    return call(() => bridge().containers.system(serverId));
  },
  containersComposeProjects(serverId: string): Promise<ComposeProject[]> {
    return call(() => bridge().containers.composeProjects(serverId));
  },
  containersComposeAction(
    serverId: string,
    project: string,
    action: "up" | "down" | "restart" | "stop",
  ): Promise<{ output: string }> {
    return call(() => bridge().containers.composeAction(serverId, project, action));
  },
  containersRun(
    serverId: string,
    spec: ContainerRunSpec,
  ): Promise<{ containerId: string }> {
    return call(() => bridge().containers.run(serverId, spec));
  },
  containersListTemplates(): Promise<ContainerTemplate[]> {
    return call(() => bridge().containers.listTemplates());
  },
  containersSaveTemplate(
    input: ContainerTemplateInput,
    id?: string,
  ): Promise<ContainerTemplate> {
    return call(() => bridge().containers.saveTemplate(input, id));
  },
  containersDeleteTemplate(id: string): Promise<void> {
    return call(() => bridge().containers.deleteTemplate(id));
  },
  containersDeployTemplate(
    id: string,
    serverIds: string[],
  ): Promise<TemplateDeployResult[]> {
    return call(() => bridge().containers.deployTemplate(id, serverIds));
  },

  /* tunnels / discovery / wol */
  listTunnels(): Promise<TunnelSnapshot[]> {
    return call(() => bridge().tunnels.list());
  },
  createTunnel(input: TunnelInput): Promise<TunnelSnapshot> {
    return call(() => bridge().tunnels.create(input));
  },
  updateTunnel(id: string, input: TunnelInput): Promise<TunnelSnapshot> {
    return call(() => bridge().tunnels.update(id, input));
  },
  removeTunnel(id: string): Promise<void> {
    return call(() => bridge().tunnels.remove(id));
  },
  startTunnel(id: string): Promise<TunnelSnapshot> {
    return call(() => bridge().tunnels.start(id));
  },
  stopTunnel(id: string): Promise<TunnelSnapshot> {
    return call(() => bridge().tunnels.stop(id));
  },
  wake(input: WolWakeInputPayload): Promise<WolWakeResult> {
    return call(() => bridge().wol.wake(input));
  },
  wakeServer(serverId: string): Promise<WolWakeResult> {
    return call(() => bridge().wol.wakeServer(serverId));
  },
  discoveryInterfaces(): Promise<DiscoveryInterface[]> {
    return call(() => bridge().discovery.interfaces());
  },
  discoveryScan(input: DiscoveryScanInput): Promise<{ scanId: string }> {
    return call(() => bridge().discovery.scan(input));
  },
  discoveryCancel(scanId: string): Promise<void> {
    return call(() => bridge().discovery.cancel(scanId));
  },

  /* assistant */
  listProviders(): Promise<AiProviderSnapshot[]> {
    return call(() => bridge().assistant.listProviders());
  },
  saveProvider(input: AiProviderInput, id?: string): Promise<AiProviderSnapshot> {
    return call(() => bridge().assistant.saveProvider(input, id));
  },
  deleteProvider(id: string): Promise<void> {
    return call(() => bridge().assistant.deleteProvider(id));
  },
  testProvider(id: string): Promise<AiProviderTestResult> {
    return call(() => bridge().assistant.testProvider(id));
  },
  listConversations(): Promise<AssistantConversationSummary[]> {
    return call(() => bridge().assistant.listConversations());
  },
  getConversation(id: string): Promise<AssistantConversationView> {
    return call(() => bridge().assistant.getConversation(id));
  },
  createConversation(
    input: AssistantCreateConversationInput,
  ): Promise<AssistantConversationView> {
    return call(() => bridge().assistant.createConversation(input));
  },
  updateConversation(
    id: string,
    patch: AssistantUpdateConversationInput["patch"],
  ): Promise<AssistantConversationView> {
    return call(() => bridge().assistant.updateConversation(id, patch));
  },
  deleteConversation(id: string): Promise<void> {
    return call(() => bridge().assistant.deleteConversation(id));
  },
  clearConversations(): Promise<{ removed: number }> {
    return call(() => bridge().assistant.clearConversations());
  },
  sendMessage(conversationId: string, text: string): Promise<{ turnId: string }> {
    return call(() => bridge().assistant.send(conversationId, text));
  },
  stopTurn(conversationId: string): Promise<void> {
    return call(() => bridge().assistant.stop(conversationId));
  },
  resolveTool(
    requestId: string,
    decision: "approve" | "deny",
    note?: string,
  ): Promise<void> {
    return call(() => bridge().assistant.resolveTool(requestId, decision, note));
  },
  /* assistant skills (T11a) */
  listSkills(): Promise<AssistantSkill[]> {
    return call(() => bridge().assistant.listSkills());
  },
  saveSkill(input: AssistantSkillInput, id?: string): Promise<AssistantSkill> {
    return call(() => bridge().assistant.saveSkill(input, id));
  },
  deleteSkill(id: string): Promise<{ deleted: true; name: string }> {
    return call(() => bridge().assistant.deleteSkill(id));
  },

  /* proxy profiles (T10e) */
  listProxies(): Promise<ProxySnapshot[]> {
    return call(() => bridge().proxies.list());
  },
  saveProxy(
    input: ProxyProfileInput,
    id?: string,
    options?: { clearPassword?: boolean },
  ): Promise<ProxySnapshot> {
    return call(() => bridge().proxies.save(input, id, options));
  },
  removeProxy(id: string): Promise<{ deleted: true }> {
    return call(() => bridge().proxies.remove(id));
  },
  deleteProxy(id: string): Promise<{ deleted: true }> {
    return call(() => bridge().proxies.remove(id));
  },
  testProxy(input: ProxyTestInput): Promise<ProxyTestResult> {
    return call(() => bridge().proxies.test(input));
  },
  proxies: {
    list(): Promise<ProxySnapshot[]> {
      return call(() => bridge().proxies.list());
    },
    save(
      input: ProxyProfileInput,
      id?: string,
      options?: { clearPassword?: boolean },
    ): Promise<ProxySnapshot> {
      return call(() => bridge().proxies.save(input, id, options));
    },
    remove(id: string): Promise<{ deleted: true }> {
      return call(() => bridge().proxies.remove(id));
    },
    test(input: ProxyTestInput): Promise<ProxyTestResult> {
      return call(() => bridge().proxies.test(input));
    },
  },

  /* interactive sign-in prompts (T12b) */
  authRespond(requestId: string, answers: string[]): Promise<void> {
    return call(() => bridge().auth.respond(requestId, answers));
  },
  authCancel(requestId: string): Promise<void> {
    return call(() => bridge().auth.cancel(requestId));
  },
  authSignIn(serverId: string): Promise<{ signedIn: true }> {
    return call(() => bridge().auth.signIn(serverId));
  },

  /* events */
  onEvent(listener: (event: MeridianEvent) => void): () => void {
    return bridge().onEvent(listener);
  },
} as const;

export type { ToastPayload, MonitoringState };
