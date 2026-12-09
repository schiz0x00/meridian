import { IPC, MeridianError } from "../../shared/ipc";
import {
  authCancelSchema,
  authRespondSchema,
  authSignInSchema,
} from "../../shared/schemas";
import type { AuthPromptBroker } from "../ssh/auth-prompt";
import type { ConnectionManager } from "../ssh/connection-manager";
import { registerHandler, type IpcContext } from "./index";

/**
 * Interactive sign-in prompts (T12b). Answers are secrets: they are passed
 * straight to the waiting connection attempt and are never logged, audited
 * (no audit descriptor exists for these channels) or persisted.
 */
export function registerAuthIpc(
  ctx: IpcContext,
  broker: AuthPromptBroker,
  connectionManager: ConnectionManager,
): void {
  const logger = ctx.logger;

  registerHandler(
    IPC.authRespond,
    authRespondSchema,
    ({ requestId, answers }) => {
      broker.respond(requestId, answers);
      return { responded: true as const };
    },
    { logger },
  );

  registerHandler(
    IPC.authCancel,
    authCancelSchema,
    ({ requestId }) => {
      broker.cancel(requestId);
      return { cancelled: true as const };
    },
    { logger },
  );

  registerHandler(
    IPC.authSignIn,
    authSignInSchema,
    async ({ serverId }) => {
      const server = connectionManager.resolveServer(serverId);
      if (!server) {
        throw new MeridianError("NOT_FOUND", `Server '${serverId}' was not found`);
      }
      // Direct user action: may show the server's prompt. Once signed in the
      // pooled connection is reused by background work as usual.
      const lease = await connectionManager.acquire(serverId, { interactive: true });
      lease.release();
      await ctx.metricsService?.refresh(serverId).catch(() => undefined);
      return { signedIn: true as const };
    },
    { logger },
  );
}
