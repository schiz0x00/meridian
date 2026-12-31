import { BrowserWindow, Notification, ipcMain } from "electron";
import type { IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import { EVENT_CHANNEL } from "../../shared/constants";
import { MeridianError } from "../../shared/ipc";
import type { IpcResult, MeridianEvent, SerializedError } from "../../shared/ipc";
import type { PersistedState } from "../../shared/types";
import { isAllowedAppUrl } from "../security";
import type { Logger } from "../logger";
import type { AppPaths } from "../paths";
import type { JsonStore } from "../store/store";
import type { SecretStore } from "../store/secrets";
import { registerAppIpc } from "./app";
import { registerBackupIpc } from "./backup";
import { registerGroupsIpc } from "./groups";
import { registerHostKeysIpc } from "./hostkeys";
import { registerKeysIpc } from "./keys";
import { registerLogsIpc } from "./logs";
import { registerServersIpc } from "./servers";
import { registerSftpIpc } from "./sftp";
import { registerSettingsIpc } from "./settings";
import { registerShellIpc } from "./shell";
import {
  flushAllHeldTerminalData,
  registerTerminalIpc,
  shutdownRegisteredTerminals,
} from "./terminal";
import { LockService } from "../lock/lock-service";
import {
  isChannelAllowedWhileLocked,
  isChannelAllowedWhileSecretsLocked,
  shouldDeliverEventWhileLocked,
  shouldDeliverEventWhileSecretsLocked,
} from "../lock/gating";
import { AuditLog } from "../audit/audit-log";
import { deriveAuditFields } from "../audit/descriptors";
import type { EncryptedBackupService } from "../backup/encrypted";
import { registerAuditIpc } from "./audit";
import { registerLockIpc } from "./lock";
import { registerSecretsIpc } from "./secrets";
import { registerTestIpc } from "./test";
import { ConnectionManager } from "../ssh/connection-manager";
import { SftpService } from "../sftp/service";
import { ContainerService } from "../containers/service";
import { registerContainersIpc } from "./containers";
import { ScriptsService } from "../scripts/service";
import { registerScriptsIpc } from "./scripts";
import { InventoryService } from "../services/inventory";
import { ProxyService } from "../services/proxies";
import { registerProxiesIpc } from "./proxies";
import { KeyService } from "../services/keys";
import { MetricsService } from "../metrics/service";
import { registerMetricsIpc } from "./metrics";
import { AlertEngine } from "../alerts/engine";
import { registerAlertsIpc } from "./alerts";
import { AssistantService } from "../assistant/service";
import { registerAssistantIpc } from "./assistant";
import { DiscoveryService } from "../discovery/service";
import { registerTunnelsIpc } from "./tunnels";
import { TunnelService } from "../tunnels/service";
import { WolService } from "../wol/wol";
import { decideNotification } from "../notifications";
import type { NotificationDecision } from "../notifications";
import { AuthPromptBroker } from "../ssh/auth-prompt";
import { registerAuthIpc } from "./auth";
import { focusMainWindow, getMainWindow } from "../window";
import type { Settings } from "../../shared/types";

export interface IpcContext {
  store: JsonStore<PersistedState>;
  secrets: SecretStore;
  logger: Logger;
  paths: AppPaths;
  version: string;
  connectionManager?: ConnectionManager;
  metricsService?: MetricsService;
  alertEngine?: AlertEngine;
  containersService?: ContainerService;
  tunnelService?: TunnelService;
  wolService?: WolService;
  discoveryService?: DiscoveryService;
  scriptsService?: ScriptsService;
  /* Assistant (T8a) */
  assistantService?: AssistantService;
  /* Proxy profiles (T10e) */
  proxyService?: ProxyService;
  /* Security backend (T8c) */
  lockService?: LockService;
  auditLog?: AuditLog;
  encryptedBackup?: EncryptedBackupService;
  /** T10d: notified after settings are persisted (tray sync in main/index). */
  onSettingsChanged?: (settings: Settings) => void;
  /** T12a: notified after the secret store is passphrase-unlocked, so
   * startup work that read secrets while locked (tray snapshots) resumes. */
  onSecretsUnlocked?: () => void;
  /* T12b: interactive sign-in prompt broker. */
  authPromptBroker?: AuthPromptBroker;
}

/** Connection managers created by registerAllIpc; closed on app quit. */
export const registeredConnectionManagers: ConnectionManager[] = [];

/** Metrics services created by registerAllIpc; shut down on app quit. */
export const registeredMetricsServices: MetricsService[] = [];

/** Alert engines created by registerAllIpc; disposed on app quit. */
export const registeredAlertEngines: AlertEngine[] = [];

export function shutdownAllAlertEngines(): void {
  const engines = [...registeredAlertEngines];
  registeredAlertEngines.length = 0;
  for (const engine of engines) {
    try {
      engine.dispose();
    } catch {
      // Best effort on quit.
    }
  }
}

/** Shut down every registered metrics service (timers cleared, work awaited). */
export async function shutdownAllMetricsServices(): Promise<void> {
  const services = [...registeredMetricsServices];
  registeredMetricsServices.length = 0;
  await Promise.all(services.map((s) => s.shutdown().catch(() => undefined)));
}

/** SFTP services created by registerAllIpc; shut down on app quit. */
export const registeredSftpServices: SftpService[] = [];

/** Container services created by registerAllIpc; shut down on app quit. */
export const registeredContainerServices: ContainerService[] = [];

/** Networking services (T7b) created by registerAllIpc; shut down on app quit. */
export const registeredTunnelServices: TunnelService[] = [];
export const registeredWolServices: WolService[] = [];
export const registeredDiscoveryServices: DiscoveryService[] = [];

/** Scripts services created by registerAllIpc; shut down on app quit. */
export const registeredScriptsServices: ScriptsService[] = [];

/** Assistant services (T8a) created by registerAllIpc; shut down on app quit. */
export const registeredAssistantServices: AssistantService[] = [];

/** Sign-in prompt brokers (T12b) created by registerAllIpc; shut down on quit. */
export const registeredAuthPromptBrokers: AuthPromptBroker[] = [];

/* -------------------------------------------------------------------------- */
/* Security backend (T8c): active lock + audit singletons                      */
/* -------------------------------------------------------------------------- */
/*
 * `registerHandler` and `broadcast` consult these module-level services so
 * lock enforcement and auditing are central (one check, by channel name) —
 * no per-handler logic. They are set during registerAllIpc (or when the
 * lock/audit IPC modules register directly, e.g. in tests). With no lock
 * service — or a disabled lock — behaviour is exactly as before.
 */
let activeLockService: LockService | null = null;
let activeAuditLog: AuditLog | null = null;

export function setActiveLockService(service: LockService | null): void {
  activeLockService = service;
}

export function getActiveLockService(): LockService | null {
  return activeLockService;
}

export function setActiveAuditLog(log: AuditLog | null): void {
  activeAuditLog = log;
}

export function getActiveAuditLog(): AuditLog | null {
  return activeAuditLog;
}

function isAppLockedNow(): boolean {
  return activeLockService?.isLocked() ?? false;
}

/* T12a: the active secret store, consulted by the central gate exactly like
   the lock service. Set during registerAllIpc (or directly in tests). */
let activeSecretStore: SecretStore | null = null;

export function setActiveSecretStore(store: SecretStore | null): void {
  activeSecretStore = store;
}

export function getActiveSecretStore(): SecretStore | null {
  return activeSecretStore;
}

export function isSecretsLockedNow(): boolean {
  return activeSecretStore?.needsUnlock() ?? false;
}

function errorCodeOf(error: unknown): string {
  if (error instanceof MeridianError) return error.code;
  if (error instanceof z.ZodError) return "VALIDATION";
  return "INTERNAL";
}

/** Record one settled handler call per the audit descriptor table. */
function recordAudit(
  channel: string,
  payload: unknown,
  ctx: { result?: unknown; errorCode?: string },
): void {
  if (!activeAuditLog) return;
  try {
    const fields = deriveAuditFields(channel, payload, ctx);
    if (!fields) return;
    const resultFailed =
      typeof ctx.result === "object" &&
      ctx.result !== null &&
      (ctx.result as { ok?: unknown }).ok === false;
    const outcome = ctx.errorCode !== undefined || resultFailed ? "error" : "ok";
    let detail = fields.detail;
    if (ctx.errorCode !== undefined) {
      detail = detail ? `${detail} (${ctx.errorCode})` : ctx.errorCode;
    } else if (resultFailed) {
      detail = detail ? `${detail} (AUTH_FAILED)` : "AUTH_FAILED";
    }
    activeAuditLog.append({
      action: fields.action,
      ...(fields.target !== undefined ? { target: fields.target } : {}),
      outcome,
      ...(detail !== undefined ? { detail } : {}),
    });
  } catch {
    // Auditing must never break the handler it observes.
  }
}

/**
 * Shut down every registered connection manager (app quit path).
 * Managers are de-registered and reject further acquires.
 * SFTP services shut down first (cancel transfers, close channels,
 * release references) before their connections close.
 */
export async function closeAllConnections(): Promise<void> {
  activeLockService?.dispose();
  activeLockService = null;
  activeAuditLog = null;
  activeSecretStore = null;
  shutdownAllAlertEngines();
  // Metrics first: its in-flight collections use pooled connections.
  await shutdownAllMetricsServices();
  // Then terminal sessions: they hold connection references and must
  // release them (and stop their timers) before connections close.
  await shutdownRegisteredTerminals();
  // Then SFTP: cancels transfers and releases its connection references.
  const sftpServices = [...registeredSftpServices];
  registeredSftpServices.length = 0;
  await Promise.all(sftpServices.map((s) => s.shutdown().catch(() => undefined)));
  // Then containers: ends followed log streams, releasing their references.
  const containerServices = [...registeredContainerServices];
  registeredContainerServices.length = 0;
  await Promise.all(containerServices.map((s) => s.shutdown().catch(() => undefined)));
  // Tunnels (T7b) hold connection references too: stop them (and cancel any
  // discovery scan) before connections close.
  const tunnelServices = [...registeredTunnelServices];
  registeredTunnelServices.length = 0;
  await Promise.all(tunnelServices.map((s) => s.shutdown().catch(() => undefined)));
  const discoveryServices = [...registeredDiscoveryServices];
  registeredDiscoveryServices.length = 0;
  await Promise.all(discoveryServices.map((s) => s.shutdown().catch(() => undefined)));
  registeredWolServices.length = 0;
  // Then scripts: cancels running batches (killing remote process groups
  // over second execs) and releases their references, before connections close.
  const scriptsServices = [...registeredScriptsServices];
  registeredScriptsServices.length = 0;
  await Promise.all(scriptsServices.map((s) => s.shutdown().catch(() => undefined)));
  // Assistant (T8a): aborts running turns and denies pending approvals
  // before pooled connections close underneath tool executions.
  const assistantServices = [...registeredAssistantServices];
  registeredAssistantServices.length = 0;
  await Promise.all(assistantServices.map((s) => s.shutdown().catch(() => undefined)));
  // T12b: fail any prompt still waiting for the user before closing sockets.
  const brokers = [...registeredAuthPromptBrokers];
  registeredAuthPromptBrokers.length = 0;
  for (const broker of brokers) broker.shutdown();
  const managers = [...registeredConnectionManagers];
  registeredConnectionManagers.length = 0;
  await Promise.all(managers.map((m) => m.shutdown().catch(() => undefined)));
}

/**
 * Close pooled connections WITHOUT shutting managers down or
 * de-registering them (e.g. after backup import replaces server
 * records). The next acquire reconnects with fresh profiles.
 */
export async function closeAllPooledConnections(): Promise<void> {
  // Drop cached SFTP channels first so their connection references are
  // released against the still-pooled entries, not a future acquire.
  await Promise.all(
    registeredSftpServices.map((s) => s.closeAllChannels().catch(() => undefined)),
  );
  // End followed container log streams against the still-pooled entries.
  await Promise.all(
    registeredContainerServices.map((s) => s.endAllStreams().catch(() => undefined)),
  );
  // Running tunnels reference pooled connections that are about to close.
  await Promise.all(
    registeredTunnelServices.map((s) => s.stopAll().catch(() => undefined)),
  );
  // Scripts batches keep running across a pooled close by design here:
  // their streams end with an error when the connection drops. (Full
  // shutdown via closeAllConnections cancels them properly.)
  await Promise.all(
    registeredConnectionManagers.map((m) => m.closeAll().catch(() => undefined)),
  );
}

export interface RegisterHandlerOptions {
  /** Extra guard run after sender validation, before payload parsing. */
  guard?: (event: IpcMainInvokeEvent) => void;
  /** Logger for unexpected (non-MeridianError) failures. */
  logger?: Logger;
}

export type IpcHandlerFn<S extends z.ZodType, R> = (
  payload: z.infer<S>,
  event: IpcMainInvokeEvent,
) => R | Promise<R>;

function senderUrl(event: IpcMainInvokeEvent): string {
  const frame = event.senderFrame;
  if (frame && typeof frame.url === "string") return frame.url;
  return "";
}

/** Validate that the request originates from the app's own frame. */
function assertAllowedSender(event: IpcMainInvokeEvent): void {
  const url = senderUrl(event);
  if (!isAllowedAppUrl(url)) {
    throw new MeridianError(
      "FORBIDDEN",
      "Request rejected: sender is not an allowed origin",
    );
  }
}

function serializeError(
  error: unknown,
  logger: Logger | undefined,
  channel: string,
): SerializedError {
  if (error instanceof MeridianError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.details === undefined ? {} : { details: error.details }),
    };
  }
  if (error instanceof z.ZodError) {
    return {
      code: "VALIDATION",
      message: `Invalid payload for ${channel}`,
      details: z.flattenError(error),
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  logger?.error(`IPC handler failed: ${channel}`, { error: message });
  return {
    code: "INTERNAL",
    message: "An unexpected error occurred",
    details: { message },
  };
}

/**
 * Register a single IPC handler. The only way handlers are attached.
 *
 * - Validates the sender frame origin.
 * - Parses `rawPayload` with `schema`.
 * - Wraps the result in an {@link IpcResult} envelope.
 * - Maps MeridianError / ZodError / unknown errors to serialized codes.
 */
export function registerHandler<S extends z.ZodType, R>(
  channel: string,
  schema: S,
  fn: IpcHandlerFn<S, R>,
  options?: RegisterHandlerOptions,
): void {
  const logger = options?.logger;
  ipcMain.handle(
    channel,
    async (event: IpcMainInvokeEvent, rawPayload: unknown): Promise<IpcResult<R>> => {
      let parsedPayload: unknown;
      let hasParsedPayload = false;
      try {
        assertAllowedSender(event);
        options?.guard?.(event);
        // Central app-lock gate (T8c): while locked, only the explicit
        // allow-list (lock status/unlock, window controls, quit, redacted
        // bootstrap) may run; every other channel rejects with LOCKED.
        // Checked before payload parsing so a locked call cannot smuggle
        // anything into the audit derivation either.
        if (isAppLockedNow() && !isChannelAllowedWhileLocked(channel)) {
          throw new MeridianError("LOCKED", "Application is locked");
        }
        // T12a secret-store gate: while the store needs a passphrase, only
        // its own status/unlock channels (plus redacted bootstrap, window
        // controls, quit, lock status) may run. Unlocking the store is the
        // first step — it composes with the app lock by running before it.
        if (isSecretsLockedNow() && !isChannelAllowedWhileSecretsLocked(channel)) {
          throw new MeridianError("LOCKED", "Secret store is locked");
        }
        const payload = schema.parse(rawPayload);
        parsedPayload = payload;
        hasParsedPayload = true;
        const data = await fn(payload, event);
        recordAudit(channel, payload, { result: data });
        return { ok: true, data };
      } catch (error) {
        if (hasParsedPayload) {
          recordAudit(channel, parsedPayload, {
            errorCode: errorCodeOf(error),
          });
        }
        return { ok: false, error: serializeError(error, logger, channel) };
      }
    },
  );
}

/** Send a {@link MeridianEvent} to every open window. */
export function broadcast(event: MeridianEvent): void {
  // While locked, drop every event except lock-state and settings-theme
  // events (the lock screen needs those two). Background work continues in
  // main; the renderer re-syncs from bootstrap after unlock.
  if (isAppLockedNow() && !shouldDeliverEventWhileLocked(event)) return;
  if (isSecretsLockedNow() && !shouldDeliverEventWhileSecretsLocked(event)) {
    return;
  }
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    try {
      window.webContents.send(EVENT_CHANNEL, event);
    } catch {
      // A window may be tearing down; never let broadcast throw.
    }
  }
}

