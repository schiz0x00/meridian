import { describe, expect, it } from "vitest";
import {
  SHORTCUTS,
  chordFromEvent,
  findGoToShortcut,
  findShortcutByChord,
  isTerminalTarget,
  isTypingTarget,
} from "../../src/renderer/src/lib/shortcuts";

describe("shortcuts registry", () => {
  it("every entry has an id, a description, platform keys and chords", () => {
    for (const entry of SHORTCUTS) {
      expect(entry.id.trim(), entry.id).not.toBe("");
      expect(entry.description.trim(), entry.id).not.toBe("");
      expect(entry.mac.trim(), entry.id).not.toBe("");
      expect(entry.other.trim(), entry.id).not.toBe("");
      expect(entry.chords.length, entry.id).toBeGreaterThan(0);
    }
  });

  it("ids are unique", () => {
    const ids = SHORTCUTS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("no duplicate key bindings within a scope", () => {
    const seen = new Map<string, string>();
    for (const entry of SHORTCUTS) {
      for (const chord of entry.chords) {
        const key = `${entry.scope}:${chord}`;
        const previous = seen.get(key);
        expect(previous, `chord ${chord} in scope ${entry.scope}`).toBeUndefined();
        seen.set(key, entry.id);
      }
    }
  });

  it("go-to entries cover the required letters", () => {
    for (const letter of ["o", "s", "a", "t", "f", "c", "p", "x", "u", "i", "k"]) {
      expect(findGoToShortcut(letter), letter).toBeTruthy();
    }
    expect(findGoToShortcut("z")).toBeUndefined();
  });

  it("global entries include palette, settings, help and lock", () => {
    expect(findShortcutByChord("mod+k")?.id).toBe("palette");
    expect(findShortcutByChord("mod+,")?.id).toBe("settings");
    expect(findShortcutByChord("?")?.id).toBe("shortcuts-help");
    expect(findShortcutByChord("mod+shift+l")?.id).toBe("lock-now");
    expect(findShortcutByChord("escape", "layers")?.id).toBe("close-layer");
  });
});

describe("chordFromEvent", () => {
  it("builds modifier chords", () => {
    expect(chordFromEvent({ key: "k", ctrlKey: true })).toBe("mod+k");
    expect(chordFromEvent({ key: "k", metaKey: true })).toBe("mod+k");
    expect(chordFromEvent({ key: ",", ctrlKey: true })).toBe("mod+,");
    expect(chordFromEvent({ key: "L", ctrlKey: true, shiftKey: true })).toBe(
      "mod+shift+l",
    );
    expect(chordFromEvent({ key: "l", metaKey: true, shiftKey: true })).toBe(
      "mod+shift+l",
    );
  });

  it("builds plain-key chords", () => {
    expect(chordFromEvent({ key: "g" })).toBe("g");
    expect(chordFromEvent({ key: "S" })).toBe("s");
    expect(chordFromEvent({ key: "?" })).toBe("?");
    expect(chordFromEvent({ key: "?", shiftKey: true })).toBe("?");
    expect(chordFromEvent({ key: "Escape" })).toBe("escape");
  });

  it("ignores bare modifiers and function keys", () => {
    expect(chordFromEvent({ key: "Control", ctrlKey: true })).toBeNull();
    expect(chordFromEvent({ key: "Shift", shiftKey: true })).toBeNull();
    expect(chordFromEvent({ key: "F5" })).toBeNull();
  });
});

describe("isTypingTarget guard", () => {
  it("flags form fields", () => {
    expect(isTypingTarget({ tagName: "INPUT" })).toBe(true);
    expect(isTypingTarget({ tagName: "TEXTAREA" })).toBe(true);
    expect(isTypingTarget({ tagName: "SELECT" })).toBe(true);
    expect(isTypingTarget({ tagName: "input" })).toBe(true);
  });

  it("flags contentEditable surfaces (CodeMirror)", () => {
    expect(isTypingTarget({ tagName: "DIV", isContentEditable: true })).toBe(true);
  });

  it("flags targets inside CodeMirror / xterm via closest", () => {
    const inside = {
      tagName: "DIV",
      closest: (sel: string) => (sel.includes(".cm-editor") ? {} : null),
    };
    expect(isTypingTarget(inside)).toBe(true);
    const term = {
      tagName: "TEXTAREA",
      closest: (sel: string) => (sel.includes(".xterm") ? {} : null),
    };
    expect(isTerminalTarget(term)).toBe(true);
  });

  it("does not flag plain buttons or null", () => {
    expect(isTypingTarget({ tagName: "BUTTON", closest: () => null })).toBe(false);
    expect(isTypingTarget({ tagName: "DIV", closest: () => null })).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
    expect(isTerminalTarget({ tagName: "DIV", closest: () => null })).toBe(false);
  });
});
