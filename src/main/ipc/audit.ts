import { z } from "zod";
import { IPC } from "../../shared/ipc";
import { auditListSchema } from "../../shared/schemas";
import { AuditLog } from "../audit/audit-log";
import {
  broadcast,
  registerHandler,
  setActiveAuditLog,
  type IpcContext,
} from "./index";

const voidSchema = z.void();

export function resolveAuditLog(ctx: IpcContext): AuditLog {
  if (ctx.auditLog) return ctx.auditLog;
  const log = new AuditLog({
    filePath: ctx.paths.auditLogFile,
    onAppend: (entry) => broadcast({ type: "audit:appended", entry }),
  });
  ctx.auditLog = log;
  return log;
}

/**
 * Audit IPC (T8c). `audit.clear` truncates the log and is itself recorded
 * as the first entry of the new log (by AuditLog.clear, so the central
 * descriptor hook intentionally has no entry for this channel).
 */
export function registerAuditIpc(ctx: IpcContext): AuditLog {
  const logger = ctx.logger;
  const audit = resolveAuditLog(ctx);
  setActiveAuditLog(audit);

  registerHandler(
    IPC.auditList,
    auditListSchema,
    ({ limit, before, action, outcome }) =>
      audit.list({
        limit,
        ...(before !== undefined ? { before } : {}),
        ...(action !== undefined ? { action } : {}),
        ...(outcome !== undefined ? { outcome } : {}),
      }),
    { logger },
  );

  registerHandler(
    IPC.auditClear,
    voidSchema,
    () => {
      audit.clear();
    },
    { logger },
  );

  return audit;
}
