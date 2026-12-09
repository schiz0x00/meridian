/**
 * Single keyboard-shortcut registry (T11b M3).
 *
 * Pure data: every entry has an id, a description, a scope, display keys
 * per platform, and the normalised chord(s) the global handler matches.
 * The handler in AppShell and the "Keyboard shortcuts" dialog both read
 * from this list, so what is documented is what is wired.
 *
 * Normalised chord format:
 *   - modifier combos: "mod+k", "mod+shift+l", "mod+,", "mod+arrowleft"
 *     (`mod` = Cmd on macOS, Ctrl elsewhere; either physical modifier is
 *     accepted at runtime)
 *   - single keys: "?", "escape"
 *   - go-to sequences: "g>s" (press g, then s, within the chord window)
 */

export type ShortcutScope = "global" | "go-to" | "layers" | "terminal" | "editor";

export interface ShortcutEntry {
  id: string;
  description: string;
  scope: ShortcutScope;
  /** Display keys on macOS, e.g. "⌘K". */
  mac: string;
  /** Display keys on other platforms, e.g. "Ctrl+K". */
  other: string;
  /** Normalised chord(s); primary chord is chords[0]. */
  chords: string[];
}

export const SHORTCUTS: ShortcutEntry[] = [
  /* ---- global ---- */
  {
    id: "palette",
    description: "Open or close the command palette",
    scope: "global",
    mac: "⌘K",
    other: "Ctrl+K",
    chords: ["mod+k"],
  },
  {
    id: "settings",
    description: "Open Settings",
    scope: "global",
    mac: "⌘,",
    other: "Ctrl+,",
    chords: ["mod+,"],
  },
  {
    id: "shortcuts-help",
    description: "Show keyboard shortcuts",
    scope: "global",
    mac: "?",
    other: "?",
    chords: ["?"],
  },
  {
    id: "lock-now",
    description: "Lock Meridian (only when a passcode is set)",
    scope: "global",
    mac: "⌘⇧L",
    other: "Ctrl+Shift+L",
    chords: ["mod+shift+l"],
  },

  /* ---- go-to navigation: press g, then the letter ---- */
  {
    id: "go-overview",
    description: "Go to Fleet overview",
    scope: "go-to",
    mac: "g then o",
    other: "g then o",
    chords: ["g>o"],
  },
  {
    id: "go-servers",
    description: "Go to Servers",
    scope: "go-to",
    mac: "g then s",
    other: "g then s",
    chords: ["g>s"],
  },
  {
    id: "go-alerts",
    description: "Go to Alerts",
    scope: "go-to",
    mac: "g then a",
    other: "g then a",
    chords: ["g>a"],
  },
  {
    id: "go-terminal",
    description: "Go to Terminal",
    scope: "go-to",
    mac: "g then t",
    other: "g then t",
    chords: ["g>t"],
  },
  {
    id: "go-files",
    description: "Go to Files",
    scope: "go-to",
    mac: "g then f",
    other: "g then f",
    chords: ["g>f"],
  },
  {
    id: "go-containers",
    description: "Go to Containers",
    scope: "go-to",
    mac: "g then c",
    other: "g then c",
    chords: ["g>c"],
  },
  {
    id: "go-processes",
    description: "Go to Processes",
    scope: "go-to",
    mac: "g then p",
    other: "g then p",
    chords: ["g>p"],
  },
  {
    id: "go-scripts",
    description: "Go to Scripts",
    scope: "go-to",
    mac: "g then x",
    other: "g then x",
    chords: ["g>x"],
  },
  {
    id: "go-tunnels",
    description: "Go to Tunnels",
    scope: "go-to",
    mac: "g then u",
    other: "g then u",
    chords: ["g>u"],
  },
  {
    id: "go-discovery",
    description: "Go to Discovery",
    scope: "go-to",
    mac: "g then i",
    other: "g then i",
    chords: ["g>i"],
  },
  {
    id: "go-keys",
    description: "Go to Keys",
    scope: "go-to",
    mac: "g then k",
    other: "g then k",
    chords: ["g>k"],
  },

  /* ---- layers (handled by Modal/Drawer/menus themselves) ---- */
  {
    id: "close-layer",
    description: "Close the top-most dialog, menu or listbox",
    scope: "layers",
    mac: "Esc",
    other: "Esc",
    chords: ["escape"],
  },

  /* ---- terminal (handled by the terminal; it owns its keys) ---- */
  {
    id: "term-copy",
    description: "Copy the terminal selection",
    scope: "terminal",
    mac: "⌃⇧C",
    other: "Ctrl+Shift+C",
    chords: ["mod+shift+c"],
  },
  {
    id: "term-paste",
    description: "Paste into the terminal",
    scope: "terminal",
    mac: "⌃⇧V",
    other: "Ctrl+Shift+V",
    chords: ["mod+shift+v"],
  },
  {
    id: "term-focus-pane",
    description: "Move focus between split terminal panes",
    scope: "terminal",
    mac: "⌘← → ↑ ↓",
    other: "Ctrl+← → ↑ ↓",
    chords: ["mod+arrowleft", "mod+arrowright", "mod+arrowup", "mod+arrowdown"],
  },
  {
    id: "term-font-increase",
    description: "Increase terminal font size",
    scope: "terminal",
    mac: "⌘+",
    other: "Ctrl++",
    chords: ["mod+="],
  },
  {
    id: "term-font-decrease",
    description: "Decrease terminal font size",
    scope: "terminal",
    mac: "⌘−",
    other: "Ctrl+−",
    chords: ["mod+-"],
  },
  {
    id: "term-font-reset",
    description: "Reset terminal font size",
    scope: "terminal",
    mac: "⌘0",
    other: "Ctrl+0",
    chords: ["mod+0"],
  },

  /* ---- editor (handled by the file editor) ---- */
  {
    id: "file-save",
    description: "Save the open file (in the file editor)",
    scope: "editor",
    mac: "⌘S",
    other: "Ctrl+S",
    chords: ["mod+s"],
  },
];

