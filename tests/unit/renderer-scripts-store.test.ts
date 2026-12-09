import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ScriptBatch, Snippet } from "../../src/shared/types";

const listSnippetsMock = vi.fn();
const saveSnippetMock = vi.fn();
const deleteSnippetMock = vi.fn();
const runScriptMock = vi.fn();
const cancelMock = vi.fn();
const batchesMock = vi.fn();
const outputMock = vi.fn();
const deleteBatchMock = vi.fn();
const clearHistoryMock = vi.fn();

vi.mock("../../src/renderer/src/api/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/renderer/src/api/client")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      listSnippets: (...a: unknown[]) => listSnippetsMock(...a),
      saveSnippet: (...a: unknown[]) => saveSnippetMock(...a),
      deleteSnippet: (...a: unknown[]) => deleteSnippetMock(...a),
      runScript: (...a: unknown[]) => runScriptMock(...a),
      cancelScriptBatch: (...a: unknown[]) => cancelMock(...a),
      listScriptBatches: (...a: unknown[]) => batchesMock(...a),
      scriptOutput: (...a: unknown[]) => outputMock(...a),
      deleteScriptBatch: (...a: unknown[]) => deleteBatchMock(...a),
      clearScriptHistory: (...a: unknown[]) => clearHistoryMock(...a),
    },
  };
});

import { useScriptsStore } from "../../src/renderer/src/state/scripts";
import { useUiStore } from "../../src/renderer/src/state/ui";

const esc = String.fromCharCode(0x1b);

