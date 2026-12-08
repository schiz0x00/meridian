import { z } from "zod";
import { IPC } from "../../shared/ipc";
import {
  discoveryCancelSchema,
  discoveryScanSchema,
  tunnelIdSchema,
  tunnelSchema,
  tunnelUpdateSchema,
  wolWakeSchema,
  wolWakeServerSchema,
} from "../../shared/schemas";
import type { DiscoveryService } from "../discovery/service";
import type { TunnelService } from "../tunnels/service";
import type { WolService } from "../wol/wol";
import { registerHandler, type IpcContext } from "./index";

const voidSchema = z.void();

/** Tunnels / Wake-on-LAN / Discovery IPC (T7b). */
export function registerTunnelsIpc(
  ctx: IpcContext,
  tunnels: TunnelService,
  wol: WolService,
  discovery: DiscoveryService,
): void {
  const logger = ctx.logger;

  registerHandler(IPC.tunnelsList, voidSchema, () => tunnels.list(), { logger });
  registerHandler(IPC.tunnelsCreate, tunnelSchema, (input) => tunnels.create(input), {
    logger,
  });
  registerHandler(
    IPC.tunnelsUpdate,
    tunnelUpdateSchema,
    ({ id, input }) => tunnels.update(id, input),
    { logger },
  );
  registerHandler(IPC.tunnelsRemove, tunnelIdSchema, ({ id }) => tunnels.remove(id), {
    logger,
  });
  registerHandler(IPC.tunnelsStart, tunnelIdSchema, ({ id }) => tunnels.start(id), {
    logger,
  });
  registerHandler(IPC.tunnelsStop, tunnelIdSchema, ({ id }) => tunnels.stop(id), {
    logger,
  });

  registerHandler(
    IPC.wolWake,
    wolWakeSchema,
    ({ mac, broadcast, port }) =>
      wol.wake({
        mac,
        ...(broadcast !== undefined ? { broadcast } : {}),
        ...(port !== undefined ? { port } : {}),
      }),
    { logger },
  );
  registerHandler(
    IPC.wolWakeServer,
    wolWakeServerSchema,
    ({ serverId }) => wol.wakeServer(serverId),
    { logger },
  );

  registerHandler(IPC.discoveryInterfaces, voidSchema, () => discovery.interfaces(), {
    logger,
  });
  registerHandler(
    IPC.discoveryScan,
    discoveryScanSchema,
    ({ cidr, port }) =>
      discovery.scan({ cidr, ...(port !== undefined ? { port } : {}) }),
    { logger },
  );
  registerHandler(
    IPC.discoveryCancel,
    discoveryCancelSchema,
    ({ scanId }) => discovery.cancel(scanId),
    { logger },
  );
}
