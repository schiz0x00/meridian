import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InventoryService } from "../../src/main/services/inventory";
import { SecretStore } from "../../src/main/store/secrets";
import { JsonStore } from "../../src/main/store/store";
import { createDefaultState } from "../../src/main/store/defaults";
import { KEY_BYTES } from "../../src/main/store/crypto";
import {
  serversCreateManySchema,
  type ServersCreateManyInput,
} from "../../src/shared/schemas";
import type { PersistedState } from "../../src/shared/types";
import { noopLogger } from "../integration/helpers/sshd";

type Line = ServersCreateManyInput["lines"][number];

let dir: string;
let store: JsonStore<PersistedState>;
let secrets: SecretStore;
let inventory: InventoryService;

function row(line: number, name: string, jump?: Line["jump"]): Line {
  return {
    line,
    name,
    username: "u",
    host: `${name}.test`,
    port: 22,
    ...(jump ? { jump } : {}),
  };
}

function create(lines: Line[]) {
  return inventory.createManyServers({
    lines,
    authType: "password",
    password: "batch-secret",
    groupIds: [],
    tags: [],
  });
}

/** name -> name of its jump host (or undefined). */
function routes(): Record<string, string | undefined> {
  const servers = store.data.servers;
  return Object.fromEntries(
    servers.map((s) => [
      s.name,
      servers.find((o) => o.id === s.jumpServerId)?.name ?? s.jumpServerId,
    ]),
  );
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "meridian-inventory-jump-"));
  store = new JsonStore<PersistedState>({
    filePath: join(dir, "config.json"),
    defaults: createDefaultState(),
    debounceMs: 0,
  });
  store.load();
  secrets = new SecretStore({
    dir,
    testMode: true,
    testMasterKey: randomBytes(KEY_BYTES).toString("base64"),
  });
  secrets.init();
  inventory = new InventoryService({
    store,
    secrets,
    logger: noopLogger,
    emit: () => {},
  });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("serversCreateManySchema jump", () => {
  const parse = (jump: unknown) =>
    serversCreateManySchema.safeParse({
      lines: [{ ...row(1, "a"), jump }],
      authType: "password",
    }).success;

  it("accepts an existing server or another line", () => {
    expect(parse({ serverId: "s1" })).toBe(true);
    expect(parse({ line: 2 })).toBe(true);
    expect(parse(undefined)).toBe(true);
  });

  it("rejects both, neither and malformed values", () => {
    for (const jump of [
      { serverId: "s1", line: 2 },
      {},
      null,
      "s1",
      { serverId: "" },
      { line: 0 },
      { line: 1.5 },
      { line: 100_001 },
      { line: 2, extra: true },
    ]) {
      expect(parse(jump), JSON.stringify(jump)).toBe(false);
    }
  });
});

describe("createManyServers with jump hosts", () => {
  it("creates a bastion listed after its dependant first", () => {
    const result = create([row(1, "web", { line: 2 }), row(2, "bastion")]);
    expect(result.skipped).toEqual([]);
    expect(result.created.map((s) => s.name)).toEqual(["bastion", "web"]);
    expect(routes()).toEqual({ bastion: undefined, web: "bastion" });
  });

  it("links a chain and keeps input order otherwise", () => {
    const result = create([
      row(1, "other"),
      row(2, "a", { line: 3 }),
      row(3, "b", { line: 4 }),
      row(4, "c"),
    ]);
    expect(result.created.map((s) => s.name)).toEqual(["other", "c", "b", "a"]);
    expect(routes()).toEqual({ other: undefined, a: "b", b: "c", c: undefined });
  });

  it("links an existing server and rejects an unknown one", () => {
    const bastion = create([row(1, "bastion")]).created[0]!;
    const set = vi.spyOn(secrets, "set");
    const result = create([
      row(1, "web", { serverId: bastion.id }),
      row(2, "lost", { serverId: "nope" }),
    ]);
    expect(result.created.map((s) => s.name)).toEqual(["web"]);
    expect(result.skipped).toEqual([
      { line: 2, reason: expect.stringContaining("Jump host server 'nope'") },
    ]);
    expect(routes()).toEqual({ bastion: undefined, web: "bastion" });
    expect(set).toHaveBeenCalledTimes(1);
  });

  it("skips missing, repeated, self and cyclic lines", () => {
    const set = vi.spyOn(secrets, "set");
    const result = create([
      row(1, "missing", { line: 99 }),
      row(2, "repeated", { line: 3 }),
      row(3, "twin-a"),
      row(3, "twin-b"),
      row(4, "self", { line: 4 }),
      row(5, "loop-a", { line: 6 }),
      row(6, "loop-b", { line: 5 }),
      row(7, "behind-loop", { line: 5 }),
    ]);
    expect(result.created.map((s) => s.name)).toEqual(["twin-a", "twin-b"]);
    expect(result.skipped.map((s) => s.line)).toEqual([1, 2, 4, 5, 6, 7]);
    expect(result.skipped.map((s) => s.reason)).toEqual([
      "Jump host line 99 is missing.",
      "Jump host line 3 occurs more than once.",
      "A server cannot use itself as a jump host.",
      "Jump host cycle detected.",
      "Jump host cycle detected.",
      "Jump host on line 5 was skipped.",
    ]);
    expect(set).toHaveBeenCalledTimes(2);
  });

  it("skips the dependants of an invalid or duplicate bastion", () => {
    create([row(1, "taken")]);
    const set = vi.spyOn(secrets, "set");
    const result = create([
      row(1, "a", { line: 2 }),
      row(2, "b", { line: 3 }),
      { ...row(3, "bad"), host: "bad host" },
      row(4, "c", { line: 5 }),
      row(5, "taken"),
    ]);
    expect(result.created).toEqual([]);
    expect(result.skipped.map((s) => s.line)).toEqual([1, 2, 3, 4, 5]);
    expect(result.skipped[3]?.reason).toBe("Jump host on line 5 was skipped.");
    expect(result.skipped[4]?.reason).toBe("already exists");
    expect(set).not.toHaveBeenCalled();
    expect(inventory.listServers()).toHaveLength(1);
  });
});
