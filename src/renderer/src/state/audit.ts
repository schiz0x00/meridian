/**
 * Audit-log store (T8d): the entries behind the Logs page "Audit" tab.
 * Loaded page by page (newest first) and kept live by `audit:appended`
 * events (see state/events.ts).
 */
import { create } from "zustand";
import type { AuditEntry, AuditOutcome } from "@shared/types";
import { api, toMeridianError } from "../api/client";
import { auditEntryKey, mergeAuditEntries } from "../lib/security";

const PAGE_SIZE = 100;

interface AuditState {
  entries: AuditEntry[];
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  /** True when a full page was returned and more may exist. */
  hasMore: boolean;
  outcome: "all" | AuditOutcome;

  load: (outcome?: "all" | AuditOutcome) => Promise<void>;
  loadMore: () => Promise<void>;
  prepend: (entry: AuditEntry) => void;
  clear: () => Promise<boolean>;
  reset: () => void;
}

export const useAuditStore = create<AuditState>((set, get) => ({
  entries: [],
  loading: false,
  loadingMore: false,
  error: null,
  hasMore: false,
  outcome: "all",

  async load(outcome = get().outcome) {
    set({ loading: true, error: null, outcome });
    try {
      const entries = await api.listAudit({
        limit: PAGE_SIZE,
        outcome: outcome === "all" ? undefined : outcome,
      });
      set({
        entries,
        loading: false,
        hasMore: entries.length >= PAGE_SIZE,
      });
    } catch (error) {
      set({ loading: false, error: toMeridianError(error).message });
    }
  },

  async loadMore() {
    const state = get();
    if (state.loadingMore || !state.hasMore || state.entries.length === 0) return;
    const last = state.entries[state.entries.length - 1]!;
    set({ loadingMore: true, error: null });
    try {
      const page = await api.listAudit({
        limit: PAGE_SIZE,
        before: last.t,
        outcome: state.outcome === "all" ? undefined : state.outcome,
      });
      set((s) => ({
        entries: mergeAuditEntries(s.entries, page),
        loadingMore: false,
        hasMore: page.length >= PAGE_SIZE,
      }));
    } catch (error) {
      set({ loadingMore: false, error: toMeridianError(error).message });
    }
  },

  prepend(entry) {
    set((s) => {
      if (s.entries.some((e) => auditEntryKey(e) === auditEntryKey(entry))) return s;
      if (s.outcome !== "all" && entry.outcome !== s.outcome) return s;
      const entries = [entry, ...s.entries].sort((a, b) => b.t.localeCompare(a.t));
      return { entries };
    });
  },

  async clear() {
    try {
      await api.clearAudit();
      set({ entries: [], hasMore: false, error: null });
      return true;
    } catch (error) {
      set({ error: toMeridianError(error).message });
      return false;
    }
  },

  reset() {
    set({
      entries: [],
      loading: false,
      loadingMore: false,
      error: null,
      hasMore: false,
    });
  },
}));
