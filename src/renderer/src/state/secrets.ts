/**
 * Secret-store passphrase state (T12a). Mirrors the public
 * {@link SecretsStatus} from `secrets:status`, bootstrap snapshots and
 * `secrets:state` events. While `locked` is true the passphrase screen
 * replaces the whole shell (before the app-lock screen); a successful
 * unlock flips it back and App.tsx re-reads bootstrap.
 */
import { create } from "zustand";
import type { SecretsStatus, SecretsUnlockResult } from "@shared/types";
import { api } from "../api/client";

interface SecretsState {
  status: SecretsStatus | null;
  loaded: boolean;
  /** Epoch-ms deadline of the current unlock lockout (0 when none). */
  retryUntil: number;

  applyStatus: (status: SecretsStatus) => void;
  loadInitial: () => Promise<SecretsStatus | null>;
  unlock: (passphrase: string) => Promise<SecretsUnlockResult>;
  changePassphrase: (input: {
    current: string;
    next: string;
  }) => Promise<SecretsUnlockResult>;
}

export const useSecretsStore = create<SecretsState>((set, get) => ({
  status: null,
  loaded: false,
  retryUntil: 0,

  applyStatus(status) {
    set({
      status,
      loaded: true,
      retryUntil:
        status.retryAfterMs && status.retryAfterMs > 0
          ? Date.now() + status.retryAfterMs
          : 0,
    });
  },

  async loadInitial() {
    try {
      const status = await api.secretsStatus();
      get().applyStatus(status);
      return status;
    } catch {
      // Bootstrap (allowed while secrets-locked) also carries the status;
      // App.tsx applies it. Mark loaded so the shell never waits forever.
      set({ loaded: true });
      return null;
    }
  },

  async unlock(passphrase) {
    const result = await api.secretsUnlock(passphrase);
    if (result.ok) {
      const current = get().status;
      if (current) {
        get().applyStatus({ ...current, locked: false, retryAfterMs: 0 });
      }
      set({ retryUntil: 0 });
    } else if (result.retryAfterMs && result.retryAfterMs > 0) {
      set({ retryUntil: Date.now() + result.retryAfterMs });
    }
    return result;
  },

  async changePassphrase(input) {
    return api.secretsChangePassphrase(input);
  },
}));

/** Convenience selector: does the secret store still need a passphrase? */
export function isSecretsLocked(): boolean {
  return Boolean(useSecretsStore.getState().status?.locked);
}
