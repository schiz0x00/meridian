import { BrowserWindow, ipcMain } from "electron";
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
import { registerLogsIpc } from "./logs";
import { registerSettingsIpc } from "./settings";
import { registerShellIpc } from "./shell";
import { registerTestIpc } from "./test";

export interface IpcContext {
  store: JsonStore<PersistedState>;
  secrets: SecretStore;
  logger: Logger;
  paths: AppPaths;
  version: string;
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
  registerAppIpc(ctx);
  registerSettingsIpc(ctx);
  registerLogsIpc(ctx);
  registerBackupIpc(ctx);
  registerShellIpc(ctx);
  registerTestIpc(ctx);
}
