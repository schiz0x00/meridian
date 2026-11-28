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
  ServerProfile,
  ServerSnapshot,
  SecretsStatus,
} from "../../shared/types";
import { isTestMode } from "../paths";
import { getMainWindow, windowActionResult } from "../window";
import { registerHandler, type IpcContext } from "./index";

const voidSchema = z.void();

function nonEmpty(value: string | undefined): boolean {
  return typeof value === "string" && value.length > 0;
}

export function toServerSnapshot(server: ServerProfile): ServerSnapshot {
  const { passwordRef, keyPassphraseRef, ...rest } = server;

  const snapshot: ServerSnapshot = {
    ...rest,
    hasPassword: nonEmpty(passwordRef),
    hasKey: nonEmpty(server.keyId),
    hasKeyPassphrase: nonEmpty(keyPassphraseRef),
  };
  return snapshot;
}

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
  const status: SecretsStatus = {
    mode: ctx.secrets.mode,
    locked: ctx.secrets.needsUnlock(),
  };
  const backend = ctx.secrets.storageBackend;
  if (backend !== undefined) status.backend = backend;
  return status;
}

function buildBootstrap(ctx: IpcContext): BootstrapSnapshot {
  const state: PersistedState = ctx.store.data;
  const groups: Group[] = state.groups;
  const keys: KeyMeta[] = state.keys;
  const knownHosts: KnownHostSnapshot[] = Object.values(state.knownHosts);

  const monitoring: MonitoringState = {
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
      app.quit();
    },
    { logger },
  );
}
