import { describe, expect, it } from "vitest";
import {
  AuthPromptBroker,
  isPasswordPrompt,
  sanitizeAuthPrompts,
  sanitizePromptText,
} from "../../src/main/ssh/auth-prompt";
import type { MeridianEvent } from "../../src/shared/ipc";
import { MeridianError } from "../../src/shared/ipc";

describe("isPasswordPrompt", () => {
  it.each([
    "Password:",
    "password:",
    "PASSWORD:",
    "  Password:  ",
    "password for user:",
    "Password for ubuntu@web-prod-01:",
    "Enter password:",
    "(ubuntu@host) Password:",
    "User password:",
  ])("classifies %j as the account password", (text) => {
    expect(isPasswordPrompt(text)).toBe(true);
  });

  it.each([
    "Verification code:",
    "Enter verification code:",
    "One-time code:",
    "OTP:",
    "Passcode:",
    "Please enter your token:",
    "Are you sure? (yes/no):",
    "",
  ])("does NOT classify %j as the password", (text) => {
    expect(isPasswordPrompt(text)).toBe(false);
  });
});

describe("sanitizePromptText", () => {
  it("strips control characters", () => {
    expect(sanitizePromptText("Code:\x07\x00", 256)).toBe("Code:");
    expect(sanitizePromptText("a\tb\nc", 256)).toBe("a\tb" + "c");
  });

  it("strips whole CSI escape sequences, not just their ESC", () => {
    expect(sanitizePromptText("Verification code\x07\x1b[31m (6 digits): ", 256)).toBe(
      "Verification code (6 digits): ",
    );
    expect(sanitizePromptText("\x1b[1;2HPos\x1b[?25lX", 256)).toBe("PosX");
    expect(sanitizePromptText("a\x1b[31", 256)).toBe("a");
  });

  it("strips OSC sequences terminated by BEL or ST", () => {
    expect(sanitizePromptText("Code\x1b]8;;http://evil.example\x07: ", 256)).toBe(
      "Code: ",
    );
    expect(sanitizePromptText("Code\x1b]0;window title\x1b\\: ", 256)).toBe("Code: ");
    expect(sanitizePromptText("Code\x1b]unterminated", 256)).toBe("Code");
  });

  it("strips other ESC sequences (two-byte and intermediate forms)", () => {
    // ESC c (reset), ESC ( B (charset), ESC M (reverse index), lone ESC.
    expect(sanitizePromptText("a\x1bcb\x1b(Bc\x1bMd\x1b", 256)).toBe("abcd");
  });

  it("drops bidirectional override and isolate characters", () => {
    expect(
      sanitizePromptText("Code\u202e\u202a:\u202c \u2066x\u2069y\u2068z", 256),
    ).toBe("Code: xyz");
    expect(sanitizePromptText("a\u2067b\u2069c", 256)).toBe("abc");
  });

  it("keeps newlines only when asked (instructions)", () => {
    expect(sanitizePromptText("line1\r\nline2", 1024, { keepNewlines: true })).toBe(
      "line1\nline2",
    );
  });

  it("caps length", () => {
    expect(sanitizePromptText("x".repeat(500), 256)).toHaveLength(256);
  });
});

describe("sanitizeAuthPrompts", () => {
  it("caps prompt count at 8 and each text at 256", () => {
    const prompts = sanitizeAuthPrompts(
      Array.from({ length: 12 }, () => ({
        text: "y".repeat(400),
        echo: false,
      })),
    );
    expect(prompts).toHaveLength(8);
    expect(prompts[0]?.text).toHaveLength(256);
  });
});

function makeBroker(options: { timeoutMs?: number; locked?: boolean } = {}) {
  const events: MeridianEvent[] = [];
  const broker = new AuthPromptBroker({
    emit: (event) => events.push(event),
    timeoutMs: options.timeoutMs ?? 5_000,
    isLocked: () => options.locked === true,
  });
  return { broker, events };
}

const baseAsk = {
  serverId: "s1",
  serverName: "web-prod-01",
  username: "ubuntu",
  host: "127.0.0.1",
  prompts: [{ text: "Verification code:", echo: false }],
};

