import { create } from "zustand";
import type {
  AiProviderInput,
  AssistantCreateConversationInput,
  AssistantSkillInput,
  AssistantUpdateConversationInput,
} from "@shared/schemas";
import type {
  AiProviderSnapshot,
  AiProviderTestResult,
  AssistantConversationSummary,
  AssistantConversationView,
  AssistantSkill,
  AssistantToolCall,
  AssistantTurnStatus,
  AssistantUsage,
} from "@shared/types";
import { api, toMeridianError } from "../api/client";
import { useUiStore } from "./ui";

export interface LiveTurn {
  turnId: string;
  conversationId: string;
  text: string;
  thinking: string;
  status: AssistantTurnStatus;
  error?: string;
  usage?: AssistantUsage;
  tools: Record<string, AssistantToolCall>;
  /** User text of the current/last send, for Retry. */
  lastUserText?: string;
  /** True once the committed transcript replaces this live buffer (text and
   * tools are then rendered from the transcript; status banners stay). */
  committed?: boolean;
}

interface AssistantState {
  providers: AiProviderSnapshot[];
  /* Assistant skills (T11a). */
  skills: AssistantSkill[];
  conversations: AssistantConversationSummary[];
  openId: string | null;
  view: AssistantConversationView | null;
  liveByConversation: Record<string, LiveTurn>;
  loading: boolean;
  loaded: boolean;
  error: string | null;
  busy: Record<string, boolean>;

  load: () => Promise<void>;
  applyProviders: (providers: AiProviderSnapshot[]) => void;
  applySkills: (skills: AssistantSkill[]) => void;
  saveSkill: (
    input: AssistantSkillInput,
    id?: string,
    options?: { quiet?: boolean },
  ) => Promise<AssistantSkill | null>;
  deleteSkill: (id: string) => Promise<boolean>;
  applyConversations: (conversations: AssistantConversationSummary[]) => void;
  applyConversationView: (view: AssistantConversationView) => void;
  applyDelta: (
    conversationId: string,
    turnId: string,
    kind: "text" | "thinking",
    text: string,
  ) => void;
  applyTool: (conversationId: string, turnId: string, call: AssistantToolCall) => void;
  applyTurn: (
    conversationId: string,
    turnId: string,
    status: AssistantTurnStatus,
    error?: string,
    usage?: AssistantUsage,
  ) => void;

  saveProvider: (
    input: AiProviderInput,
    id?: string,
  ) => Promise<AiProviderSnapshot | null>;
  deleteProvider: (id: string) => Promise<boolean>;
  testProvider: (id: string) => Promise<AiProviderTestResult | null>;
  createConversation: (
    input: AssistantCreateConversationInput,
  ) => Promise<AssistantConversationView | null>;
  openConversation: (id: string) => Promise<void>;
  updateConversation: (
    id: string,
    patch: AssistantUpdateConversationInput["patch"],
  ) => Promise<boolean>;
  deleteConversation: (id: string) => Promise<boolean>;
  clearConversations: () => Promise<boolean>;
  send: (conversationId: string, text: string) => Promise<boolean>;
  stop: (conversationId: string) => Promise<void>;
  resolveTool: (
    requestId: string,
    decision: "approve" | "deny",
    note?: string,
  ) => Promise<boolean>;
}

function fail(title: string, error: unknown): boolean {
  const err = toMeridianError(error);
  useUiStore.getState().pushToast({ kind: "error", title, message: err.message });
  return false;
}

/* Delta coalescing: buffer per conversation, flush on animation frame. */
const pendingDeltas = new Map<string, { text: string; thinking: string }>();
let rafScheduled = false;
let flushCallback: (() => void) | null = null;

function scheduleFlush(cb: () => void): void {
  flushCallback = cb;
  if (rafScheduled) return;
  rafScheduled = true;
  let ran = false;
  const run = (): void => {
    if (ran) return;
    ran = true;
    rafScheduled = false;
    const fn = flushCallback;
    flushCallback = null;
    fn?.();
  };
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
  // Fallback: rAF can be paused when the window is occluded/headless.
  setTimeout(run, 50);
}

