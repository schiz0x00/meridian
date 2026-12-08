import { z } from "zod";
import { IPC } from "../../shared/ipc";
import {
  keyGenerateSchema,
  keyImportSchema,
  keyInstallSchema,
  serverIdSchema,
} from "../../shared/schemas";
import type { KeyService } from "../services/keys";
import { registerHandler, type IpcContext } from "./index";

const voidSchema = z.void();

export function registerKeysIpc(ctx: IpcContext, keys: KeyService): void {
  const logger = ctx.logger;

  registerHandler(IPC.keysList, voidSchema, () => keys.list(), { logger });

  registerHandler(
    IPC.keysGenerate,
    keyGenerateSchema,
    (input) => keys.generate(input),
    {
      logger,
    },
  );

  registerHandler(IPC.keysImport, keyImportSchema, (input) => keys.import(input), {
    logger,
  });

  registerHandler(IPC.keysDelete, serverIdSchema, ({ id }) => keys.remove(id), {
    logger,
  });

  registerHandler(
    IPC.keysInstall,
    keyInstallSchema,
    ({ keyId, serverId }) => keys.install(keyId, serverId),
    { logger },
  );
}