function isWindowFocused(): boolean {
  const win = getMainWindow();
  if (!win) return false;
  try {
    return win.isFocused() && win.isVisible();
  } catch {
    return false;
  }
}

/** Show a decided native notification; clicking focuses + navigates. Never throws. */
function showDecisionNotification(
  decision: NotificationDecision,
  onClick: () => void,
): void {
  try {
    if (!Notification.isSupported()) return;
    const notification = new Notification({
      title: decision.title,
      body: decision.body,
    });
    notification.on("click", () => {
      try {
        focusMainWindow();
      } catch {
        // Best effort.
      }
      onClick();
    });
    notification.show();
  } catch {
    // Notifications must never break the caller.
  }
}

export function registerAllIpc(ctx: IpcContext): void {
  // One shared connection pool + inventory/key/metrics services for the
  // whole app. Created before the app handlers so bootstrap can read the
  // live monitoring state from the metrics service.
  const authPromptBroker =
    ctx.authPromptBroker ??
    new AuthPromptBroker({ emit: broadcast, isLocked: () => isAppLockedNow() });
  ctx.authPromptBroker = authPromptBroker;
  ctx.connectionManager?.setAuthPromptBroker(authPromptBroker);
  const connectionManager =
    ctx.connectionManager ??
    new ConnectionManager({
      store: ctx.store,
      secrets: ctx.secrets,
      logger: ctx.logger,
      authPromptBroker,
    });
  const inventory = new InventoryService({
    store: ctx.store,
    secrets: ctx.secrets,
    logger: ctx.logger,
    emit: broadcast,
    connectionManager,
    authPromptBroker,
  });
  const keys = new KeyService({
    store: ctx.store,
    secrets: ctx.secrets,
    logger: ctx.logger,
    emit: broadcast,
    connectionManager,
  });
  const metrics =
    ctx.metricsService ??
    new MetricsService({
      store: ctx.store,
      connectionManager,
      logger: ctx.logger,
      emit: broadcast,
    });
  ctx.metricsService = metrics;

  // Security backend (T8c): app lock + audit log singletons. Created before
  // any handler registration so the central gate/hook in registerHandler and
  // broadcast are live from the first channel. On unlock, held terminal
  // data is released to the renderer.
  let auditLogRef: AuditLog | null = ctx.auditLog ?? null;
  const lock =
    ctx.lockService ??
    new LockService({
      filePath: ctx.paths.lockFile,
      getSecuritySettings: () => ctx.store.data.settings.security,
      onStateChange: (status) => broadcast({ type: "lock:state", status }),
      onUnlocked: () => flushAllHeldTerminalData(),
      // T10d M6a: successful unlock + lock engagement (with reason) are
      // audited here; the passcode never reaches this sink.
      onAudit: (action, detail) => {
        try {
          auditLogRef?.append({
            action,
            outcome: "ok",
            ...(detail !== undefined ? { detail } : {}),
          });
        } catch {
          // Best effort; auditing must not break lock transitions.
        }
      },
    });
  ctx.lockService = lock;
  activeLockService = lock;
  const audit =
    ctx.auditLog ??
    new AuditLog({
      filePath: ctx.paths.auditLogFile,
      onAppend: (entry) => broadcast({ type: "audit:appended", entry }),
    });
  auditLogRef = audit;
  ctx.auditLog = audit;
  activeAuditLog = audit;
  /* T12a: arm the secret-store gate before any handler registers. */
  activeSecretStore = ctx.secrets;

  // Alerts engine subscribes to the metrics service. Real desktop
  // notifications go through Electron's Notification (guarded, never throws),
  // decided by the pure `decideNotification` (T10d M4): redacted while
  // locked, click focuses the window and navigates to the alert.
  const alerts =
    ctx.alertEngine ??
    new AlertEngine({
      store: ctx.store,
      emit: broadcast,
      logger: ctx.logger,
      metrics,
      // T10d M6b: containers overview for `container` rules, fetched lazily
      // (the service is created below; read at call time). Unavailable =
      // unknown, never firing.
      fetchContainers: async (serverId) => {
        const svc = ctx.containersService;
        if (!svc) return null;
        const overview = await svc.overview(serverId);
        return overview.available ? overview.containers : null;
      },
      notify: ({ title, body, severity, kind, alertId, serverId }) => {
        const decision = decideNotification({
          kind: kind ?? "alert",
          locked: isAppLockedNow(),
          windowFocused: isWindowFocused(),
          settings: ctx.store.data.settings.notifications,
          title,
          body,
          severity,
        });
        if (!decision) return;
        showDecisionNotification(decision, () => {
          broadcast({
            type: "menu:action",
            action: "open-alert",
            ...(alertId !== undefined ? { alertId } : {}),
            ...(serverId !== undefined ? { serverId } : {}),
          });
        });
      },
    });
  ctx.alertEngine = alerts;

  registerAppIpc(ctx);
  registerSecretsIpc(ctx);
  registerLockIpc(ctx);
  registerAuditIpc(ctx);
  registerSettingsIpc(ctx);
  registerLogsIpc(ctx);
  registerBackupIpc(ctx);
  registerShellIpc(ctx);
  registerTestIpc(ctx);

  const sftp = new SftpService({
    store: ctx.store,
    secrets: ctx.secrets,
    logger: ctx.logger,
    emit: broadcast,
    connectionManager,
    authPromptBroker,
  });

  const containers =
    ctx.containersService ??
    new ContainerService({
      store: ctx.store,
      logger: ctx.logger,
      emit: broadcast,
      connectionManager,
    });
  ctx.containersService = containers;
  const tunnels =
    ctx.tunnelService ??
    new TunnelService({
      store: ctx.store,
      logger: ctx.logger,
      emit: broadcast,
      connectionManager,
    });
  ctx.tunnelService = tunnels;
  const wol =
    ctx.wolService ?? new WolService({ store: ctx.store, logger: ctx.logger });
  ctx.wolService = wol;
  const discovery =
    ctx.discoveryService ??
    new DiscoveryService({ store: ctx.store, logger: ctx.logger, emit: broadcast });
  ctx.discoveryService = discovery;

  const scripts =
    ctx.scriptsService ??
    new ScriptsService({
      store: ctx.store,
      logger: ctx.logger,
      emit: broadcast,
      connectionManager,
      // T10d M4: notify when a batch finishes while the window is not
      // focused (decision function gates on settings/focus/lock). The text
      // is only the batch name + status — never command output.
      onBatchFinished: (batch) => {
        const decision = decideNotification({
          kind: "script-finished",
          locked: isAppLockedNow(),
          windowFocused: isWindowFocused(),
          settings: ctx.store.data.settings.notifications,
          batchName: batch.name,
          batchStatus: batch.status,
        });
        if (!decision) return;
        showDecisionNotification(decision, () => {
          broadcast({ type: "menu:action", action: "open-batch", batchId: batch.id });
        });
      },
    });
  ctx.scriptsService = scripts;

  const assistant =
    ctx.assistantService ??
    new AssistantService({
      store: ctx.store,
      secrets: ctx.secrets,
      logger: ctx.logger,
      emit: broadcast,
      connectionManager,
      metricsService: metrics,
      sftpService: sftp,
      containersService: containers,
    });
  ctx.assistantService = assistant;

  const proxies =
    ctx.proxyService ??
    new ProxyService({ store: ctx.store, secrets: ctx.secrets, emit: broadcast });
  ctx.proxyService = proxies;
  registerProxiesIpc(ctx, proxies);
  registerServersIpc(ctx, inventory, alerts, tunnels);
  registerGroupsIpc(ctx, inventory);
  registerKeysIpc(ctx, keys);
  registerHostKeysIpc(ctx);
  registerMetricsIpc(ctx, metrics);
  registerTerminalIpc(ctx, connectionManager);
  registerAlertsIpc(ctx, alerts);
  registerSftpIpc(ctx, sftp);
  registerContainersIpc(ctx, containers);
  registerTunnelsIpc(ctx, tunnels, wol, discovery);
  // autoStart tunnels come up after registration; failures become `error`
  // state in the service and never block app startup.
  void tunnels.startAutoStart().catch(() => undefined);
  registerScriptsIpc(ctx, scripts);
  registerAssistantIpc(ctx, assistant);
  registerAuthIpc(ctx, authPromptBroker, connectionManager);

  // Register connection manager + metrics shutdown on app quit handled by caller.
  registeredConnectionManagers.push(connectionManager);
  registeredMetricsServices.push(metrics);
  registeredAlertEngines.push(alerts);
  registeredSftpServices.push(sftp);
  registeredContainerServices.push(containers);
  registeredTunnelServices.push(tunnels);
  registeredWolServices.push(wol);
  registeredDiscoveryServices.push(discovery);
  registeredScriptsServices.push(scripts);
  registeredAssistantServices.push(assistant);
  registeredAuthPromptBrokers.push(authPromptBroker);
}