export const useAssistantStore = create<AssistantState>((set, get) => {
  const flushDeltas = (): void => {
    if (pendingDeltas.size === 0) return;
    const batch = new Map(pendingDeltas);
    pendingDeltas.clear();
    set((s) => {
      const liveByConversation = { ...s.liveByConversation };
      for (const [convId, d] of batch) {
        const live = liveByConversation[convId];
        if (!live) continue;
        liveByConversation[convId] = {
          ...live,
          text: live.text + d.text,
          thinking: live.thinking + d.thinking,
        };
      }
      return { liveByConversation };
    });
  };

  return {
    providers: [],
    skills: [],
    conversations: [],
    openId: null,
    view: null,
    liveByConversation: {},
    loading: false,
    loaded: false,
    error: null,
    busy: {},

    async load() {
      if (get().loading) return;
      set({ loading: true });
      try {
        // Skills (T11a) load alongside, but a skills failure must not block
        // providers/conversations; fall back to whatever is already loaded.
        const [providers, conversations, skills] = await Promise.all([
          api.listProviders(),
          api.listConversations(),
          api.listSkills().catch(() => get().skills),
        ]);
        set((s) => {
          // Preserve conversations created locally while this load was in
          // flight (the fetched list predates them).
          const fetchedIds = new Set(conversations.map((c) => c.id));
          const localExtras = s.conversations.filter((c) => !fetchedIds.has(c.id));
          return {
            providers,
            conversations: [...conversations, ...localExtras],
            skills,
            loading: false,
            loaded: true,
            error: null,
          };
        });
      } catch (error) {
        set({ loading: false, error: toMeridianError(error).message });
      }
    },

    applyProviders(providers) {
      set({ providers, loaded: true });
    },
    applySkills(skills) {
      set({ skills });
    },
    async saveSkill(input, id, options) {
      set((s) => ({ busy: { ...s.busy, saveSkill: true }, error: null }));
      try {
        const saved = await api.saveSkill(input, id);
        set((s) => ({
          skills: s.skills.some((sk) => sk.id === saved.id)
            ? s.skills.map((sk) => (sk.id === saved.id ? saved : sk))
            : [...s.skills, saved],
          busy: { ...s.busy, saveSkill: false },
        }));
        return saved;
      } catch (error) {
        set((s) => ({
          busy: { ...s.busy, saveSkill: false },
          error: toMeridianError(error).message,
        }));
        // Form callers pass `quiet` and show the error inline next to the
        // form instead of a toast (which would linger over other pages).
        if (options?.quiet !== true) fail("Couldn't save skill", error);
        return null;
      }
    },
    async deleteSkill(id) {
      set((s) => ({ busy: { ...s.busy, [id]: true }, error: null }));
      try {
        await api.deleteSkill(id);
        set((s) => ({
          skills: s.skills.filter((sk) => sk.id !== id),
          busy: { ...s.busy, [id]: false },
        }));
        return true;
      } catch (error) {
        set((s) => ({
          busy: { ...s.busy, [id]: false },
          error: toMeridianError(error).message,
        }));
        return fail("Couldn't delete skill", error);
      }
    },
    applyConversations(conversations) {
      set({ conversations });
    },
    applyConversationView(view) {
      const live = get().liveByConversation[view.id];
      const isOpen = view.id === get().openId;
      set((s) => {
        const nextLive = { ...s.liveByConversation };
        // Turn finished: transcript now carries text/tools (mark committed
        // so they are not rendered twice) but keep the live record so the
        // error/refused/truncated banner and Retry survive this event —
        // the backend emits assistant:turn immediately before this view.
        if (live && live.status !== "running")
          nextLive[view.id] = { ...live, committed: true };
        return {
          view: isOpen ? view : s.view,
          liveByConversation: nextLive,
          conversations: s.conversations.map((c) =>
            c.id === view.id
              ? {
                  ...c,
                  title: view.title,
                  providerId: view.providerId,
                  serverIds: view.serverIds,
                  planMode: view.planMode,
                  toolsUnavailable: view.toolsUnavailable,
                  readOnly: view.readOnly,
                  updatedAt: view.updatedAt,
                  createdAt: view.createdAt,
                }
              : c,
          ),
        };
      });
    },
    applyDelta(conversationId, turnId, kind, text) {
      const entry = pendingDeltas.get(conversationId) ?? { text: "", thinking: "" };
      entry[kind === "thinking" ? "thinking" : "text"] += text;
      pendingDeltas.set(conversationId, entry);
      // Ensure a live turn exists even if turn event hasn't landed.
      if (!get().liveByConversation[conversationId]) {
        set((s) => ({
          liveByConversation: {
            ...s.liveByConversation,
            [conversationId]: {
              turnId,
              conversationId,
              text: "",
              thinking: "",
              status: "running",
              tools: {},
            },
          },
        }));
      }
      scheduleFlush(flushDeltas);
    },
    applyTool(conversationId, turnId, call) {
      set((s) => {
        const live = s.liveByConversation[conversationId] ?? {
          turnId,
          conversationId,
          text: "",
          thinking: "",
          status: "running" as AssistantTurnStatus,
          tools: {},
        };
        return {
          liveByConversation: {
            ...s.liveByConversation,
            [conversationId]: {
              ...live,
              turnId,
              tools: { ...live.tools, [call.requestId]: call },
            },
          },
        };
      });
    },
    applyTurn(conversationId, turnId, status, error, usage) {
      // Flush any buffered deltas first (synchronously).
      flushDeltas();
      set((s) => {
        const live = s.liveByConversation[conversationId] ?? {
          turnId,
          conversationId,
          text: "",
          thinking: "",
          status,
          tools: {},
        };
        return {
          liveByConversation: {
            ...s.liveByConversation,
            [conversationId]: {
              ...live,
              turnId,
              status,
              ...(error !== undefined ? { error } : {}),
              ...(usage !== undefined ? { usage } : {}),
            },
          },
        };
      });
    },

    async saveProvider(input, id) {
      set((s) => ({ busy: { ...s.busy, saveProvider: true }, error: null }));
      try {
        const saved = await api.saveProvider(input, id);
        set((s) => ({
          providers: s.providers.some((p) => p.id === saved.id)
            ? s.providers.map((p) => (p.id === saved.id ? saved : p))
            : [...s.providers, saved],
          busy: { ...s.busy, saveProvider: false },
        }));
        return saved;
      } catch (error) {
        set((s) => ({
          busy: { ...s.busy, saveProvider: false },
          error: toMeridianError(error).message,
        }));
        fail("Couldn't save provider", error);
        return null;
      }
    },
    async deleteProvider(id) {
      set((s) => ({ busy: { ...s.busy, [id]: true }, error: null }));
      try {
        await api.deleteProvider(id);
        set((s) => ({
          providers: s.providers.filter((p) => p.id !== id),
          busy: { ...s.busy, [id]: false },
        }));
        return true;
      } catch (error) {
        set((s) => ({
          busy: { ...s.busy, [id]: false },
          error: toMeridianError(error).message,
        }));
        return fail("Couldn't delete provider", error);
      }
    },
    async testProvider(id) {
      set((s) => ({ busy: { ...s.busy, [`test-${id}`]: true }, error: null }));
      try {
        const result = await api.testProvider(id);
        set((s) => ({ busy: { ...s.busy, [`test-${id}`]: false } }));
        return result;
      } catch (error) {
        set((s) => ({
          busy: { ...s.busy, [`test-${id}`]: false },
          error: toMeridianError(error).message,
        }));
        fail("Provider test failed", error);
        return null;
      }
    },
    async createConversation(input) {
      set((s) => ({ busy: { ...s.busy, createConversation: true }, error: null }));
      try {
        const view = await api.createConversation(input);
        set((s) => ({
          conversations: [
            {
              id: view.id,
              title: view.title,
              providerId: view.providerId,
              serverIds: view.serverIds,
              planMode: view.planMode,
              toolsUnavailable: view.toolsUnavailable,
              readOnly: view.readOnly,
              createdAt: view.createdAt,
              updatedAt: view.updatedAt,
            },
            ...s.conversations.filter((c) => c.id !== view.id),
          ],
          openId: view.id,
          view,
          busy: { ...s.busy, createConversation: false },
        }));
        return view;
      } catch (error) {
        set((s) => ({
          busy: { ...s.busy, createConversation: false },
          error: toMeridianError(error).message,
        }));
        fail("Couldn't create conversation", error);
        return null;
      }
    },
    async openConversation(id) {
      set({ openId: id });
      try {
        const view = await api.getConversation(id);
        set({ view, openId: id });
      } catch (error) {
        set({ error: toMeridianError(error).message });
        fail("Couldn't open conversation", error);
      }
    },
    async updateConversation(id, patch) {
      set((s) => ({ busy: { ...s.busy, [id]: true }, error: null }));
      try {
        const view = await api.updateConversation(id, patch);
        set((s) => ({
          view: s.openId === id ? view : s.view,
          conversations: s.conversations.map((c) =>
            c.id === id
              ? {
                  ...c,
                  title: view.title,
                  providerId: view.providerId,
                  serverIds: view.serverIds,
                  planMode: view.planMode,
                  toolsUnavailable: view.toolsUnavailable,
                  readOnly: view.readOnly,
                  updatedAt: view.updatedAt,
                }
              : c,
          ),
          busy: { ...s.busy, [id]: false },
        }));
        return true;
      } catch (error) {
        set((s) => ({
          busy: { ...s.busy, [id]: false },
          error: toMeridianError(error).message,
        }));
        return fail("Couldn't update conversation", error);
      }
    },
    async deleteConversation(id) {
      set((s) => ({ busy: { ...s.busy, [id]: true }, error: null }));
      try {
        await api.deleteConversation(id);
        set((s) => ({
          conversations: s.conversations.filter((c) => c.id !== id),
          openId: s.openId === id ? null : s.openId,
          view: s.openId === id ? null : s.view,
          busy: { ...s.busy, [id]: false },
        }));
        return true;
      } catch (error) {
        set((s) => ({
          busy: { ...s.busy, [id]: false },
          error: toMeridianError(error).message,
        }));
        return fail("Couldn't delete conversation", error);
      }
    },
    async clearConversations() {
      set((s) => ({ busy: { ...s.busy, clearConversations: true }, error: null }));
      try {
        await api.clearConversations();
        set((s) => ({
          conversations: [],
          openId: null,
          view: null,
          busy: { ...s.busy, clearConversations: false },
        }));
        return true;
      } catch (error) {
        set((s) => ({
          busy: { ...s.busy, clearConversations: false },
          error: toMeridianError(error).message,
        }));
        return fail("Couldn't clear conversations", error);
      }
    },
    async send(conversationId, text) {
      const trimmed = text.trim();
      if (!trimmed) return false;
      set((s) => ({
        busy: { ...s.busy, send: true },
        error: null,
        liveByConversation: {
          ...s.liveByConversation,
          [conversationId]: {
            turnId: s.liveByConversation[conversationId]?.turnId ?? "pending",
            conversationId,
            text: "",
            thinking: "",
            status: "running",
            tools: s.liveByConversation[conversationId]?.tools ?? {},
            lastUserText: trimmed,
          },
        },
      }));
      try {
        const { turnId } = await api.sendMessage(conversationId, trimmed);
        set((s) => {
          const live = s.liveByConversation[conversationId];
          if (!live) return {};
          return {
            busy: { ...s.busy, send: false },
            liveByConversation: {
              ...s.liveByConversation,
              [conversationId]: { ...live, turnId, status: "running" },
            },
          };
        });
        return true;
      } catch (error) {
        const err = toMeridianError(error);
        set((s) => {
          const live = s.liveByConversation[conversationId];
          return {
            busy: { ...s.busy, send: false },
            error: err.message,
            liveByConversation: live
              ? {
                  ...s.liveByConversation,
                  [conversationId]: { ...live, status: "error", error: err.message },
                }
              : s.liveByConversation,
          };
        });
        return fail("Couldn't send message", error);
      }
    },
    async stop(conversationId) {
      try {
        await api.stopTurn(conversationId);
      } catch (error) {
        fail("Couldn't stop turn", error);
      }
    },
    async resolveTool(requestId, decision, note) {
      set((s) => ({ busy: { ...s.busy, [requestId]: true }, error: null }));
      try {
        await api.resolveTool(requestId, decision, note);
        set((s) => ({ busy: { ...s.busy, [requestId]: false } }));
        return true;
      } catch (error) {
        set((s) => ({
          busy: { ...s.busy, [requestId]: false },
          error: toMeridianError(error).message,
        }));
        return fail("Couldn't resolve tool approval", error);
      }
    },
  };
});

