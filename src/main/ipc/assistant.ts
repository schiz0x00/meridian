import { z } from "zod";
import { IPC } from "../../shared/ipc";
import {
  aiProviderIdSchema,
  aiProviderSaveSchema,
  assistantConversationIdSchema,
  assistantCreateConversationSchema,
  assistantDeleteSkillSchema,
  assistantResolveToolSchema,
  assistantSaveSkillSchema,
  assistantSendSchema,
  assistantStopSchema,
  assistantUpdateConversationSchema,
} from "../../shared/schemas";
import type { AssistantService } from "../assistant/service";
import { registerHandler, type IpcContext } from "./index";

const voidSchema = z.void();

export function registerAssistantIpc(
  ctx: IpcContext,
  assistant: AssistantService,
): void {
  const logger = ctx.logger;

  registerHandler(
    IPC.assistantListProviders,
    voidSchema,
    () => assistant.listProviders(),
    {
      logger,
    },
  );

  registerHandler(
    IPC.assistantSaveProvider,
    aiProviderSaveSchema,
    ({ input, id }) => assistant.saveProvider(input, id),
    { logger },
  );

  registerHandler(
    IPC.assistantDeleteProvider,
    aiProviderIdSchema,
    ({ id }) => assistant.deleteProvider(id),
    { logger },
  );

  registerHandler(
    IPC.assistantTestProvider,
    aiProviderIdSchema,
    ({ id }) => assistant.testProvider(id),
    { logger },
  );

  registerHandler(
    IPC.assistantListConversations,
    voidSchema,
    () => assistant.listConversations(),
    { logger },
  );

  registerHandler(
    IPC.assistantGetConversation,
    assistantConversationIdSchema,
    ({ id }) => assistant.getConversation(id),
    { logger },
  );

  registerHandler(
    IPC.assistantCreateConversation,
    assistantCreateConversationSchema,
    (input) => assistant.createConversation(input),
    { logger },
  );

  registerHandler(
    IPC.assistantUpdateConversation,
    assistantUpdateConversationSchema,
    ({ id, patch }) => assistant.updateConversation(id, patch),
    { logger },
  );

  registerHandler(
    IPC.assistantDeleteConversation,
    assistantConversationIdSchema,
    ({ id }) => assistant.deleteConversation(id),
    { logger },
  );

  registerHandler(
    IPC.assistantClearConversations,
    voidSchema,
    () => assistant.clearConversations(),
    { logger },
  );

  registerHandler(
    IPC.assistantSend,
    assistantSendSchema,
    ({ conversationId, text }) => assistant.send(conversationId, text),
    { logger },
  );

  registerHandler(
    IPC.assistantStop,
    assistantStopSchema,
    ({ conversationId }) => assistant.stop(conversationId),
    { logger },
  );

  registerHandler(
    IPC.assistantResolveTool,
    assistantResolveToolSchema,
    ({ requestId, decision, note }) => assistant.resolveTool(requestId, decision, note),
    { logger },
  );

  /* Assistant skills (T11a) */
  registerHandler(IPC.assistantListSkills, voidSchema, () => assistant.listSkills(), {
    logger,
  });

  registerHandler(
    IPC.assistantSaveSkill,
    assistantSaveSkillSchema,
    ({ input, id }) => assistant.saveSkill(input, id),
    { logger },
  );

  registerHandler(
    IPC.assistantDeleteSkill,
    assistantDeleteSkillSchema,
    ({ id }) => assistant.deleteSkill(id),
    { logger },
  );
}
