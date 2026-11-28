import { IPC } from "../../shared/ipc";
import { testPingSchema } from "../../shared/schemas";
import { registerHandler, type IpcContext } from "./index";

export function registerTestIpc(ctx: IpcContext): void {
  registerHandler(
    IPC.testPing,
    testPingSchema,
    () => ({ pong: true as const, now: Date.now() }),
    { logger: ctx.logger },
  );
}