/** Pending approvals across all live turns (for badges). */
export function pendingApprovalCount(
  liveByConversation: Record<string, LiveTurn>,
  view: AssistantConversationView | null,
): number {
  let count = 0;
  const seen = new Set<string>();
  for (const live of Object.values(liveByConversation)) {
    for (const tool of Object.values(live.tools)) {
      if (tool.status === "awaiting-approval" && !seen.has(tool.requestId)) {
        seen.add(tool.requestId);
        count++;
      }
    }
  }
  if (view) {
    for (const entry of view.transcript) {
      if (
        entry.kind === "tool" &&
        entry.status === "awaiting-approval" &&
        entry.requestId &&
        !seen.has(entry.requestId)
      ) {
        count++;
      }
    }
  }
  return count;
}

export function pendingForConversation(
  liveByConversation: Record<string, LiveTurn>,
  conversationId: string,
  view: AssistantConversationView | null,
): number {
  const live = liveByConversation[conversationId];
  let count = live
    ? Object.values(live.tools).filter((t) => t.status === "awaiting-approval").length
    : 0;
  if (view?.id === conversationId) {
    const liveIds = new Set(live ? Object.keys(live.tools) : []);
    count += view.transcript.filter(
      (e) =>
        e.kind === "tool" &&
        e.status === "awaiting-approval" &&
        e.requestId !== undefined &&
        !liveIds.has(e.requestId),
    ).length;
  }
  return count;
}
