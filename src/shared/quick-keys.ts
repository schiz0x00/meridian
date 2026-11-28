import type { QuickKey } from "./types";

/** Default quick-key bar definitions. Sequences are raw bytes sent to the PTY. */
export const DEFAULT_QUICK_KEYS: readonly QuickKey[] = [
  {
    id: "esc",
    label: "Esc",
    sequence: "\x1b",
    group: "common",
    description: "Escape",
  },
  {
    id: "tab",
    label: "Tab",
    sequence: "\t",
    group: "common",
    description: "Tab",
  },
  {
    id: "ctrl-c",
    label: "Ctrl C",
    sequence: "\x03",
    group: "control",
    description: "Interrupt",
  },
  {
    id: "ctrl-d",
    label: "Ctrl D",
    sequence: "\x04",
    group: "control",
    description: "EOF",
  },
  {
    id: "ctrl-z",
    label: "Ctrl Z",
    sequence: "\x1a",
    group: "control",
    description: "Suspend",
  },
  {
    id: "ctrl-l",
    label: "Ctrl L",
    sequence: "\x0c",
    group: "control",
    description: "Clear",
  },
  {
    id: "ctrl-r",
    label: "Ctrl R",
    sequence: "\x12",
    group: "control",
    description: "Search",
  },
  {
    id: "ctrl-u",
    label: "Ctrl U",
    sequence: "\x15",
    group: "control",
    description: "Clear line",
  },
  {
    id: "ctrl-w",
    label: "Ctrl W",
    sequence: "\x17",
    group: "control",
    description: "Delete word",
  },
  {
    id: "up",
    label: "↑",
    sequence: "\x1b[A",
    group: "navigation",
    description: "Arrow up",
  },
  {
    id: "down",
    label: "↓",
    sequence: "\x1b[B",
    group: "navigation",
    description: "Arrow down",
  },
  {
    id: "right",
    label: "→",
    sequence: "\x1b[C",
    group: "navigation",
    description: "Arrow right",
  },
  {
    id: "left",
    label: "←",
    sequence: "\x1b[D",
    group: "navigation",
    description: "Arrow left",
  },
  {
    id: "home",
    label: "Home",
    sequence: "\x1b[H",
    group: "navigation",
    description: "Home",
  },
  {
    id: "end",
    label: "End",
    sequence: "\x1b[F",
    group: "navigation",
    description: "End",
  },
  {
    id: "pgup",
    label: "PgUp",
    sequence: "\x1b[5~",
    group: "navigation",
    description: "Page up",
  },
  {
    id: "pgdn",
    label: "PgDn",
    sequence: "\x1b[6~",
    group: "navigation",
    description: "Page down",
  },
  {
    id: "f1",
    label: "F1",
    sequence: "\x1bOP",
    group: "function",
    description: "Function 1",
  },
  {
    id: "f2",
    label: "F2",
    sequence: "\x1bOQ",
    group: "function",
    description: "Function 2",
  },
  {
    id: "f3",
    label: "F3",
    sequence: "\x1bOR",
    group: "function",
    description: "Function 3",
  },
  {
    id: "f4",
    label: "F4",
    sequence: "\x1bOS",
    group: "function",
    description: "Function 4",
  },
  {
    id: "f5",
    label: "F5",
    sequence: "\x1b[15~",
    group: "function",
    description: "Function 5",
  },
  {
    id: "f6",
    label: "F6",
    sequence: "\x1b[17~",
    group: "function",
    description: "Function 6",
  },
] as const;

const QUICK_KEY_INDEX = new Map(DEFAULT_QUICK_KEYS.map((key) => [key.id, key]));

export function getQuickKey(id: string): QuickKey | undefined {
  return QUICK_KEY_INDEX.get(id);
}

export function quickKeysByGroup(group: QuickKey["group"]): QuickKey[] {
  return DEFAULT_QUICK_KEYS.filter((key) => key.group === group);
}
