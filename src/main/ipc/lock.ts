import { z } from "zod";
import { IPC, MeridianError } from "../../shared/ipc";
import {
  lockRemovePasscodeSchema,
  lockSetPasscodeSchema,
  lockUnlockSchema,
} from "../../shared/schemas";
import { LockService } from "../lock/lock-service";
import {
  broadcast,
  getActiveAuditLog,
  registerHandler,
  setActiveLockService,
  type IpcContext,
} from "./index";

const voidSchema = z.void();

export function resolveLockService(ctx: IpcContext): LockService {
  if (ctx.lockService) return ctx.lockService;
  const service = new LockService({
    filePath: ctx.paths.lockFile,
    getSecuritySettings: () => ctx.store.data.settings.security,
    onStateChange: (status) => broadcast({ type: "lock:state", status }),
    onAudit: (action, detail) => {
      try {
        getActiveAuditLog()?.append({
          action,
          outcome: "ok",
          ...(detail !== undefined ? { detail } : {}),
        });
      } catch {
        // Best effort.
      }
    },
  });
  ctx.lockService = service;
  return service;
}

/**
 * App-lock IPC (T8c). Passcodes travel renderer -> main only; the status
 * returned by every handler is the public {@link LockStatus} and never
 * containspasscode material.
 */
export function registerLockIpc(ctx: IpcContext): LockService {
  const logger = ctx.logger;
  const lock = resolveLockService(ctx);
  setActiveLockService(lock);

  registerHandler(IPC.lockStatus, voidSchema, () => lock.status(), { logger });

  registerHandler(
    IPC.lockSetPasscode,
    lockSetPasscodeSchema,
    ({ current, next }) =>
      lock.setPasscode({
        ...(current !== undefined ? { current } : {}),
        next,
      }),
    { logger },
  );

  registerHandler(
    IPC.lockRemovePasscode,
    lockRemovePasscodeSchema,
    ({ current }) => lock.removePasscode({ current }),
    { logger },
  );

  registerHandler(
    IPC.lockUnlock,
    lockUnlockSchema,
    ({ passcode }) => lock.unlock(passcode),
    { logger },
  );

  registerHandler(IPC.lockNow, voidSchema, () => lock.lockNow(), { logger });

  registerHandler(
    IPC.lockActivity,
    voidSchema,
    () => {
      // activity() is a no-op while locked/disabled; the central gate also
      // rejects it while locked (it is not on the allow-list).
      if (lock.isLocked()) throw new MeridianError("LOCKED", "Application is locked");
      lock.activity();
    },
    { logger },
  );

  return lock;
}
