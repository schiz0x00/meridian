import { shell } from "electron";
import { z } from "zod";
import { IPC } from "../../shared/ipc";
import { logsListSchema } from "../../shared/schemas";
import { registerHandler, type IpcContext } from "./index";

const voidSchema = z.void();

export function registerLogsIpc(ctx: IpcContext): void {
  const logger = ctx.logger;

  registerHandler(IPC.logsList, logsListSchema, ({ limit }) => logger.entries(limit), {
    logger,
  });

  registerHandler(
    IPC.logsClear,
    voidSchema,
    () => {
      logger.clear();
    },
    { logger },
  );

  registerHandler(
    IPC.logsOpenFolder,
    voidSchema,
    async () => {
      await shell.openPath(ctx.paths.logsDir);
    },
    { logger },
  );
}