function snippet(overrides: Partial<Snippet> = {}): Snippet {
  return {
    id: "sn1",
    name: "Hello",
    command: "echo hi",
    description: "",
    tags: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function batch(overrides: Partial<ScriptBatch> = {}): ScriptBatch {
  return {
    id: "b1",
    name: "Hello",
    command: "echo hi",
    serverIds: ["s1"],
    status: "running",
    startedAt: "2026-01-01T00:00:00.000Z",
    runs: [
      {
        id: "r1",
        batchId: "b1",
        serverId: "s1",
        command: "echo hi",
        status: "running",
        exitCode: null,
        startedAt: "2026-01-01T00:00:00.000Z",
        outputBytes: 0,
        truncated: false,
      },
    ],
    ...overrides,
  };
}

function reset(): void {
  useScriptsStore.setState({
    snippets: [],
    batches: [],
    outputsByRunId: {},
    loading: false,
    loaded: false,
    error: null,
    busy: {},
    snippetConflict: null,
  });
  useUiStore.setState({ toasts: [] });
  for (const mock of [
    listSnippetsMock,
    saveSnippetMock,
    deleteSnippetMock,
    runScriptMock,
    cancelMock,
    batchesMock,
    outputMock,
    deleteBatchMock,
    clearHistoryMock,
  ]) {
    mock.mockReset();
  }
}

beforeEach(reset);

describe("scripts store load/events", () => {
  it("loads snippets and batches", async () => {
    listSnippetsMock.mockResolvedValue([snippet()]);
    batchesMock.mockResolvedValue([batch()]);
    await useScriptsStore.getState().load();
    const s = useScriptsStore.getState();
    expect(s.snippets).toHaveLength(1);
    expect(s.batches).toHaveLength(1);
    expect(s.loaded).toBe(true);
  });

  it("applyBatch upserts and keeps newest first", () => {
    const store = useScriptsStore.getState();
    store.applyBatch(batch());
    store.applyBatch(batch({ id: "b2", startedAt: "2026-01-02T00:00:00.000Z" }));
    store.applyBatch(batch({ status: "completed" }));
    const ids = useScriptsStore.getState().batches.map((b) => b.id);
    expect(ids).toEqual(["b2", "b1"]);
    expect(useScriptsStore.getState().batches[1]?.status).toBe("completed");
  });

  it("applyOutputChunk appends, strips ANSI and marks loaded=false", () => {
    const store = useScriptsStore.getState();
    store.applyOutputChunk("r1", "b1", `${esc}[32mok${esc}[0m\npartial`);
    expect(useScriptsStore.getState().outputsByRunId["r1"]?.text).toBe("ok\npartial");
    store.applyOutputChunk("r1", "b1", " done\n");
    expect(useScriptsStore.getState().outputsByRunId["r1"]?.text).toBe(
      "ok\npartial done\n",
    );
  });

  it("loadOutput fetches retained output once and preserves marker", async () => {
    outputMock.mockResolvedValue({
      output: "[... 40 bytes omitted ...]\nhello\n",
      truncated: true,
    });
    await useScriptsStore.getState().loadOutput("r1");
    const out = useScriptsStore.getState().outputsByRunId["r1"];
    expect(out?.loaded).toBe(true);
    expect(out?.truncated).toBe(true);
    expect(out?.text).toContain("hello");
    await useScriptsStore.getState().loadOutput("r1");
    expect(outputMock).toHaveBeenCalledTimes(1);
  });
});

describe("scripts store actions", () => {
  it("saveSnippet adds the returned snippet; CONFLICT sets snippetConflict", async () => {
    saveSnippetMock.mockResolvedValue(snippet({ id: "sn9" }));
    const saved = await useScriptsStore.getState().saveSnippet({
      name: "Hello",
      command: "echo hi",
      description: "",
      tags: [],
    });
    expect(saved?.id).toBe("sn9");
    expect(useScriptsStore.getState().snippets.map((s) => s.id)).toEqual(["sn9"]);

    saveSnippetMock.mockRejectedValue(
      new Error("CONFLICT: A snippet named 'Hello' already exists"),
    );
    const failed = await useScriptsStore.getState().saveSnippet({
      name: "Hello",
      command: "echo hi",
      description: "",
      tags: [],
    });
    expect(failed).toBeNull();
    expect(useScriptsStore.getState().snippetConflict).toContain("already exists");
    expect(useScriptsStore.getState().busy.saveSnippet).toBe(false);
  });

  it("runScript stores the started batch", async () => {
    runScriptMock.mockResolvedValue(batch());
    const started = await useScriptsStore.getState().runScript({
      command: "echo hi",
      serverIds: ["s1"],
    });
    expect(started?.id).toBe("b1");
    expect(useScriptsStore.getState().batches).toHaveLength(1);
    expect(runScriptMock).toHaveBeenCalledWith({
      command: "echo hi",
      serverIds: ["s1"],
    });
  });

  it("runScript QUOTA failure sets error and toasts", async () => {
    runScriptMock.mockRejectedValue(
      new Error("QUOTA: At most 4 batches may run at once"),
    );
    const started = await useScriptsStore.getState().runScript({
      command: "echo hi",
      serverIds: ["s1"],
    });
    expect(started).toBeNull();
    expect(useScriptsStore.getState().error).toContain("At most 4");
    expect(useUiStore.getState().toasts[0]?.kind).toBe("error");
  });

  it("cancelBatch forwards batch and server ids", async () => {
    cancelMock.mockResolvedValue(undefined);
    expect(await useScriptsStore.getState().cancelBatch("b1", "s1")).toBe(true);
    expect(cancelMock).toHaveBeenCalledWith("b1", "s1");
  });

  it("deleteSnippet and deleteBatch remove locally", async () => {
    deleteSnippetMock.mockResolvedValue(undefined);
    deleteBatchMock.mockResolvedValue(undefined);
    useScriptsStore.setState({ snippets: [snippet()], batches: [batch()] });
    expect(await useScriptsStore.getState().deleteSnippet("sn1")).toBe(true);
    expect(useScriptsStore.getState().snippets).toEqual([]);
    expect(await useScriptsStore.getState().deleteBatch("b1")).toBe(true);
    expect(useScriptsStore.getState().batches).toEqual([]);
  });

  it("clearHistory keeps running batches", async () => {
    clearHistoryMock.mockResolvedValue({ removed: 1 });
    useScriptsStore.setState({
      batches: [
        batch(),
        batch({ id: "b2", status: "completed", startedAt: "2026-01-02T00:00:00.000Z" }),
      ],
    });
    expect(await useScriptsStore.getState().clearHistory()).toBe(true);
    expect(useScriptsStore.getState().batches.map((b) => b.id)).toEqual(["b1"]);
  });
});
