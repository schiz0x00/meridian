import { describe, expect, it } from "vitest";
import type { ScriptBatch, Snippet } from "../../src/shared/types";
import {
  allSnippetTags,
  appendToOutputBuffer,
  buildSnippetInput,
  duplicateNameServerIds,
  failedServerIds,
  filterSnippets,
  findPlaceholders,
  formatRunDuration,
  hasPlaceholders,
  isSnippetFormDirty,
  lastOutputLine,
  omittedBytesFromMarker,
  parseTags,
  resolveTargetPreview,
  runStatusLabel,
  scriptFirstLine,
  serverDisambiguation,
  snippetFormFromSnippet,
  stripAnsi,
  substitutePlaceholders,
  summarizeBatch,
  validateSnippetForm,
} from "../../src/renderer/src/lib/scripts";

function snippet(overrides: Partial<Snippet> = {}): Snippet {
  return {
    id: "sn1",
    name: "Restart web",
    command: "echo hello\nsystemctl restart nginx",
    description: "Restart the web server",
    tags: ["ops", "web"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("tags", () => {
  it("parses comma/whitespace tags, dedupes case-insensitively", () => {
    expect(parseTags("ops, web  OPS,, db\nweb")).toEqual(["ops", "web", "db"]);
    expect(parseTags("")).toEqual([]);
    expect(
      allSnippetTags([snippet(), snippet({ id: "s2", tags: ["db", "ops"] })]),
    ).toEqual(["db", "ops", "web"]);
  });
});

describe("snippet form", () => {
  it("validates required name/command and builds a trimmed input", () => {
    const bad = validateSnippetForm({
      name: " ",
      description: "",
      tagsText: "",
      command: "",
    });
    expect(bad.name).toBeTruthy();
    expect(bad.command).toBeTruthy();
    const { input, errors } = buildSnippetInput({
      name: "  Deploy  ",
      description: "d",
      tagsText: "ops, web",
      command: "echo hi",
    });
    expect(errors).toEqual({});
    expect(input).toEqual({
      name: "Deploy",
      description: "d",
      tags: ["ops", "web"],
      command: "echo hi",
    });
  });

  it("round-trips a snippet and detects dirtiness", () => {
    const form = snippetFormFromSnippet(snippet());
    expect(isSnippetFormDirty(form, snippet())).toBe(false);
    expect(isSnippetFormDirty({ ...form, command: "echo other" }, snippet())).toBe(
      true,
    );
    expect(isSnippetFormDirty(form, null)).toBe(true);
    const empty = { name: "", description: "", tagsText: "", command: "" };
    expect(isSnippetFormDirty(empty, null)).toBe(false);
  });

  it("save transition: form rebuilt from the saved snippet is clean and keeps the command", () => {
    // Regression: after saving, the editor showed an empty document and
    // the form read dirty. The form-state half of the fix: deriving the
    // form from the saved snippet (as handleSaveSnippet now does) must
    // round-trip the exact command and report clean.
    const typed = {
      name: "  Greet  ",
      description: "hi",
      tagsText: "ops, demo",
      command: "echo start\necho hello {{name}}\necho end",
    };
    const { input } = buildSnippetInput(typed);
    expect(input).not.toBeNull();
    const saved: Snippet = {
      id: "sn-new",
      name: input!.name,
      command: input!.command,
      description: input!.description,
      tags: input!.tags,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const afterSave = snippetFormFromSnippet(saved);
    expect(afterSave.command).toBe("echo start\necho hello {{name}}\necho end");
    expect(afterSave.name).toBe("Greet");
    expect(isSnippetFormDirty(afterSave, saved)).toBe(false);
    // And editing after the save is dirty again (guard works both ways).
    expect(isSnippetFormDirty({ ...afterSave, command: "echo changed" }, saved)).toBe(
      true,
    );
  });

  it("flags over-long names/tags/commands", () => {
    const errors = validateSnippetForm({
      name: "x".repeat(121),
      description: "",
      tagsText: "t".repeat(49),
      command: "echo hi",
    });
    expect(errors.name).toBeTruthy();
    expect(errors.tags).toBeTruthy();
  });
});

describe("filtering", () => {
  it("filters by text and tag", () => {
    const list = [
      snippet(),
      snippet({
        id: "s2",
        name: "DB vacuum",
        command: "vacuumdb",
        tags: ["db"],
        description: "",
      }),
    ];
    expect(
      filterSnippets(list, { query: "nginx", tag: "all" }).map((s) => s.id),
    ).toEqual(["sn1"]);
    expect(filterSnippets(list, { query: "", tag: "db" }).map((s) => s.id)).toEqual([
      "s2",
    ]);
    expect(filterSnippets(list, { query: "VACUUM", tag: "all" })).toHaveLength(1);
    expect(filterSnippets(list, { query: "nope", tag: "all" })).toEqual([]);
  });
});

describe("placeholders", () => {
  it("finds unique names in order and substitutes", () => {
    const script = "echo {{ name }} {{target}} {{name}}";
    expect(findPlaceholders(script)).toEqual(["name", "target"]);
    expect(hasPlaceholders(script)).toBe(true);
    expect(hasPlaceholders("echo hi")).toBe(false);
    expect(substitutePlaceholders(script, { name: "Ada", target: "web-1" })).toBe(
      "echo Ada web-1 Ada",
    );
    expect(substitutePlaceholders(script, {})).toBe("echo   ");
  });
});

describe("target preview", () => {
  const servers = [
    { id: "a", groupIds: ["g1"] },
    { id: "b", groupIds: ["g1", "g2"] },
    { id: "c", groupIds: ["g2"] },
  ];
  it("unions explicit servers and group members, deduped", () => {
    expect(resolveTargetPreview(servers, ["b"], ["g1", "g2"])).toEqual({
      serverIds: ["b", "a", "c"],
      count: 3,
    });
    expect(resolveTargetPreview(servers, [], [])).toEqual({ serverIds: [], count: 0 });
    // Unknown explicit ids are excluded from the preview.
    expect(resolveTargetPreview(servers, ["ghost", "a"], [])).toEqual({
      serverIds: ["a"],
      count: 1,
    });
  });
});

function batch(overrides: Partial<ScriptBatch> = {}): ScriptBatch {
  const run = (
    id: string,
    serverId: string,
    status: ScriptBatch["runs"][number]["status"],
  ) => ({
    id,
    batchId: "b1",
    serverId,
    command: "echo hi",
    status,
    exitCode: status === "succeeded" ? 0 : status === "failed" ? 3 : null,
    startedAt: "2026-01-01T00:00:00.000Z",
    outputBytes: 4,
    truncated: false,
    durationMs: 120,
  });
  return {
    id: "b1",
    name: "Test",
    command: "echo hi\necho bye",
    serverIds: ["a", "b", "c", "d"],
    status: "running",
    startedAt: "2026-01-01T00:00:00.000Z",
    runs: [
      run("r1", "a", "succeeded"),
      run("r2", "b", "failed"),
      run("r3", "c", "cancelled"),
      run("r4", "d", "running"),
    ],
    ...overrides,
  };
}

describe("batch summary", () => {
  it("counts statuses, progress and failed servers", () => {
    const summary = summarizeBatch(batch(), Date.parse("2026-01-01T00:00:02.000Z"));
    expect(summary.total).toBe(4);
    expect(summary.counts).toEqual({
      queued: 0,
      running: 1,
      succeeded: 1,
      failed: 1,
      cancelled: 1,
    });
    expect(summary.progress).toBeCloseTo(0.75);
    expect(summary.failedCount).toBe(1);
    expect(summary.isRunning).toBe(true);
    expect(summary.durationMs).toBe(2000);
    expect(failedServerIds(batch())).toEqual(["b"]);
    expect(runStatusLabel("succeeded")).toBe("Succeeded");
    expect(formatRunDuration(500)).toBe("500ms");
    expect(formatRunDuration(1500)).toBe("1.5s");
    expect(formatRunDuration(undefined)).toBe("—");
    expect(scriptFirstLine("echo hi\necho bye")).toBe("echo hi");
  });
});

describe("duplicate server names", () => {
  it("flags only ids whose name is shared and formats user@host:port", () => {
    const servers = [
      { id: "a", name: "web-01 (copy)", username: "root", host: "10.0.0.1", port: 22 },
      {
        id: "b",
        name: "web-01 (copy)",
        username: "deploy",
        host: "10.0.0.2",
        port: 2222,
      },
      { id: "c", name: "db-01", username: "root", host: "10.0.0.3", port: 22 },
    ];
    expect([...duplicateNameServerIds(servers)].sort()).toEqual(["a", "b"]);
    expect(serverDisambiguation(servers[0]!)).toBe("root@10.0.0.1:22");
    expect(serverDisambiguation(servers[1]!)).toBe("deploy@10.0.0.2:2222");
    expect(duplicateNameServerIds([servers[2]!])).toEqual(new Set());
  });
});

describe("output buffer", () => {
  it("strips ANSI and keeps partial lines", () => {
    // ESC built without a literal control char in source.
    const esc = String.fromCharCode(0x1b);
    expect(stripAnsi(`${esc}[31mred${esc}[0m plain`)).toBe("red plain");
    const first = appendToOutputBuffer("", "line one\npartial");
    expect(first.text).toBe("line one\npartial");
    expect(first.partialLine).toBe("partial");
    const second = appendToOutputBuffer(first.text, " continued\nline two\n");
    expect(second.text).toBe("line one\npartial continued\nline two\n");
    expect(lastOutputLine(second.text)).toBe("line two");
  });

  it("caps lines keeping the tail with an omission marker", () => {
    let text = "";
    for (let i = 0; i < 10; i++)
      text = appendToOutputBuffer(text, `line-${i}\n`, { maxLines: 3 }).text;
    expect(text.startsWith("[...")).toBe(true);
    expect(omittedBytesFromMarker(text)).toBeGreaterThan(0);
    expect(text).toContain("line-9");
    expect(text).not.toContain("line-0\n");
  });

  it("caps bytes keeping the tail", () => {
    let text = "";
    for (let i = 0; i < 20; i++)
      text = appendToOutputBuffer(text, `chunk-${i}-xxxxxxxxxx\n`, {
        maxBytes: 120,
      }).text;
    expect(new TextEncoder().encode(text).length).toBeLessThanOrEqual(120 + 64);
    expect(text).toContain("chunk-19");
  });
});
