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
import { registerTerminalIpc, shutdownRegisteredTerminals } from "./terminal";
import { registerTestIpc } from "./test";
import { ConnectionManager } from "../ssh/connection-manager";
import { SftpService } from "../sftp/service";
import { ContainerService } from "../containers/service";
import { registerContainersIpc } from "./containers";
import { ScriptsService } from "../scripts/service";
import { registerScriptsIpc } from "./scripts";
import { InventoryService } from "../services/inventory";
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

/**
 * Shut down every registered connection manager (app quit path).
 * Managers are de-registered and reject further acquires.
 * SFTP services shut down first (cancel transfers, close channels,
 * release references) before their connections close.
 */
export async function closeAllConnections(): Promise<void> {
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
      try {
        assertAllowedSender(event);
        options?.guard?.(event);
        const payload = schema.parse(rawPayload);
        const data = await fn(payload, event);
        return { ok: true, data };
      } catch (error) {
        return { ok: false, error: serializeError(error, logger, channel) };
      }
    },
  );
}

/** Send a {@link MeridianEvent} to every open window. */
export function broadcast(event: MeridianEvent): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue;
    try {
      window.webContents.send(EVENT_CHANNEL, event);
    } catch {
      // A window may be tearing down; never let broadcast throw.
    }
  }
}

export function registerAllIpc(ctx: IpcContext): void {
  // One shared connection pool + inventory/key/metrics services for the
  // whole app. Created before the app handlers so bootstrap can read the
  // live monitoring state from the metrics service.
  const connectionManager =
    ctx.connectionManager ??
    new ConnectionManager({
      store: ctx.store,
      secrets: ctx.secrets,
      logger: ctx.logger,
    });
  const inventory = new InventoryService({
    store: ctx.store,
    secrets: ctx.secrets,
    logger: ctx.logger,
    emit: broadcast,
    connectionManager,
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

  // Alerts engine subscribes to the metrics service. Real desktop
  // notifications go through Electron's Notification (guarded, never throws).
  const alerts =
    ctx.alertEngine ??
    new AlertEngine({
      store: ctx.store,
      emit: broadcast,
      logger: ctx.logger,
      metrics,
      notify: ({ title, body }) => {
        try {
          if (Notification.isSupported()) {
            const notification = new Notification({ title, body });
            notification.show();
          }
        } catch {
          // Notifications must never break alert evaluation.
        }
      },
    });
  ctx.alertEngine = alerts;

  registerAppIpc(ctx);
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
}
