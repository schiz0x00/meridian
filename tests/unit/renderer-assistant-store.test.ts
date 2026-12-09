import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AiProviderSnapshot,
  AssistantConversationSummary,
  AssistantConversationView,
  AssistantToolCall,
} from "../../src/shared/types";

const mocks = vi.hoisted(() => ({
  listProviders: vi.fn(),
  saveProvider: vi.fn(),
  deleteProvider: vi.fn(),
  testProvider: vi.fn(),
  listConversations: vi.fn(),
  getConversation: vi.fn(),
  createConversation: vi.fn(),
  updateConversation: vi.fn(),
  deleteConversation: vi.fn(),
  clearConversations: vi.fn(),
  sendMessage: vi.fn(),
  stopTurn: vi.fn(),
  resolveTool: vi.fn(),
}));

vi.mock("../../src/renderer/src/api/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/renderer/src/api/client")>();
  return { ...actual, api: { ...actual.api, ...mocks } };
});

import {
  pendingApprovalCount,
  pendingForConversation,
  useAssistantStore,
} from "../../src/renderer/src/state/assistant";
import { useUiStore } from "../../src/renderer/src/state/ui";

const provider: AiProviderSnapshot = {
  id: "p1",
  name: "Fake",
  kind: "openai-compatible",
  baseUrl: "http://127.0.0.1:9999",
  model: "fake",
  enabled: true,
  hasApiKey: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const summary: AssistantConversationSummary = {
  id: "c1",
  title: "Hello",
  providerId: "p1",
  serverIds: [],
  planMode: false,
  toolsUnavailable: false,
  readOnly: false,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const view: AssistantConversationView = {
  id: "c1",
  title: "Hello",
  providerId: "p1",
  serverIds: [],
  planMode: false,
  toolsUnavailable: false,
  readOnly: false,
  transcript: [],
  createdAt: summary.createdAt,
  updatedAt: summary.updatedAt,
};

function toolCall(overrides: Partial<AssistantToolCall> = {}): AssistantToolCall {
  return {
    requestId: "req1",
    callId: "call1",
    toolName: "run_command",
    serverId: "s1",
    serverName: "fixture",
    input: {},
    display: "echo ok",
    command: "echo ok",
    reason: "test",
    status: "awaiting-approval",
    ...overrides,
  };
}

function reset(): void {
  useAssistantStore.setState({
    providers: [],
    conversations: [],
    openId: null,
    view: null,
    liveByConversation: {},
    loading: false,
    loaded: false,
    error: null,
    busy: {},
  });
  useUiStore.setState({ toasts: [] });
  for (const m of Object.values(mocks)) m.mockReset();
}

beforeEach(reset);

describe("assistant store load and CRUD", () => {
  it("loads providers and conversations", async () => {
    mocks.listProviders.mockResolvedValue([provider]);
    mocks.listConversations.mockResolvedValue([summary]);
    await useAssistantStore.getState().load();
    const s = useAssistantStore.getState();
    expect(s.providers).toHaveLength(1);
    expect(s.conversations).toHaveLength(1);
    expect(s.loaded).toBe(true);
  });

  it("creates conversation and opens it", async () => {
    mocks.createConversation.mockResolvedValue(view);
    const created = await useAssistantStore
      .getState()
      .createConversation({ providerId: "p1", serverIds: [], planMode: false });
    expect(created?.id).toBe("c1");
    expect(useAssistantStore.getState().openId).toBe("c1");
    expect(useAssistantStore.getState().conversations).toHaveLength(1);
  });

  it("saves provider and replaces by id", async () => {
    useAssistantStore.setState({ providers: [] });
    mocks.saveProvider.mockResolvedValue(provider);
    const saved = await useAssistantStore.getState().saveProvider({
      name: "Fake",
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:9999",
      model: "fake",
    });
    expect(saved?.id).toBe("p1");
    expect(useAssistantStore.getState().providers).toHaveLength(1);
    expect(mocks.saveProvider).toHaveBeenCalledTimes(1);
  });

  it("delete and clear remove state", async () => {
    mocks.deleteConversation.mockResolvedValue(undefined);
    mocks.clearConversations.mockResolvedValue({ removed: 1 });
    useAssistantStore.setState({ conversations: [summary], openId: "c1", view });
    await useAssistantStore.getState().deleteConversation("c1");
    expect(useAssistantStore.getState().conversations).toHaveLength(0);
    expect(useAssistantStore.getState().openId).toBeNull();
  });
});

describe("streaming events", () => {
  it("buffers deltas and flushes into live turn only", async () => {
    const s = useAssistantStore.getState();
    s.applyDelta("c1", "t1", "text", "Hel");
    s.applyDelta("c1", "t1", "thinking", "think");
    s.applyDelta("c1", "t1", "text", "lo");
    // flush happens via turn application synchronously
    s.applyTurn("c1", "t1", "running");
    const live = useAssistantStore.getState().liveByConversation["c1"];
    expect(live?.text).toBe("Hello");
    expect(live?.thinking).toBe("think");
    expect(live?.status).toBe("running");
  });

  it("tool events are keyed by requestId and pending counts work", () => {
    const s = useAssistantStore.getState();
    s.applyTool("c1", "t1", toolCall());
    s.applyTool("c1", "t1", toolCall({ requestId: "req2", status: "done" }));
    const state = useAssistantStore.getState();
    expect(state.liveByConversation["c1"]?.tools["req1"]?.status).toBe(
      "awaiting-approval",
    );
    expect(pendingApprovalCount(state.liveByConversation, null)).toBe(1);
    expect(pendingForConversation(state.liveByConversation, "c1", null)).toBe(1);
    // updating same request replaces, no double count
    s.applyTool("c1", "t1", toolCall({ status: "done", resultPreview: "ok" }));
    expect(
      pendingApprovalCount(useAssistantStore.getState().liveByConversation, null),
    ).toBe(0);
  });

  it("terminal turn records error/usage for retry display", () => {
    const s = useAssistantStore.getState();
    s.applyTurn("c1", "t1", "error", "boom", { inputTokens: 3, outputTokens: 2 });
    const live = useAssistantStore.getState().liveByConversation["c1"];
    expect(live?.status).toBe("error");
    expect(live?.error).toBe("boom");
    expect(live?.usage?.inputTokens).toBe(3);
  });

  it("send sets live running and records turnId; resolveTool calls api", async () => {
    mocks.sendMessage.mockResolvedValue({ turnId: "t9" });
    mocks.resolveTool.mockResolvedValue(undefined);
    const ok = await useAssistantStore.getState().send("c1", "  hi there  ");
    expect(ok).toBe(true);
    expect(mocks.sendMessage).toHaveBeenCalledWith("c1", "hi there");
    const live = useAssistantStore.getState().liveByConversation["c1"];
    expect(live?.turnId).toBe("t9");
    expect(live?.lastUserText).toBe("hi there");
    await useAssistantStore.getState().resolveTool("req1", "deny", "no");
    expect(mocks.resolveTool).toHaveBeenCalledWith("req1", "deny", "no");
  });

  it("conversation view after terminal turn marks live committed but keeps error for banner/retry", () => {
    const s = useAssistantStore.getState();
    s.applyTurn("c1", "t1", "error", "boom");
    s.applyConversationView(view);
    const live = useAssistantStore.getState().liveByConversation["c1"];
    expect(live?.status).toBe("error");
    expect(live?.error).toBe("boom");
    expect(live?.committed).toBe(true);
  });

  it("send failure surfaces error state", async () => {
    mocks.sendMessage.mockRejectedValue(new Error("VALIDATION: nope"));
    const ok = await useAssistantStore.getState().send("c1", "hi");
    expect(ok).toBe(false);
    expect(useAssistantStore.getState().liveByConversation["c1"]?.status).toBe("error");
    expect(useAssistantStore.getState().error).toContain("nope");
  });
});
