/**
 * Interactive sign-in prompt store (T12b). Holds prompt requests only —
 * never answers (answers live briefly in the dialog's local state and are
 * sent straight to main). Main shows one prompt per server at a time; the
 * dialog renders the head of this queue.
 */
import { create } from "zustand";
import type { AuthPromptRequest } from "@shared/types";

interface AuthState {
  queue: AuthPromptRequest[];

  enqueue: (request: AuthPromptRequest) => void;
  /** Remove one request (responded, cancelled, timed out or superseded). */
  resolve: (requestId: string) => void;
  clear: () => void;
}

export const useAuthStore = create<AuthState>((set) => ({
  queue: [],

  enqueue(request) {
    set((state) =>
      state.queue.some((r) => r.requestId === request.requestId)
        ? state
        : { queue: [...state.queue, request] },
    );
  },

  resolve(requestId) {
    set((state) => ({
      queue: state.queue.filter((r) => r.requestId !== requestId),
    }));
  },

  clear() {
    set({ queue: [] });
  },
}));

/** The prompt currently shown, if any. */
export function activeAuthPrompt(state: AuthState): AuthPromptRequest | null {
  return state.queue[0] ?? null;
}
