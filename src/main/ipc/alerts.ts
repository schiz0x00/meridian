import { z } from "zod";
import { IPC } from "../../shared/ipc";
import {
  alertEventIdSchema,
  alertRuleSchema,
  alertRuleUpdateSchema,
} from "../../shared/schemas";
import type { AlertEngine } from "../alerts/engine";
import { registerHandler, type IpcContext } from "./index";

const voidSchema = z.void();

export function registerAlertsIpc(ctx: IpcContext, alerts: AlertEngine): void {
  const logger = ctx.logger;

  registerHandler(IPC.alertsListRules, voidSchema, () => alerts.listRules(), {
    logger,
  });

  registerHandler(
    IPC.alertsCreateRule,
    alertRuleSchema,
    (input) => alerts.createRule(input),
    { logger },
  );

  registerHandler(
    IPC.alertsUpdateRule,
    alertRuleUpdateSchema,
    ({ id, input }) => alerts.updateRule(id, input),
    { logger },
  );

  registerHandler(
    IPC.alertsDeleteRule,
    alertEventIdSchema,
    ({ id }) => alerts.deleteRule(id),
    { logger },
  );

  registerHandler(IPC.alertsList, voidSchema, () => alerts.list(), { logger });

  registerHandler(
    IPC.alertsAcknowledge,
    alertEventIdSchema,
    ({ id }) => alerts.acknowledge(id),
    { logger },
  );

  registerHandler(IPC.alertsClearResolved, voidSchema, () => alerts.clearResolved(), {
    logger,
  });
}
