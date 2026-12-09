import { app, shell } from "electron";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { IPC, MeridianError } from "../../shared/ipc";
import {
  openExternalSchema,
  showItemInFolderSchema,
  windowActionSchema,
} from "../../shared/schemas";
import type {
  AiProviderSnapshot,
  BootstrapSnapshot,
  Group,
  KeyMeta,
  KnownHostSnapshot,
  MonitoringState,
  PersistedState,
  SecretsStatus,
} from "../../shared/types";
import { isTestMode } from "../paths";
import { getMainWindow, setAppQuitting, windowActionResult } from "../window";
import { getActiveLockService, registerHandler, type IpcContext } from "./index";
import { secretsStatusOf } from "./secrets";

const voidSchema = z.void();

function nonEmpty(value: string | undefined): boolean {
  return typeof value === "string" && value.length > 0;
}

export { toServerSnapshot } from "../services/inventory";
import { toServerSnapshot } from "../services/inventory";
import { toProxySnapshot } from "../services/proxies";

function toProviderSnapshot(provider: {
  id: string;
  name: string;
  kind: "openai" | "anthropic" | "openai-compatible";
  baseUrl: string;
  model: string;
  apiKeyRef?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}): AiProviderSnapshot {
  return {
    id: provider.id,
    name: provider.name,
    kind: provider.kind,
    baseUrl: provider.baseUrl,
    model: provider.model,
    enabled: provider.enabled,
    hasApiKey: nonEmpty(provider.apiKeyRef),
    createdAt: provider.createdAt,
    updatedAt: provider.updatedAt,
  };
}

function secretsStatus(ctx: IpcContext): SecretsStatus {
  return secretsStatusOf(ctx);
}

/**
 * Redacted bootstrap returned while the app is locked (T8c): only what the
 * lock screen needs — theme/density-carrying settings, app version, lock
 * state. No servers, keys, hosts, alerts or counts (collections are empty
 * and monitoring is reported inactive).
 */
function buildRedactedBootstrap(ctx: IpcContext): BootstrapSnapshot {
  const state: PersistedState = ctx.store.data;
  return {
    version: ctx.version,
    platform: process.platform,
    isTestMode: isTestMode(),
    servers: [],
    groups: [],
    keys: [],
    settings: state.settings,
    alertRules: [],
    tunnels: [],
    snippets: [],
    knownHosts: [],
    assistant: { providers: [], conversationCount: 0 },
    window: { maximized: getMainWindow()?.isMaximized() ?? false },
    monitoring: {
      active: false,
      paused: false,
      intervalSeconds: state.settings.monitoring.intervalSeconds,
      serversMonitored: 0,
    },
    secrets: secretsStatus(ctx),
    /* True only for the app lock; a secrets-only redaction leaves this
       false so the renderer shows the passphrase screen, not the lock
       screen (the secret store unlocks first, T12a). */
    appLocked: (ctx.lockService ?? getActiveLockService())?.isLocked() ?? false,
    ...((ctx.lockService ?? getActiveLockService())
      ? { lock: (ctx.lockService ?? getActiveLockService())?.status() }
      : {}),
  };
}

function buildBootstrap(ctx: IpcContext): BootstrapSnapshot {
  // While locked the central gate still allows app:bootstrap through, but it
  // must answer with the redacted snapshot only. The same redacted shape is
  // returned while the secret store awaits its passphrase (T12a): no
  // servers, keys or settings beyond theme, plus the secrets status.
  const lock = ctx.lockService ?? getActiveLockService();
  if (lock?.isLocked() || ctx.secrets.needsUnlock()) {
    return buildRedactedBootstrap(ctx);
  }
  const state: PersistedState = ctx.store.data;
  const groups: Group[] = state.groups;
  const keys: KeyMeta[] = state.keys;
  const knownHosts: KnownHostSnapshot[] = Object.values(state.knownHosts);

  const monitoring: MonitoringState = ctx.metricsService
    ? ctx.metricsService.getMonitoringState()
    : {
        active: false,
        paused: false,
        intervalSeconds: state.settings.monitoring.intervalSeconds,
        serversMonitored: 0,
      };

  return {
    version: ctx.version,
    platform: process.platform,
    isTestMode: isTestMode(),
    servers: state.servers.map(toServerSnapshot),
    groups,
    keys,
    settings: state.settings,
    alertRules: state.alertRules,
    tunnels: state.tunnels,
    snippets: state.snippets,
    knownHosts,
    assistant: {
      providers: state.assistant.providers.map(toProviderSnapshot),
      conversationCount: state.assistant.conversations.length,
    },
    window: { maximized: getMainWindow()?.isMaximized() ?? false },
    monitoring,
    secrets: secretsStatus(ctx),
    proxyProfiles: state.proxyProfiles.map(toProxySnapshot),
  };
}

export function registerAppIpc(ctx: IpcContext): void {
  const logger = ctx.logger;

  registerHandler(IPC.appBootstrap, voidSchema, () => buildBootstrap(ctx), { logger });

  registerHandler(
    IPC.appWindow,
    windowActionSchema,
    (action) => windowActionResult(action),
    { logger },
  );

  registerHandler(
    IPC.appOpenExternal,
    openExternalSchema,
    async ({ url }) => {
      // Schema already restricts to http(s); re-check defensively.
      if (!/^https?:\/\//i.test(url)) {
        throw new MeridianError("VALIDATION", "Only http(s) URLs may be opened");
      }
      await shell.openExternal(url);
    },
    { logger },
  );

  registerHandler(
    IPC.appShowItemInFolder,
    showItemInFolderSchema,
    ({ path }) => {
      if (!isAbsolute(path)) {
        throw new MeridianError("VALIDATION", "Path must be absolute");
      }
      shell.showItemInFolder(path);
    },
    { logger },
  );

  registerHandler(
    IPC.appQuit,
    voidSchema,
    () => {
      setAppQuitting(true);
      app.quit();
    },
    { logger },
  );
}
