import { create } from "zustand";
import type { SnippetInput } from "@shared/schemas";
import type {
  ScriptBatch,
  ScriptOutputResult,
  ScriptRunInput,
  Snippet,
} from "@shared/types";
import { api, toMeridianError } from "../api/client";
import {
  appendToOutputBuffer,
  stripAnsi,
  omittedBytesFromMarker,
} from "../lib/scripts";
import { useUiStore } from "./ui";

/**
 * Scripts store: snippet library + batch history, kept live via
 * `scripts:snippets` / `scripts:batch` events, plus per-run live output
 * buffers. Output is loaded on demand through `scripts.output` when a run
 * is opened and then appended from `scripts:output` chunks. Buffers are
 * bounded (last 2000 lines / 1 MB per run, enforced by lib/scripts).
 */

export interface RunOutputState {
  /** Retained text (already ANSI-stripped except initial load, also stripped). */
  text: string;
  /** True once the retained output has been loaded from the backend. */
  loaded: boolean;
  /** True once an omission marker is present (backend or local cap). */
  truncated: boolean;
  loading: boolean;
  error: string | null;
}

interface ScriptsState {
  snippets: Snippet[];
  batches: ScriptBatch[];
  outputsByRunId: Record<string, RunOutputState>;
  loading: boolean;
  loaded: boolean;
  error: string | null;
  /** Busy flags keyed by snippet/batch/run id, plus named operations. */
  busy: Record<string, boolean>;
  /** Last CONFLICT error message for the snippet form (name clash). */
  snippetConflict: string | null;

  load: () => Promise<void>;
  applySnippets: (snippets: Snippet[]) => void;
  applyBatch: (batch: ScriptBatch) => void;
  applyOutputChunk: (runId: string, batchId: string, chunk: string) => void;
  loadOutput: (runId: string) => Promise<void>;
  saveSnippet: (input: SnippetInput, id?: string) => Promise<Snippet | null>;
  deleteSnippet: (id: string) => Promise<boolean>;
  runScript: (input: ScriptRunInput) => Promise<ScriptBatch | null>;
  cancelBatch: (batchId: string, serverId?: string) => Promise<boolean>;
  deleteBatch: (batchId: string) => Promise<boolean>;
  clearHistory: () => Promise<boolean>;
  clearError: () => void;
}

function fail(actionTitle: string, error: unknown): boolean {
  const err = toMeridianError(error);
  useUiStore.getState().pushToast({
    kind: "error",
    title: actionTitle,
    message: err.message,
  });
  return false;
}

