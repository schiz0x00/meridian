import { z } from "zod";
import { IPC } from "../../shared/ipc";
import {
  serverDuplicateSchema,
  serverIdSchema,
  serverInputSchema,
  serversCreateManySchema,
  serverTestSchema,
  serverUpdateSchema,
} from "../../shared/schemas";
import type { InventoryService } from "../services/inventory";
import type { AlertEngine } from "../alerts/engine";
import type { TunnelService } from "../tunnels/service";
import { registerHandler, type IpcContext } from "./index";

const voidSchema = z.void();

export function registerServersIpc(
  ctx: IpcContext,
  inventory: InventoryService,
  alerts?: AlertEngine,
  tunnels?: TunnelService,
): void {
  const logger = ctx.logger;

  registerHandler(IPC.serversList, voidSchema, () => inventory.listServers(), {
    logger,
  });

  registerHandler(
    IPC.serversCreate,
    serverInputSchema,
    (input) => inventory.createServer(input),
    { logger },
  );

  registerHandler(
    IPC.serversCreateMany,
    serversCreateManySchema,
    (input) => inventory.createManyServers(input),
    { logger },
  );

  registerHandler(
    IPC.serversUpdate,
    serverUpdateSchema,
    ({ id, input, clearPassword, clearPassphrase }) =>
      inventory.updateServer(id, input, { clearPassword, clearPassphrase }),
    { logger },
  );

  registerHandler(
    IPC.serversDelete,
    serverIdSchema,
    async ({ id }) => {
      const result = inventory.deleteServer(id);
      alerts?.handleServerDeleted(id);
      await tunnels?.handleServerDeleted(id);
      return result;
    },
    { logger },
  );

  registerHandler(
    IPC.serversDuplicate,
    serverDuplicateSchema,
    ({ id, name }) => inventory.duplicateServer(id, name),
    { logger },
  );

  registerHandler(
    IPC.serversTest,
    serverTestSchema,
    (input) => inventory.probeServer(input),
    { logger },
  );
}
