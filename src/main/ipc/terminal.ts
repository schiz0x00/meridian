import type { WebContents } from "electron";
import { z } from "zod";
import { TERMINAL_DATA_CHANNEL } from "../../shared/constants";
import { IPC } from "../../shared/ipc";
import type { MeridianEvent } from "../../shared/ipc";
import {
  terminalAckSchema,
  terminalCloseSchema,
  terminalOpenSchema,
  terminalResizeSchema,
  terminalWriteSchema,
} from "../../shared/schemas";
import type { ConnectionManager } from "../ssh/connection-manager";
import { TerminalService } from "../terminal/service";
import { broadcast, registerHandler, type IpcContext } from "./index";

const voidSchema = z.void();

/** Terminal services created by {@link registerTerminalIpc}; shut down on quit. */
export const registeredTerminalServices: TerminalService[] = [];

/** Shut down every registered terminal service (before connections close). */
export async function shutdownRegisteredTerminals(): Promise<void> {
  const services = [...registeredTerminalServices];
  registeredTerminalServices.length = 0;
  for (const service of services) {
    try {
      service.shutdown();
    } catch {
      // best effort: app-quit path must not throw
    }
  }
}

/**
 * Terminal IPC. Raw output bytes are NOT broadcast: `sendData` delivers them
 * only to the `webContents` that opened the session. A window's sessions are
 * closed when its `webContents` is destroyed.
 */
export function registerTerminalIpc(
  ctx: IpcContext,
  connectionManager: ConnectionManager,
): TerminalService {
  const logger = ctx.logger;
  const owners = new Map<string, WebContents>();
  const hookedSenders = new Set<number>();

  const sendData = (sessionId: string, bytes: Uint8Array): void => {
    const owner = owners.get(sessionId);
    if (!owner || owner.isDestroyed()) return;
    try {
      owner.send(TERMINAL_DATA_CHANNEL, sessionId, bytes);
    } catch {
      // Window tearing down; drop the chunk.
    }
  };

  const emit = (event: MeridianEvent): void => {
    broadcast(event);
    if (event.type === "terminal:exit") {
      owners.delete(event.sessionId);
    }
  };

  const service = new TerminalService({
    store: ctx.store,
    connectionManager,
    logger,
    emit,
    sendData,
  });
  registeredTerminalServices.push(service);

  const hookSenderDestroyed = (sender: WebContents): void => {
    const id = sender.id;
    if (hookedSenders.has(id)) return;
    hookedSenders.add(id);
    sender.on("destroyed", () => {
      hookedSenders.delete(id);
      for (const [sessionId, owner] of [...owners.entries()]) {
        if (owner === sender) {
          owners.delete(sessionId);
          void service.close(sessionId).catch(() => undefined);
        }
      }
    });
  };

  registerHandler(
    IPC.terminalOpen,
    terminalOpenSchema,
    async (input, event) => {
      hookSenderDestroyed(event.sender);
      const session = await service.open(input);
      // Recorded after open resolves; any output produced before this point
      // is still buffered/coalesced in main and flushed on the next tick,
      // and the IPC continuation runs before further socket I/O. If the
      // window died meanwhile, close the just-opened session immediately.
      if (event.sender.isDestroyed()) {
        void service.close(session.id).catch(() => undefined);
      } else {
        owners.set(session.id, event.sender);
      }
      return session;
    },
    { logger },
  );

  registerHandler(
    IPC.terminalWrite,
    terminalWriteSchema,
    ({ sessionId, data }) => service.write(sessionId, data),
    { logger },
  );

  registerHandler(
    IPC.terminalResize,
    terminalResizeSchema,
    ({ sessionId, cols, rows }) => service.resize(sessionId, cols, rows),
    { logger },
  );

  registerHandler(
    IPC.terminalClose,
    terminalCloseSchema,
    ({ sessionId }) => service.close(sessionId),
    { logger },
  );

  registerHandler(
    IPC.terminalAck,
    terminalAckSchema,
    ({ sessionId, bytes }) => service.ack(sessionId, bytes),
    { logger },
  );

  registerHandler(IPC.terminalList, voidSchema, () => service.list(), { logger });

  return service;
}
