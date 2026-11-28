import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDefaultState, DEFAULT_SETTINGS } from "../../src/main/store/defaults";
import { JsonStore, deepMerge } from "../../src/main/store/store";
import type { PersistedState } from "../../src/shared/types";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "meridian-store-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeStore(filePath = join(dir, "config.json")) {
  return new JsonStore<PersistedState>({
    filePath,
    defaults: createDefaultState(),
    debounceMs: 0,
  });
}

describe("defaults", () => {
  it("creates a complete, empty persisted state", () => {
    const state = createDefaultState();
    expect(state.version).toBe(1);
    expect(state.servers).toEqual([]);
    expect(state.groups).toEqual([]);
    expect(state.keys).toEqual([]);
    expect(state.settings).toEqual(DEFAULT_SETTINGS);
    expect(state.settings.theme).toBe("dark");
    expect(state.window.width).toBe(1440);
    expect(state.window.height).toBe(900);
    expect(state.knownHosts).toEqual({});
    expect(state.assistant.providers).toEqual([]);
  });

  it("clones defaults (no shared references)", () => {
    const a = createDefaultState();
    const b = createDefaultState();
    a.settings.terminal.fontSize = 99;
    a.servers.push({} as never);
    expect(b.settings.terminal.fontSize).toBe(14);
    expect(b.servers.length).toBe(0);
  });
});

describe("deepMerge", () => {
  it("merges nested objects recursively", () => {
    const base = { a: 1, nested: { x: 1, y: 2 }, keep: true };
    const result = deepMerge(base, { nested: { y: 3 }, extra: 4 });
    expect(result).toEqual({ a: 1, nested: { x: 1, y: 3 }, keep: true, extra: 4 });
    // base not mutated
    expect(base.nested).toEqual({ x: 1, y: 2 });
  });

  it("replaces arrays, not concatenates", () => {
    expect(deepMerge({ list: [1, 2, 3] }, { list: [9] })).toEqual({ list: [9] });
    expect(deepMerge({ list: [1, 2, 3] }, { list: "nope" })).toEqual({
      list: [1, 2, 3],
    });
  });

  it("falls back to base on type mismatch", () => {
    expect(deepMerge({ a: 1 }, { a: "string" })).toEqual({ a: 1 });
    expect(deepMerge({ s: "x" }, { s: 5 })).toEqual({ s: "x" });
    expect(deepMerge({ o: { p: 1 } }, { o: "nope" })).toEqual({ o: { p: 1 } });
  });

  it("ignores undefined overrides", () => {
    expect(deepMerge({ a: 1 }, { a: undefined })).toEqual({ a: 1 });
  });

  it("allows null to replace a nullable slot", () => {
    expect(deepMerge({ p: null as string | null }, { p: "id" })).toEqual({ p: "id" });
    expect(deepMerge({ p: "id" as string | null }, { p: null })).toEqual({ p: null });
  });

  it("clones values so inputs are not aliased", () => {
    const override = { list: [1, 2] };
    const result = deepMerge({ list: [] as number[] }, override);
    result.list.push(3);
    expect(override.list).toEqual([1, 2]);
  });
});

describe("JsonStore", () => {
  it("writes defaults on first load", () => {
    const store = makeStore();
    const data = store.load();
    expect(data.version).toBe(1);
    expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).version).toBe(1);
  });

  it("round-trips persisted data", () => {
    const store = makeStore();
    store.load();
    store.update((draft) => {
      draft.servers.push({
        id: "s1",
        name: "box",
        host: "example.com",
        port: 22,
        username: "root",
        authType: "password",
        groupIds: [],
        tags: ["prod"],
        notes: "",
        terminalType: "ssh",
        sftpDefaultDir: "/",
        metricsEnabled: true,
        containersEnabled: true,
        containerRuntime: "docker",
        agentForwarding: false,
        keepaliveSeconds: 30,
        hiddenDisks: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      draft.settings.theme = "light";
    });
    store.flush();

    const reloaded = makeStore();
    reloaded.load();
    expect(reloaded.data.servers).toHaveLength(1);
    expect(reloaded.data.servers[0]!.name).toBe("box");
    expect(reloaded.data.settings.theme).toBe("light");
  });

  it("recovers from a corrupt file by moving it aside and using defaults", () => {
    const filePath = join(dir, "config.json");
    writeFileSync(filePath, "{ not valid json !!!", "utf8");

    const store = makeStore(filePath);
    const data = store.load();
    expect(data).toEqual(createDefaultState());

    // a backup of the corrupt file exists
    const entries = readdirSync(dir);
    expect(entries.some((name) => name.includes("corrupt"))).toBe(true);
    // and a fresh valid file was written
    expect(JSON.parse(readFileSync(filePath, "utf8")).version).toBe(1);
  });

  it("recovers when the store root is not an object", () => {
    const filePath = join(dir, "config.json");
    writeFileSync(filePath, "[1,2,3]", "utf8");
    const store = makeStore(filePath);
    expect(store.load().version).toBe(1);
  });

  it("recovers from a version-too-new file", () => {
    const filePath = join(dir, "config.json");
    writeFileSync(
      filePath,
      JSON.stringify({ ...createDefaultState(), version: 999 }),
      "utf8",
    );
    const store = makeStore(filePath);
    const data = store.load();
    expect(data.version).toBe(1);
    expect(data.settings).toEqual(DEFAULT_SETTINGS);
    expect(readdirSync(dir).some((name) => name.includes("corrupt"))).toBe(true);
  });

  it("falls back to default settings when stored settings are invalid", () => {
    const filePath = join(dir, "config.json");
    const valid = createDefaultState();
    writeFileSync(
      filePath,
      JSON.stringify({
        ...valid,
        settings: { theme: "neon", terminal: { fontSize: "big" }, monitoring: {} },
      }),
      "utf8",
    );
    const store = makeStore(filePath);
    const data = store.load();
    expect(data.settings).toEqual(DEFAULT_SETTINGS);
    // unrelated fields are preserved
    expect(data.version).toBe(1);
  });

  it("fills missing fields from defaults for partial files", () => {
    const filePath = join(dir, "config.json");
    writeFileSync(
      filePath,
      JSON.stringify({ version: 1, servers: [{ id: "x" }] }),
      "utf8",
    );
    const store = makeStore(filePath);
    const data = store.load();
    expect(data.servers).toEqual([{ id: "x" }]);
    expect(data.groups).toEqual([]);
    expect(data.settings).toEqual(DEFAULT_SETTINGS);
  });

  it("flush persists pending changes", () => {
    const store = makeStore();
    store.load();
    store.update((draft) => {
      draft.settings.density = "compact";
    });
    store.flush();
    const raw = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    expect(raw.settings.density).toBe("compact");
  });
});