describe("AuthPromptBroker", () => {
  it("non-interactive attempts fail as needs-sign-in without emitting", async () => {
    const { broker, events } = makeBroker();
    await expect(broker.ask({ ...baseAsk, interactive: false })).rejects.toMatchObject({
      code: "AUTH_FAILED",
      message: expect.stringContaining("needs interactive sign-in"),
    });
    expect(events).toEqual([]);
  });

  it("locked app fails the attempt without emitting", async () => {
    const { broker, events } = makeBroker({ locked: true });
    await expect(broker.ask({ ...baseAsk, interactive: true })).rejects.toMatchObject({
      code: "AUTH_FAILED",
      message: expect.stringContaining("locked"),
    });
    expect(events).toEqual([]);
  });

  it("emits one sanitised request and resolves with the answers", async () => {
    const { broker, events } = makeBroker();
    const pending = broker.ask({
      ...baseAsk,
      interactive: true,
      name: "Keyboard\x07 interactive",
      instructions: "Use your\x1b authenticator.\nSecond line.",
      prompts: [{ text: "Verification code:\x07", echo: false }],
    });
    const promptEvent = events.find((e) => e.type === "auth:prompt");
    expect(promptEvent?.type).toBe("auth:prompt");
    if (promptEvent?.type === "auth:prompt") {
      expect(promptEvent.serverName).toBe("web-prod-01");
      expect(promptEvent.prompts).toEqual([
        { text: "Verification code:", echo: false },
      ]);
      expect(promptEvent.name).toBe("Keyboard interactive");
      expect(promptEvent.instructions).toContain("Second line.");
      broker.respond(promptEvent.requestId, ["123456"]);
    }
    await expect(pending).resolves.toEqual(["123456"]);
    expect(events.some((e) => e.type === "auth:done")).toBe(true);
    expect(broker.pendingCount()).toBe(0);
  });

  it("rejects respond with the wrong answer count and keeps the prompt", async () => {
    const { broker, events } = makeBroker();
    const pending = broker.ask({ ...baseAsk, interactive: true });
    const promptEvent = events.find((e) => e.type === "auth:prompt")!;
    if (promptEvent.type !== "auth:prompt") throw new Error("expected prompt");
    expect(() => broker.respond(promptEvent.requestId, [])).toThrowError(MeridianError);
    broker.respond(promptEvent.requestId, ["654321"]);
    await expect(pending).resolves.toEqual(["654321"]);
  });

  it("cancel fails only its own attempt; the queued prompt then shows", async () => {
    const { broker, events } = makeBroker();
    const first = broker.ask({ ...baseAsk, interactive: true });
    const second = broker.ask({ ...baseAsk, interactive: true });
    const prompts = events.filter((e) => e.type === "auth:prompt");
    expect(prompts).toHaveLength(1);
    const firstId = prompts[0]?.type === "auth:prompt" ? prompts[0].requestId : "";
    broker.cancel(firstId);
    await expect(first).rejects.toMatchObject({
      code: "AUTH_FAILED",
      message: expect.stringContaining("was not answered"),
    });
    const shown = events.filter((e) => e.type === "auth:prompt");
    expect(shown).toHaveLength(2);
    const secondId = shown[1]?.type === "auth:prompt" ? shown[1].requestId : "";
    broker.respond(secondId, ["999999"]);
    await expect(second).resolves.toEqual(["999999"]);
  });

  it("times out with AUTH_FAILED saying the prompt was not answered", async () => {
    const { broker } = makeBroker({ timeoutMs: 30 });
    await expect(broker.ask({ ...baseAsk, interactive: true })).rejects.toMatchObject({
      code: "AUTH_FAILED",
      message: expect.stringContaining("was not answered"),
    });
  });

  it("respond/cancel for unknown ids throw NOT_FOUND", () => {
    const { broker } = makeBroker();
    expect(() => broker.respond("missing", [])).toThrowError(
      expect.objectContaining({ code: "NOT_FOUND" }),
    );
    expect(() => broker.cancel("missing")).toThrowError(
      expect.objectContaining({ code: "NOT_FOUND" }),
    );
  });
});
