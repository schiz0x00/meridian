import { IPC } from "../../shared/ipc";
import { groupSchema, groupUpdateSchema, serverIdSchema } from "../../shared/schemas";
import type { InventoryService } from "../services/inventory";
import { registerHandler, type IpcContext } from "./index";

export function registerGroupsIpc(ctx: IpcContext, inventory: InventoryService): void {
  const logger = ctx.logger;

  registerHandler(
    IPC.groupsCreate,
    groupSchema,
    (input) => inventory.createGroup(input),
    {
      logger,
    },
  );

  registerHandler(
    IPC.groupsUpdate,
    groupUpdateSchema,
    ({ id, input }) => inventory.updateGroup(id, input),
    { logger },
  );

  registerHandler(
    IPC.groupsDelete,
    serverIdSchema,
    ({ id }) => inventory.deleteGroup(id),
    {
      logger,
    },
  );
}
