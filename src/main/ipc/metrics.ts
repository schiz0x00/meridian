import { z } from "zod";
import { IPC } from "../../shared/ipc";
import {
  metricsHistorySchema,
  metricsRefreshSchema,
  metricsSearchProcessesSchema,
  metricsSetPausedSchema,
  signalProcessSchema,
} from "../../shared/schemas";
import type { MetricsService } from "../metrics/service";
import { registerHandler, type IpcContext } from "./index";

const voidSchema = z.void();

export function registerMetricsIpc(ctx: IpcContext, metrics: MetricsService): void {
  const logger = ctx.logger;

  registerHandler(IPC.metricsSnapshot, voidSchema, () => metrics.getSnapshots(), {
    logger,
  });

  registerHandler(
    IPC.metricsHistory,
    metricsHistorySchema,
    ({ serverId }) => metrics.getHistory(serverId),
    { logger },
  );

  registerHandler(
    IPC.metricsRefresh,
    metricsRefreshSchema,
    async ({ serverId }) => {
      await metrics.refresh(serverId);
    },
    { logger },
  );

  registerHandler(
    IPC.metricsSetPaused,
    metricsSetPausedSchema,
    ({ paused }) => metrics.setPaused(paused),
    { logger },
  );

  registerHandler(
    IPC.metricsSignalProcess,
    signalProcessSchema,
    ({ serverId, pid, signal }) => metrics.signalProcess(serverId, pid, signal),
    { logger },
  );

  registerHandler(
    IPC.metricsSearchProcesses,
    metricsSearchProcessesSchema,
    ({ serverId, query, limit }) => metrics.searchProcesses(serverId, query, limit),
    { logger },
  );
}
