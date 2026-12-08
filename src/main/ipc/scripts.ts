import { z } from "zod";
import { IPC } from "../../shared/ipc";
import {
  scriptsCancelSchema,
  scriptsDeleteBatchSchema,
  scriptsDeleteSnippetSchema,
  scriptsOutputSchema,
  scriptsRunSchema,
  scriptsSaveSnippetSchema,
} from "../../shared/schemas";
import type { ScriptsService } from "../scripts/service";
import { registerHandler, type IpcContext } from "./index";

const voidSchema = z.void();

export function registerScriptsIpc(ctx: IpcContext, scripts: ScriptsService): void {
  const logger = ctx.logger;

  registerHandler(IPC.scriptsListSnippets, voidSchema, () => scripts.listSnippets(), {
    logger,
  });

  registerHandler(
    IPC.scriptsSaveSnippet,
    scriptsSaveSnippetSchema,
    ({ input, id }) => scripts.saveSnippet(input, id),
    { logger },
  );

  registerHandler(
    IPC.scriptsDeleteSnippet,
    scriptsDeleteSnippetSchema,
    ({ id }) => scripts.deleteSnippet(id),
    { logger },
  );

  registerHandler(IPC.scriptsRun, scriptsRunSchema, (input) => scripts.run(input), {
    logger,
  });

  registerHandler(
    IPC.scriptsCancel,
    scriptsCancelSchema,
    ({ batchId, serverId }) => scripts.cancel(batchId, serverId),
    { logger },
  );

  registerHandler(IPC.scriptsBatches, voidSchema, () => scripts.batches(), { logger });

  registerHandler(
    IPC.scriptsOutput,
    scriptsOutputSchema,
    ({ runId }) => scripts.output(runId),
    { logger },
  );

  registerHandler(
    IPC.scriptsDeleteBatch,
    scriptsDeleteBatchSchema,
    ({ batchId }) => scripts.deleteBatch(batchId),
    { logger },
  );

  registerHandler(IPC.scriptsClearHistory, voidSchema, () => scripts.clearHistory(), {
    logger,
  });
}
