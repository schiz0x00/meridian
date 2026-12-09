import { describe, expect, it } from "vitest";
import type {
  AiProviderSnapshot,
  AssistantConversationSummary,
  AssistantTranscriptEntry,
} from "../../src/shared/types";
import {
  PROVIDER_PRESETS,
  emptyProviderForm,
  formatUsage,
  groupConversationsByDate,
  isLoopbackHost,
  isPrivateHost,
  isSafeExternalUrl,
  splitMarkdownTables,
  splitTableRow,
  tokenizeInline,
  providerFormFromSnapshot,
  providerFormToInput,
  toolPlainName,
  toolStatusLabel,
  toolStatusTone,
  transcriptToRenderBlocks,
  turnStatusLabel,
  turnStatusTone,
  validateBaseUrlMessage,
  validateProviderForm,
} from "../../src/renderer/src/lib/assistant";

describe("base URL validation mirrors backend", () => {
  it("accepts https and loopback http", () => {
    expect(validateBaseUrlMessage("https://api.openai.com/v1")).toBeNull();
    expect(validateBaseUrlMessage("http://127.0.0.1:1234/v1")).toBeNull();
    expect(validateBaseUrlMessage("http://localhost:11434/v1")).toBeNull();
  });
  it("rejects public http", () => {
    expect(validateBaseUrlMessage("http://example.com/v1")).toContain(
      "not allowed for public hosts",
    );
  });
  it("rejects private http without opt-in, allows with", () => {
    expect(validateBaseUrlMessage("http://192.168.1.5/v1")).toContain(
      "only allowed for loopback",
    );
    expect(
      validateBaseUrlMessage("http://192.168.1.5/v1", { allowInsecure: true }),
    ).toBeNull();
  });
  it("rejects credentials, query, bad protocol, empty compatible", () => {
    expect(validateBaseUrlMessage("https://user:pass@example.com")).toContain(
      "credentials",
    );
    expect(validateBaseUrlMessage("https://example.com/v1?x=1")).toContain(
      "query string",
    );
    expect(validateBaseUrlMessage("ftp://example.com")).toContain("https://");
    expect(validateBaseUrlMessage("", { kind: "openai-compatible" })).toContain(
      "Base URL is required for OpenAI-compatible",
    );
    expect(validateBaseUrlMessage("not a url")).toContain("Invalid base URL");
  });
  it("host classification", () => {
    expect(isLoopbackHost("127.0.0.2")).toBe(true);
    expect(isLoopbackHost("192.168.1.1")).toBe(false);
    expect(isPrivateHost("10.0.0.5")).toBe(true);
    expect(isPrivateHost("172.20.1.1")).toBe(true);
    expect(isPrivateHost("172.32.1.1")).toBe(false);
    expect(isPrivateHost("8.8.8.8")).toBe(false);
  });
});

describe("provider presets", () => {
  it("has required presets with correct urls/kinds", () => {
    const byId = new Map(PROVIDER_PRESETS.map((p) => [p.id, p]));
    expect(byId.get("anthropic-api")?.kind).toBe("anthropic");
    expect(byId.get("openai-api")?.baseUrl).toBe("https://api.openai.com/v1");
    expect(byId.get("openrouter")?.baseUrl).toBe("https://openrouter.ai/api/v1");
    expect(byId.get("ollama")?.baseUrl).toBe("http://localhost:11434/v1");
    expect(byId.get("lm-studio")?.baseUrl).toBe("http://localhost:1234/v1");
    expect(byId.get("custom-anthropic")?.kind).toBe("anthropic");
    expect(byId.get("custom-openai")?.kind).toBe("openai-compatible");
  });
});

