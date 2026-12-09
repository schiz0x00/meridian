import { z } from "zod";
import { IPC } from "../../shared/ipc";
import {
  proxyDeleteSchema,
  proxySaveSchema,
  proxyTestSchema,
} from "../../shared/schemas";
import type { ProxyService } from "../services/proxies";
import { registerHandler, type IpcContext } from "./index";

const voidSchema = z.void();

export function registerProxiesIpc(ctx: IpcContext, proxies: ProxyService): void {
  const logger = ctx.logger;

  registerHandler(IPC.proxiesList, voidSchema, () => proxies.list(), { logger });

  registerHandler(
    IPC.proxiesSave,
    proxySaveSchema,
    ({ input, id, clearPassword }) => proxies.save(input, id, { clearPassword }),
    { logger },
  );

  registerHandler(
    IPC.proxiesDelete,
    proxyDeleteSchema,
    ({ id }) => proxies.remove(id),
    { logger },
  );

  registerHandler(IPC.proxiesTest, proxyTestSchema, (input) => proxies.test(input), {
    logger,
  });
}
