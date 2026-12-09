import { afterEach, describe, expect, it } from "vitest";
import { InventoryService } from "../../src/main/services/inventory";
import { createTestEnv, noopLogger, type TestEnv } from "./helpers/sshd";

/**
 * Fleet (T10a): `servers.createMany` — valid/invalid/duplicate rows,
 * shared auth/group/tags, one store update, nothing created when every
 * row is invalid. Password auth only: no SSH connection is ever made.
 */

let env: TestEnv | undefined;

afterEach(() => {
  env?.cleanup();
  env = undefined;
});

function makeInventory(): InventoryService {
  env = createTestEnv();
  return new InventoryService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: () => {},
  });
}

describe("servers.createMany", () => {
  it("creates valid rows, skips invalid and duplicate rows with reasons", () => {
    const inventory = makeInventory();
    const group = inventory.createGroup({ name: "Batch", color: "#ff6b3d" });

    const result = inventory.createManyServers({
      lines: [
        { line: 1, name: "web-1", username: "deploy", host: "10.0.0.1", port: 22 },
        { line: 2, name: "db-1", username: "admin", host: "10.0.0.2", port: 2222 },
        {
          line: 3,
          name: "web-1-again",
          username: "deploy",
          host: "10.0.0.1",
          port: 22,
        },
        { line: 4, name: "  ", username: "deploy", host: "10.0.0.3", port: 22 },
        { line: 5, name: "badport", username: "deploy", host: "10.0.0.4", port: 70000 },
      ],
      authType: "password",
      password: "batch-secret",
      groupIds: [group.id],
      tags: ["batch"],
    });

    expect(result.created.map((s) => s.name)).toEqual(["web-1", "db-1"]);
    expect(result.created.every((s) => s.hasPassword)).toBe(true);
    expect(result.created.every((s) => s.groupIds.includes(group.id))).toBe(true);
    expect(result.created.every((s) => s.tags.includes("batch"))).toBe(true);
    expect(result.skipped).toEqual([
      { line: 3, reason: "already exists" },
      expect.objectContaining({ line: 4 }),
      expect.objectContaining({ line: 5 }),
    ]);
    expect(inventory.listServers()).toHaveLength(2);
    // Secret stored encrypted per server, never on the snapshot.
    expect(JSON.stringify(result)).not.toContain("batch-secret");
  });

  it("skips a duplicate of an existing server (user@host:port)", () => {
    const inventory = makeInventory();
    const first = inventory.createManyServers({
      lines: [
        { line: 1, name: "one", username: "root", host: "EXAMPLE.com", port: 22 },
      ],
      authType: "password",
      password: "pw-one",
      groupIds: [],
      tags: [],
    });
    expect(first.created).toHaveLength(1);

    const second = inventory.createManyServers({
      lines: [
        { line: 1, name: "two", username: "root", host: "example.com", port: 22 },
        { line: 2, name: "three", username: "root", host: "example.com", port: 2200 },
      ],
      authType: "password",
      password: "pw-two",
      groupIds: [],
      tags: [],
    });
    expect(second.created.map((s) => s.name)).toEqual(["three"]);
    expect(second.skipped).toEqual([{ line: 1, reason: "already exists" }]);
  });

  it("creates nothing when every row is invalid", () => {
    const inventory = makeInventory();
    const result = inventory.createManyServers({
      lines: [
        { line: 7, name: "", username: "deploy", host: "10.0.0.9", port: 22 },
        { line: 8, name: "x", username: "deploy", host: "bad host", port: 22 },
      ],
      authType: "password",
      password: "pw",
      groupIds: [],
      tags: [],
    });
    expect(result.created).toEqual([]);
    expect(result.skipped.map((s) => s.line)).toEqual([7, 8]);
    expect(inventory.listServers()).toHaveLength(0);
  });

  it("skips every row when the shared password is missing", () => {
    const inventory = makeInventory();
    const result = inventory.createManyServers({
      lines: [{ line: 1, name: "one", username: "root", host: "h1", port: 22 }],
      authType: "password",
      groupIds: [],
      tags: [],
    });
    expect(result.created).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]?.reason).toContain("password");
    expect(inventory.listServers()).toHaveLength(0);
  });
});
