import type { WebContents } from "electron";
import { z } from "zod";
import { TERMINAL_DATA_CHANNEL } from "../../shared/constants";
import { IPC } from "../../shared/ipc";
import type { MeridianEvent } from "../../shared/ipc";
import {
  terminalAckSchema,
  terminalAttachSchema,
  terminalCloseSchema,
  terminalOpenSchema,
  terminalResizeSchema,
  terminalWriteSchema,
} from "../../shared/schemas";
import type { ConnectionManager } from "../ssh/connection-manager";
import { TerminalService } from "../terminal/service";
import { HeldTerminalDataGate } from "../lock/terminal-gate";
import {
  broadcast,
  getActiveLockService,
  registerHandler,
  type IpcContext,
} from "./index";

const voidSchema = z.void();

/** Terminal services created by {@link registerTerminalIpc}; shut down on quit. */
export const registeredTerminalServices: TerminalService[] = [];

/** Held-data gates (T8c); flushed on unlock via {@link flushAllHeldTerminalData}. */
const registeredTerminalGates: HeldTerminalDataGate[] = [];
const registeredTerminalGateCleanups: (() => void)[] = [];

/** Release terminal output held while the app was locked, in order. */
export function flushAllHeldTerminalData(): void {
  for (const gate of registeredTerminalGates) gate.flush();
  for (const cleanup of registeredTerminalGateCleanups) {
    try {
      cleanup();
    } catch {
      // best effort
    }
  }
}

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

  // T10b stream offsets: the held-data gate delivers every chunk exactly
  // once, in stream order, so a per-session cumulative counter here equals
  // the chunk's stream offset. The renderer uses it to de-dupe replay vs
  // live after a re-attach (see terminal.attach).
  const streamSeqBySession = new Map<string, number>();
  const deliverData = (sessionId: string, bytes: Uint8Array): void => {
    const seq = streamSeqBySession.get(sessionId) ?? 0;
    streamSeqBySession.set(sessionId, seq + bytes.byteLength);
    const owner = owners.get(sessionId);
    if (!owner || owner.isDestroyed()) return;
    try {
      owner.send(TERMINAL_DATA_CHANNEL, sessionId, bytes, seq);
    } catch {
      // Window tearing down; drop the chunk.
    }
  };

  // While locked, output is held by the gate (the service still records it
  // against the 2 MB flow-control window, so memory stays bounded) and
  // released in order on unlock. Sessions keep running meanwhile.
  const gate = new HeldTerminalDataGate({
    isLocked: () => getActiveLockService()?.isLocked() ?? false,
    send: deliverData,
  });
  registeredTerminalGates.push(gate);
  const sendData = (sessionId: string, bytes: Uint8Array): void => {
    gate.push(sessionId, bytes);
  };

  const emit = (event: MeridianEvent): void => {
    broadcast(event);
    if (event.type === "terminal:exit") {
      // While locked, keep the owner so held trailing output can still be
      // delivered on unlock; cleanup runs in flushAllHeldTerminalData.
      if (!(getActiveLockService()?.isLocked() ?? false)) {
        owners.delete(event.sessionId);
        streamSeqBySession.delete(event.sessionId);
      }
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
  registeredTerminalGateCleanups.push(() => {
    const live = new Set(service.list().map((s) => s.id));
    for (const sessionId of [...owners.keys()]) {
      if (!live.has(sessionId)) owners.delete(sessionId);
    }
    for (const sessionId of [...streamSeqBySession.keys()]) {
      if (!live.has(sessionId)) streamSeqBySession.delete(sessionId);
    }
  });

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

  // T10b: list includes just-ended tombstones so a re-attaching renderer
  // can show a session that ended while locked (with its exit state).
  registerHandler(IPC.terminalList, voidSchema, () => service.list(true), { logger });

  // T10b re-attach: transfer ownership to the calling window and return the
  // bounded replay. Live bytes keep flowing through the gate/seq path; the
  // renderer de-dupes buffered chunks against replayEndSeq.
  registerHandler(
    IPC.terminalAttach,
    terminalAttachSchema,
    ({ sessionId }, event) => {
      hookSenderDestroyed(event.sender);
      const result = service.attach(sessionId);
      if (event.sender.isDestroyed()) {
        void service.close(sessionId).catch(() => undefined);
      } else {
        owners.set(sessionId, event.sender);
      }
      return result;
    },
    { logger },
  );

  return service;
}