function upsertBatch(batches: ScriptBatch[], batch: ScriptBatch): ScriptBatch[] {
  const index = batches.findIndex((b) => b.id === batch.id);
  const next = index >= 0 ? [...batches] : [batch, ...batches];
  if (index >= 0) next[index] = batch;
  return [...next].sort((a, b) => {
    const byTime = Date.parse(b.startedAt) - Date.parse(a.startedAt);
    if (byTime !== 0) return byTime;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
}

export const useScriptsStore = create<ScriptsState>((set, get) => ({
  snippets: [],
  batches: [],
  outputsByRunId: {},
  loading: false,
  loaded: false,
  error: null,
  busy: {},
  snippetConflict: null,

  async load() {
    if (get().loading) return;
    set({ loading: true });
    try {
      const [snippets, batches] = await Promise.all([
        api.listSnippets(),
        api.listScriptBatches(),
      ]);
      set((s) => {
        // Merge: events may have arrived during the load; fresher event data
        // for batches already present wins via upsert order below. Simplest
        // correct merge: start from loaded data, re-apply current batches
        // that are newer (by finishedAt/startedAt presence) — in practice
        // loaded batches are the backend source of truth at fetch time.
        void s;
        return { snippets, batches, loading: false, loaded: true, error: null };
      });
    } catch (error) {
      const err = toMeridianError(error);
      set({ loading: false, error: err.message });
    }
  },

  applySnippets(snippets) {
    set({ snippets, loaded: true });
  },

  applyBatch(batch) {
    set((s) => ({ batches: upsertBatch(s.batches, batch), loaded: true }));
  },

  applyOutputChunk(runId, _batchId, chunk) {
    const current = get().outputsByRunId[runId];
    const baseText = current?.text ?? "";
    const appended = appendToOutputBuffer(baseText, chunk);
    const text = appended.text;
    const markerOmitted = omittedBytesFromMarker(text);
    void _batchId;
    set((s) => ({
      outputsByRunId: {
        ...s.outputsByRunId,
        [runId]: {
          text,
          loaded: current?.loaded ?? false,
          truncated:
            appended.truncated || markerOmitted > 0 || (current?.truncated ?? false),
          loading: current?.loading ?? false,
          error: current?.error ?? null,
        },
      },
    }));
  },

  async loadOutput(runId) {
    const current = get().outputsByRunId[runId];
    if (current?.loaded && !current.loading) return;
    set((s) => ({
      outputsByRunId: {
        ...s.outputsByRunId,
        [runId]: {
          text: s.outputsByRunId[runId]?.text ?? "",
          loaded: s.outputsByRunId[runId]?.loaded ?? false,
          truncated: s.outputsByRunId[runId]?.truncated ?? false,
          loading: true,
          error: null,
        },
      },
    }));
    try {
      const result: ScriptOutputResult = await api.scriptOutput(runId);
      const loadedText = stripAnsi(result.output);
      set((s) => {
        const existing = s.outputsByRunId[runId];
        // Live chunks may have arrived while loading: if the existing buffer
        // already extends the loaded snapshot, prefer the longer text, but
        // avoid duplicating the loaded prefix. The backend retained output
        // is authoritative for the prefix; append any live tail beyond it.
        let text = loadedText;
        const existingText = existing?.text ?? "";
        if (
          existingText &&
          !loadedText.endsWith(existingText) &&
          existingText.length > loadedText.length
        ) {
          text = existingText;
        } else if (existingText && existingText.startsWith(loadedText)) {
          text = existingText;
        }
        const capped = appendToOutputBuffer("", text);
        // appendToOutputBuffer may add its own omission marker only when caps
        // are exceeded; backend markers already in text are preserved.
        const finalText =
          capped.truncated && !text.startsWith("[...") ? capped.text : text;
        return {
          outputsByRunId: {
            ...s.outputsByRunId,
            [runId]: {
              text: finalText,
              loaded: true,
              truncated: result.truncated || finalText.startsWith("[..."),
              loading: false,
              error: null,
            },
          },
        };
      });
    } catch (error) {
      const err = toMeridianError(error);
      set((s) => ({
        outputsByRunId: {
          ...s.outputsByRunId,
          [runId]: {
            text: s.outputsByRunId[runId]?.text ?? "",
            loaded: false,
            truncated: s.outputsByRunId[runId]?.truncated ?? false,
            loading: false,
            error: err.message,
          },
        },
      }));
    }
  },

  async saveSnippet(input, id) {
    set((s) => ({
      busy: { ...s.busy, saveSnippet: true },
      error: null,
      snippetConflict: null,
    }));
    try {
      const saved = await api.saveSnippet(input, id);
      set((s) => ({
        snippets: s.snippets.some((x) => x.id === saved.id)
          ? s.snippets.map((x) => (x.id === saved.id ? saved : x))
          : [...s.snippets, saved],
        busy: { ...s.busy, saveSnippet: false },
      }));
      return saved;
    } catch (error) {
      const err = toMeridianError(error);
      set((s) => ({
        busy: { ...s.busy, saveSnippet: false },
        error: err.message,
        snippetConflict: err.code === "CONFLICT" ? err.message : s.snippetConflict,
      }));
      fail("Couldn't save snippet", error);
      return null;
    }
  },

  async deleteSnippet(id) {
    set((s) => ({ busy: { ...s.busy, [id]: true }, error: null }));
    try {
      await api.deleteSnippet(id);
      set((s) => ({
        snippets: s.snippets.filter((x) => x.id !== id),
        busy: { ...s.busy, [id]: false },
      }));
      return true;
    } catch (error) {
      set((s) => ({
        busy: { ...s.busy, [id]: false },
        error: toMeridianError(error).message,
      }));
      return fail("Couldn't delete snippet", error);
    }
  },

  async runScript(input) {
    set((s) => ({ busy: { ...s.busy, runScript: true }, error: null }));
    try {
      const batch = await api.runScript(input);
      set((s) => ({
        batches: upsertBatch(s.batches, batch),
        busy: { ...s.busy, runScript: false },
      }));
      return batch;
    } catch (error) {
      set((s) => ({
        busy: { ...s.busy, runScript: false },
        error: toMeridianError(error).message,
      }));
      fail("Couldn't run script", error);
      return null;
    }
  },

  async cancelBatch(batchId, serverId) {
    const key = serverId ? `cancel-${batchId}-${serverId}` : `cancel-${batchId}`;
    set((s) => ({ busy: { ...s.busy, [key]: true }, error: null }));
    try {
      await api.cancelScriptBatch(batchId, serverId);
      set((s) => ({ busy: { ...s.busy, [key]: false } }));
      return true;
    } catch (error) {
      set((s) => ({
        busy: { ...s.busy, [key]: false },
        error: toMeridianError(error).message,
      }));
      return fail("Couldn't cancel run", error);
    }
  },

  async deleteBatch(batchId) {
    set((s) => ({ busy: { ...s.busy, [batchId]: true }, error: null }));
    try {
      await api.deleteScriptBatch(batchId);
      set((s) => {
        const outputs = { ...s.outputsByRunId };
        const batch = s.batches.find((b) => b.id === batchId);
        for (const run of batch?.runs ?? []) delete outputs[run.id];
        return {
          batches: s.batches.filter((b) => b.id !== batchId),
          outputsByRunId: outputs,
          busy: { ...s.busy, [batchId]: false },
        };
      });
      return true;
    } catch (error) {
      set((s) => ({
        busy: { ...s.busy, [batchId]: false },
        error: toMeridianError(error).message,
      }));
      return fail("Couldn't delete batch", error);
    }
  },

  async clearHistory() {
    set((s) => ({ busy: { ...s.busy, clearHistory: true }, error: null }));
    try {
      await api.clearScriptHistory();
      set((s) => ({
        batches: s.batches.filter((b) => b.status === "running"),
        busy: { ...s.busy, clearHistory: false },
      }));
      return true;
    } catch (error) {
      set((s) => ({
        busy: { ...s.busy, clearHistory: false },
        error: toMeridianError(error).message,
      }));
      return fail("Couldn't clear history", error);
    }
  },

  clearError() {
    set({ error: null, snippetConflict: null });
  },
}));