function snapshot(overrides: Partial<AiProviderSnapshot> = {}): AiProviderSnapshot {
  return {
    id: "p1",
    name: "Mine",
    kind: "anthropic",
    baseUrl: "https://api.anthropic.com",
    model: "claude-opus-5-5",
    enabled: true,
    hasApiKey: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("provider form", () => {
  it("validates name/model/url/headers", () => {
    const bad = emptyProviderForm();
    const errors = validateProviderForm(bad);
    expect(errors.name).toBeTruthy();
    expect(errors.baseUrl).toBeTruthy();
    expect(errors.model).toBeTruthy();

    const ok = {
      ...emptyProviderForm(),
      name: "X",
      kind: "openai-compatible" as const,
      baseUrl: "http://localhost:11434/v1",
      model: "llama3.1",
    };
    expect(validateProviderForm(ok)).toEqual({});

    const badHeader = {
      ...ok,
      extraHeaders: [{ name: "Authorization", value: "x" }],
    };
    expect(validateProviderForm(badHeader).extraHeaders).toContain("reserved");
    const dup = {
      ...ok,
      extraHeaders: [
        { name: "X-A", value: "1" },
        { name: "x-a", value: "2" },
      ],
    };
    expect(validateProviderForm(dup).extraHeaders).toContain("Duplicate");
  });

  it("round-trips snapshot to form to input (key kept when blank)", () => {
    const form = providerFormFromSnapshot(
      snapshot({ maxOutputTokens: 1000, extraHeaderNames: ["X-Tenant"] }),
    );
    expect(form.name).toBe("Mine");
    expect(form.maxOutputTokens).toBe("1000");
    expect(form.extraHeaders[0]?.name).toBe("X-Tenant");
    const errors = validateProviderForm({
      ...form,
      extraHeaders: [{ name: "X-Tenant", value: "acme" }],
    });
    expect(errors).toEqual({});
    const input = providerFormToInput(
      { ...form, extraHeaders: [{ name: "X-Tenant", value: "acme" }] },
      { editing: true },
    );
    expect(input.apiKey).toBeUndefined();
    expect(input.maxOutputTokens).toBe(1000);
    expect(input.extraHeaders).toEqual({ "X-Tenant": "acme" });
  });

  it("clear key maps to null; typed key maps to string", () => {
    const base = providerFormFromSnapshot(snapshot());
    expect(
      providerFormToInput({ ...base, clearApiKey: true }, { editing: true }).apiKey,
    ).toBeNull();
    expect(
      providerFormToInput({ ...base, apiKey: "sk-1" }, { editing: true }).apiKey,
    ).toBe("sk-1");
  });
});

describe("grouping, blocks, labels, usage, links", () => {
  const summary = (id: string, updatedAt: string): AssistantConversationSummary => ({
    id,
    title: id,
    providerId: "p1",
    serverIds: [],
    planMode: false,
    toolsUnavailable: false,
    readOnly: false,
    createdAt: updatedAt,
    updatedAt,
  });

  it("groups by date label", () => {
    const now = new Date("2026-06-15T12:00:00");
    const groups = groupConversationsByDate(
      [
        summary("a", "2026-06-15T10:00:00"),
        summary("b", "2026-06-14T10:00:00"),
        summary("c", "2026-06-10T10:00:00"),
        summary("e", "2026-05-20T10:00:00"),
        summary("d", "2026-05-01T10:00:00"),
      ],
      now,
    );
    expect(groups.map((g) => g.label)).toEqual([
      "Today",
      "Yesterday",
      "Last 7 days",
      "Last 30 days",
      "May 2026",
    ]);
    expect(groups[0]?.items[0]?.id).toBe("a");
  });

  it("attaches tools to preceding assistant block; orphan tool standalone", () => {
    const entry = (
      id: string,
      kind: AssistantTranscriptEntry["kind"],
    ): AssistantTranscriptEntry => ({
      id,
      kind,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const blocks = transcriptToRenderBlocks([
      { ...entry("1", "user"), text: "hi" },
      { ...entry("2", "assistant"), text: "yo" },
      { ...entry("3", "tool"), toolName: "run_command" },
      { ...entry("4", "tool") },
      { ...entry("5", "user"), text: "again" },
      { ...entry("6", "tool") },
    ]);
    expect(blocks.map((b) => b.type)).toEqual(["user", "assistant", "user", "tool"]);
    const assistant = blocks[1]!;
    if (assistant.type === "assistant") expect(assistant.tools).toHaveLength(2);
  });

  it("status labels and tones", () => {
    expect(turnStatusLabel("refused")).toBe("Declined");
    expect(turnStatusLabel("truncated")).toBe("Truncated");
    expect(turnStatusTone("error")).toBe("red");
    expect(turnStatusTone("done")).toBe("mint");
    expect(toolStatusLabel("awaiting-approval")).toBe("Awaiting approval");
    expect(toolStatusTone("awaiting-approval")).toBe("amber");
    expect(toolPlainName("run_command")).toBe("Run command");
    expect(toolPlainName("whatever")).toBe("whatever");
  });

  it("formats usage and checks safe links", () => {
    expect(formatUsage(undefined)).toBe("");
    expect(formatUsage({ inputTokens: 10, outputTokens: 5 })).toBe("10 in · 5 out");
    expect(formatUsage({ totalTokens: 15 })).toBe("15 tokens");
    expect(isSafeExternalUrl("https://example.com")).toBe(true);
    expect(isSafeExternalUrl("http://example.com")).toBe(true);
    expect(isSafeExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeExternalUrl("data:text/html,x")).toBe(false);
    expect(isSafeExternalUrl("not a url")).toBe(false);
  });
});

describe("GFM pipe tables", () => {
  it("parses a basic table with surrounding markdown", () => {
    const segments = splitMarkdownTables(
      "Before\n\n| Name | Value |\n|---|---|\n| alpha | 1 |\n| beta | 2 |\n\nAfter",
    );
    expect(segments.map((s) => s.type)).toEqual(["markdown", "table", "markdown"]);
    const table = segments[1]!.type === "table" ? segments[1]!.table : null;
    expect(table?.headers).toEqual(["Name", "Value"]);
    expect(table?.rows).toEqual([
      ["alpha", "1"],
      ["beta", "2"],
    ]);
  });

  it("reads alignment from the delimiter row", () => {
    const [seg] = splitMarkdownTables(
      "| a | b | c | d |\n|:--|:-:|--:|---|\n| 1 | 2 | 3 | 4 |",
    );
    expect(seg?.type).toBe("table");
    if (seg?.type === "table")
      expect(seg.table.aligns).toEqual(["left", "center", "right", null]);
  });

  it("handles escaped pipes and pipes inside code spans", () => {
    expect(splitTableRow("| a \\| b | `x|y` |")).toEqual(["a | b", "`x|y`"]);
    const [seg] = splitMarkdownTables("| a \\| b |\n|---|\n| `x|y` |");
    if (seg?.type === "table") {
      expect(seg.table.headers).toEqual(["a | b"]);
      expect(seg.table.rows).toEqual([["`x|y`"]]);
    } else throw new Error("expected table");
  });

  it("leaves tables inside fenced code untouched", () => {
    const text = "```\n| a | b |\n|---|---|\n| 1 | 2 |\n```";
    const segments = splitMarkdownTables(text);
    expect(segments).toHaveLength(1);
    expect(segments[0]?.type).toBe("markdown");
  });

  it("leaves malformed delimiter rows (cell count mismatch) untouched", () => {
    const text = "| a | b |\n|---|\n| 1 | 2 |";
    const segments = splitMarkdownTables(text);
    expect(segments.every((s) => s.type === "markdown")).toBe(true);
    const bad = "| a | b |\n|---|nope|\n| 1 | 2 |";
    expect(splitMarkdownTables(bad).every((s) => s.type === "markdown")).toBe(true);
  });

  it("tolerates a partial last row while streaming once the delimiter arrived", () => {
    const partial = "| a | b |\n|---|---|\n| 1 | 2 |\n| 3";
    const segments = splitMarkdownTables(partial);
    const table = segments.find((s) => s.type === "table");
    expect(table?.type).toBe("table");
    if (table?.type === "table") {
      expect(table.table.rows[0]).toEqual(["1", "2"]);
      // Partial trailing row (no closing pipe yet) is still a row.
      expect(table.table.rows.length).toBeGreaterThanOrEqual(1);
    }
    // Before the delimiter row arrives it is still plain markdown.
    const early = splitMarkdownTables("| a | b |");
    expect(early.every((s) => s.type === "markdown")).toBe(true);
  });

  it("pads short rows and drops extra cells", () => {
    const [seg] = splitMarkdownTables("| a | b |\n|---|---|\n| 1 |\n| 1 | 2 | 3 |");
    if (seg?.type === "table")
      expect(seg.table.rows).toEqual([
        ["1", ""],
        ["1", "2"],
      ]);
    else throw new Error("expected table");
  });

  it("tokenizes inline code, bold, italic and links", () => {
    const tokens = tokenizeInline("a `x` **b** *i* [t](https://e.com) end");
    expect(tokens.map((t) => t.type)).toEqual([
      "text",
      "code",
      "text",
      "bold",
      "text",
      "italic",
      "text",
      "link",
      "text",
    ]);
    const link = tokens.find((t) => t.type === "link");
    expect(link).toMatchObject({ href: "https://e.com" });
  });
});
