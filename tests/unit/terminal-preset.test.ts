import { describe, expect, it } from "vitest";
import {
  buildSessionPresetCommand,
  isValidTerminalSessionName,
} from "../../src/main/terminal/session-preset";

describe("session preset command builder (T10b M4)", () => {
  it("plain shell sends no command", () => {
    expect(buildSessionPresetCommand("plain", undefined)).toBeNull();
    expect(buildSessionPresetCommand(undefined, undefined)).toBeNull();
    expect(buildSessionPresetCommand("plain", "meridian")).toBeNull();
  });

  it("tmux attach-or-create with default and custom names", () => {
    expect(buildSessionPresetCommand("tmux", undefined)).toBe(
      "tmux new-session -A -s meridian",
    );
    expect(buildSessionPresetCommand("tmux", "work_1")).toBe(
      "tmux new-session -A -s work_1",
    );
  });

  it("zellij attach-or-create", () => {
    expect(buildSessionPresetCommand("zellij", undefined)).toBe(
      "zellij attach -c meridian",
    );
    expect(buildSessionPresetCommand("zellij", "dev-2")).toBe("zellij attach -c dev-2");
  });

  it("hostile names are rejected and can never inject", () => {
    const hostile = [
      "x; rm -rf /",
      "$(reboot)",
      "a b",
      "a`id`",
      "a|cat",
      "a&&b",
      "-rf",
      "a\nb",
      "",
      "x".repeat(33),
      "semi;colon",
      "quote'name",
      'quote"name',
      "back\\slash",
      "dot.name",
    ];
    for (const name of hostile) {
      expect(isValidTerminalSessionName(name), name).toBe(false);
      expect(() => buildSessionPresetCommand("tmux", name)).toThrow();
    }
  });

  it("accepts the full valid charset within length limits", () => {
    for (const name of ["a", "A", "0", "aB3_-x", "x".repeat(32)]) {
      expect(isValidTerminalSessionName(name), name).toBe(true);
    }
  });
});