/** Scope headings shown in the shortcuts dialog, in display order. */
export const SHORTCUT_SCOPE_LABELS: Record<ShortcutScope, string> = {
  global: "General",
  "go-to": "Go to",
  layers: "Dialogs & menus",
  terminal: "Terminal",
  editor: "Editor",
};

/** True on Apple platforms, where shortcuts are shown with ⌘ instead of Ctrl. */
export const IS_MAC =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

/** The keys to show for a registered shortcut on this platform. */
export function shortcutKeys(id: string, mac: boolean = IS_MAC): string {
  const entry = SHORTCUTS.find((s) => s.id === id);
  if (!entry) return "";
  return mac ? entry.mac : entry.other;
}

export function shortcutsByScope(scope: ShortcutScope): ShortcutEntry[] {
  return SHORTCUTS.filter((s) => s.scope === scope);
}

/** Find an entry by normalised chord within a scope (default: global). */
export function findShortcutByChord(
  chord: string,
  scope: ShortcutScope = "global",
): ShortcutEntry | undefined {
  return SHORTCUTS.find((s) => s.scope === scope && s.chords.includes(chord));
}

/** Find a go-to entry for a completed "g>X" chord. */
export function findGoToShortcut(letter: string): ShortcutEntry | undefined {
  return findShortcutByChord(`g>${letter.toLowerCase()}`, "go-to");
}

/* ------------------------------------------------------------------ */
/* Typing guard                                                        */
/* ------------------------------------------------------------------ */

export interface EventTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
}

/**
 * True when keyboard focus is somewhere that owns plain keys: a form
 * field, a contentEditable surface, CodeMirror, or the terminal.
 * Single-key shortcuts (?, g-chords) must never fire from here.
 */
export function isTypingTarget(target: EventTargetLike | null): boolean {
  if (!target) return false;
  const tag = (target.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  if (typeof target.closest === "function") {
    return Boolean(target.closest(".cm-editor, .xterm"));
  }
  return false;
}

/** True when the target is inside the terminal (xterm owns all its keys). */
export function isTerminalTarget(target: EventTargetLike | null): boolean {
  if (!target || typeof target.closest !== "function") return false;
  return Boolean(target.closest(".xterm"));
}

/* ------------------------------------------------------------------ */
/* Chord building (used by the AppShell handler; pure for tests)       */
/* ------------------------------------------------------------------ */

export interface KeyEventLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

/**
 * Normalise a keyboard event to a registry chord, or null when the event
 * carries no actionable shortcut (bare modifier presses, F-keys, …).
 */
export function chordFromEvent(event: KeyEventLike): string | null {
  const key = event.key;
  if (key === "Control" || key === "Shift" || key === "Alt" || key === "Meta") {
    return null;
  }
  if (key === "?") return "?";
  if (key === "Escape") return "escape";
  const mod = Boolean(event.ctrlKey || event.metaKey);
  if (!mod) {
    if (key.length === 1 && !event.altKey) return key.toLowerCase();
    return null;
  }
  const lower = key.length === 1 ? key.toLowerCase() : key.toLowerCase();
  const shift = Boolean(event.shiftKey) && key.length === 1 && /[a-z]/i.test(key);
  return shift ? `mod+shift+${lower}` : `mod+${lower}`;
}

/** How long a leading "g" waits for its second key. */
export const GO_CHORD_TIMEOUT_MS = 1000;
