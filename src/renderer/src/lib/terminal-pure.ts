/**
 * Pure helpers for the terminal workspace: ack batching, split-layout tree
 * operations, sticky-modifier sequence building, title de-duplication and
 * font-size clamping. No xterm, DOM or IPC dependencies — unit-tested.
 */

/* -------------------------------------------------------------------------- */
/* IDs                                                                        */
/* -------------------------------------------------------------------------- */

let idSeq = 0;

export function newTerminalId(prefix: string): string {
  idSeq += 1;
  const rand =
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${idSeq}`;
  return `${prefix}-${rand}`;
}

/* -------------------------------------------------------------------------- */
/* Ack batching                                                               */
/* -------------------------------------------------------------------------- */

export interface AckBatcherOptions {
  /** Flush when accumulated bytes reach this many. Default 256 KiB. */
  maxBytes?: number;
  /** Flush at most this long after the first unacked byte. Default 50 ms. */
  intervalMs?: number;
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
}

/**
 * Batches flow-control acks: `add(bytesProcessed)` is called after xterm has
 * consumed a chunk; the batcher flushes via `onFlush` either when the byte
 * threshold is reached or when the interval timer fires.
 */
export class AckBatcher {
  private pendingBytes = 0;
  private timer: unknown = null;
  private disposed = false;
  private readonly onFlush: (bytes: number) => void;
  private readonly maxBytes: number;
  private readonly intervalMs: number;
  private readonly schedule: (fn: () => void, ms: number) => unknown;
  private readonly cancel: (handle: unknown) => void;

  constructor(onFlush: (bytes: number) => void, options: AckBatcherOptions = {}) {
    this.onFlush = onFlush;
    this.maxBytes = options.maxBytes ?? 256 * 1024;
    this.intervalMs = options.intervalMs ?? 50;
    this.schedule = options.setTimeoutFn ?? ((fn, ms) => window.setTimeout(fn, ms));
    this.cancel =
      options.clearTimeoutFn ?? ((handle) => window.clearTimeout(handle as number));
  }

  get pending(): number {
    return this.pendingBytes;
  }

  add(bytes: number): void {
    if (this.disposed || !Number.isFinite(bytes) || bytes <= 0) return;
    this.pendingBytes += Math.floor(bytes);
    if (this.pendingBytes >= this.maxBytes) {
      this.flush();
      return;
    }
    if (this.timer === null) {
      this.timer = this.schedule(() => {
        this.timer = null;
        this.flush();
      }, this.intervalMs);
    }
  }

  flush(): void {
    if (this.timer !== null) {
      this.cancel(this.timer);
      this.timer = null;
    }
    if (this.pendingBytes > 0) {
      const bytes = this.pendingBytes;
      this.pendingBytes = 0;
      this.onFlush(bytes);
    }
  }

  /** Cancel timers without flushing (session ended; backend ignores acks). */
  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) {
      this.cancel(this.timer);
      this.timer = null;
    }
    this.pendingBytes = 0;
  }
}

/* -------------------------------------------------------------------------- */
/* Layout tree                                                                */
/* -------------------------------------------------------------------------- */

export type LayoutDirection = "row" | "col";
export type FocusDirection = "left" | "right" | "up" | "down";

export type LayoutNode =
  | { type: "leaf"; paneId: string }
  | {
      type: "split";
      id: string;
      direction: LayoutDirection;
      /** 0..1 fraction given to `first`. */
      ratio: number;
      first: LayoutNode;
      second: LayoutNode;
    };

export function createLeaf(paneId: string): LayoutNode {
  return { type: "leaf", paneId };
}

export function createSplit(
  direction: LayoutDirection,
  first: LayoutNode,
  second: LayoutNode,
  ratio = 0.5,
): LayoutNode {
  return { type: "split", id: newTerminalId("split"), direction, ratio, first, second };
}

export function collectPaneIds(node: LayoutNode, out: string[] = []): string[] {
  if (node.type === "leaf") out.push(node.paneId);
  else {
    collectPaneIds(node.first, out);
    collectPaneIds(node.second, out);
  }
  return out;
}

export function firstPaneId(node: LayoutNode): string {
  return node.type === "leaf" ? node.paneId : firstPaneId(node.first);
}

export function hasPane(node: LayoutNode, paneId: string): boolean {
  return collectPaneIds(node).includes(paneId);
}

/** Replace the leaf for `paneId` with `replacement`. Returns a new tree. */
export function replacePane(
  node: LayoutNode,
  paneId: string,
  replacement: LayoutNode,
): LayoutNode {
  if (node.type === "leaf") return node.paneId === paneId ? replacement : node;
  return {
    ...node,
    first: replacePane(node.first, paneId, replacement),
    second: replacePane(node.second, paneId, replacement),
  };
}

/**
 * Split `paneId`: the existing leaf stays first, `newPaneId` becomes second.
 * `direction` "row" = side by side (new pane right), "col" = stacked (below).
 */
export function splitLayoutPane(
  node: LayoutNode,
  paneId: string,
  direction: LayoutDirection,
  newPaneId: string,
): LayoutNode {
  return replacePane(
    node,
    paneId,
    createSplit(direction, createLeaf(paneId), createLeaf(newPaneId)),
  );
}

/**
 * Remove a pane, collapsing its parent split into the sibling subtree.
 * Returns null when the removed pane was the only leaf.
 */
export function removePaneFromLayout(
  node: LayoutNode,
  paneId: string,
): LayoutNode | null {
  if (node.type === "leaf") return node.paneId === paneId ? null : node;
  if (node.first.type === "leaf" && node.first.paneId === paneId) return node.second;
  if (node.second.type === "leaf" && node.second.paneId === paneId) return node.first;
  const first = removePaneFromLayout(node.first, paneId);
  if (first === null) return node.second;
  const second = removePaneFromLayout(node.second, paneId);
  if (second === null) return node.first;
  return { ...node, first, second };
}

export function clampRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return 0.5;
  return Math.min(0.85, Math.max(0.15, ratio));
}

/** Set the ratio of the split with `splitId`. Returns a new tree. */
export function setSplitRatio(
  node: LayoutNode,
  splitId: string,
  ratio: number,
): LayoutNode {
  if (node.type === "leaf") return node;
  if (node.id === splitId) return { ...node, ratio: clampRatio(ratio) };
  return {
    ...node,
    first: setSplitRatio(node.first, splitId, ratio),
    second: setSplitRatio(node.second, splitId, ratio),
  };
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function layoutRects(node: LayoutNode, rect: Rect, out: Map<string, Rect>): void {
  if (node.type === "leaf") {
    out.set(node.paneId, rect);
    return;
  }
  if (node.direction === "row") {
    const w1 = rect.w * node.ratio;
    layoutRects(node.first, { ...rect, w: w1 }, out);
    layoutRects(
      node.second,
      { x: rect.x + w1, y: rect.y, w: rect.w - w1, h: rect.h },
      out,
    );
  } else {
    const h1 = rect.h * node.ratio;
    layoutRects(node.first, { ...rect, h: h1 }, out);
    layoutRects(
      node.second,
      { x: rect.x, y: rect.y + h1, w: rect.w, h: rect.h - h1 },
      out,
    );
  }
}

/**
 * Find the pane neighbouring `fromPaneId` in `direction` by geometry:
 * candidates strictly on that side, overlapping on the cross axis, nearest
 * edge wins; ties break on greatest overlap then reading order.
 */
export function neighborPaneId(
  node: LayoutNode,
  fromPaneId: string,
  direction: FocusDirection,
): string | null {
  const rects = new Map<string, Rect>();
  layoutRects(node, { x: 0, y: 0, w: 1, h: 1 }, rects);
  const from = rects.get(fromPaneId);
  if (!from) return null;
  let best: { id: string; gap: number; overlap: number; order: number } | null = null;
  let order = 0;
  for (const paneId of collectPaneIds(node)) {
    const r = rects.get(paneId);
    order += 1;
    if (!r || paneId === fromPaneId) continue;
    let gap: number;
    let overlap: number;
    switch (direction) {
      case "right":
        gap = r.x - (from.x + from.w);
        overlap = Math.min(from.y + from.h, r.y + r.h) - Math.max(from.y, r.y);
        break;
      case "left":
        gap = from.x - (r.x + r.w);
        overlap = Math.min(from.y + from.h, r.y + r.h) - Math.max(from.y, r.y);
        break;
      case "down":
        gap = r.y - (from.y + from.h);
        overlap = Math.min(from.x + from.w, r.x + r.w) - Math.max(from.x, r.x);
        break;
      case "up":
        gap = from.y - (r.y + r.h);
        overlap = Math.min(from.x + from.w, r.x + r.w) - Math.max(from.x, r.x);
        break;
    }
    if (gap < -0.001 || overlap <= 0) continue;
    const candidate = { id: paneId, gap, overlap, order };
    if (
      best === null ||
      candidate.gap < best.gap - 0.001 ||
      (Math.abs(candidate.gap - best.gap) <= 0.001 &&
        (candidate.overlap > best.overlap ||
          (candidate.overlap === best.overlap && candidate.order < best.order)))
    ) {
      best = candidate;
    }
  }
  return best?.id ?? null;
}

/**
 * After removing `removedPaneId`, choose a sensible focus target: the pane
 * that was next to it in reading order, else the previous one, else first.
 */
export function focusAfterRemoval(
  before: LayoutNode,
  removedPaneId: string,
): string | null {
  const after = removePaneFromLayout(before, removedPaneId);
  if (after === null) return null;
  const beforeIds = collectPaneIds(before);
  const idx = beforeIds.indexOf(removedPaneId);
  for (let i = idx + 1; i < beforeIds.length; i++) {
    const id = beforeIds[i]!;
    if (hasPane(after, id)) return id;
  }
  for (let i = idx - 1; i >= 0; i--) {
    const id = beforeIds[i]!;
    if (hasPane(after, id)) return id;
  }
  return firstPaneId(after);
}

/* -------------------------------------------------------------------------- */
/* Titles                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * De-duplicate a session title against existing titles: first session keeps
 * the bare server name, later ones get a `(2)`, `(3)`, … counter.
 */
export function dedupeTitle(
  serverName: string,
  existingTitles: readonly string[],
): string {
  const base = serverName.trim() || "Terminal";
  if (!existingTitles.includes(base)) return base;
  let n = 2;
  while (existingTitles.includes(`${base} (${n})`)) n += 1;
  return `${base} (${n})`;
}

/* -------------------------------------------------------------------------- */
/* Sticky modifiers & quick-key sequences                                     */
/* -------------------------------------------------------------------------- */

export interface StickyModifiers {
  ctrl: boolean;
  alt: boolean;
}

export const NO_STICKY: StickyModifiers = { ctrl: false, alt: false };

/**
 * Terminal control code for Ctrl+char: letters map to 0x01–0x1A, `@[\]^_`
 * map to 0x00–0x1F, space is NUL-ish 0x00 (Ctrl+Space), `?` is DEL 0x7F.
 * Returns undefined for characters Ctrl does not meaningfully combine with.
 */
export function controlCodeForChar(char: string): string | undefined {
  if (char.length !== 1) return undefined;
  const code = char.toUpperCase().charCodeAt(0);
  if (code >= 64 && code <= 95) return String.fromCharCode(code - 64);
  if (char === " ") return "\x00";
  if (char === "?") return "\x7f";
  return undefined;
}

/**
 * Build the byte sequence to send for `data` (typed input or a quick-key
 * sequence) under sticky modifiers.
 *
 * - Alt prefixes ESC (Meta) to whatever follows.
 * - Ctrl transforms a single printable character into its control code;
 *   single control characters and multi-byte escape sequences pass through
 *   unchanged for Ctrl (e.g. Ctrl+↑ would need CSI modifiers we do not send).
 */
export function buildSequenceWithSticky(data: string, sticky: StickyModifiers): string {
  if (!sticky.ctrl && !sticky.alt) return data;
  let out = data;
  if (sticky.ctrl && data.length === 1) {
    const mapped = controlCodeForChar(data);
    if (mapped !== undefined) out = mapped;
  }
  if (sticky.alt) out = `\x1b${out}`;
  return out;
}

/* -------------------------------------------------------------------------- */
/* Paste / font size                                                          */
/* -------------------------------------------------------------------------- */

export function isMultilineText(text: string): boolean {
  return text.includes("\n") || text.includes("\r");
}

export function clampFontSize(size: number): number {
  if (!Number.isFinite(size)) return 14;
  return Math.min(40, Math.max(6, Math.round(size)));
}

export function adjustedFontSize(current: number, delta: number): number {
  return clampFontSize(current + delta);
}

/* -------------------------------------------------------------------------- */
/* Bracketed paste (T10b, C6-adjacent M2)                                      */
/* -------------------------------------------------------------------------- */

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

/**
 * Wrap text for a remote app that enabled bracketed paste. Any embedded
 * `ESC[201~` is stripped first so pasted content cannot terminate the paste
 * early and inject following bytes as commands (paste injection).
 */
export function wrapBracketedPaste(text: string): string {
  const cleaned = text.split(BRACKETED_PASTE_END).join("");
  return `${BRACKETED_PASTE_START}${cleaned}${BRACKETED_PASTE_END}`;
}

/* -------------------------------------------------------------------------- */
/* Custom quick keys (T10b, C6): payload decoding                              */
/* -------------------------------------------------------------------------- */

export interface CustomQuickKeyLike {
  id: string;
  label: string;
  payload: string;
  literal?: boolean;
}

const FUNCTION_KEYS: Record<string, string> = {
  f1: "\x1bOP",
  f2: "\x1bOQ",
  f3: "\x1bOR",
  f4: "\x1bOS",
  f5: "\x1b[15~",
  f6: "\x1b[17~",
  f7: "\x1b[18~",
  f8: "\x1b[19~",
  f9: "\x1b[20~",
  f10: "\x1b[21~",
  f11: "\x1b[23~",
  f12: "\x1b[24~",
};

const CSI_KEYS: Record<string, string> = {
  insert: "2",
  delete: "3",
  pageup: "5",
  pagedown: "6",
  home: "1",
  end: "4",
};

const ARROW_KEYS: Record<string, string> = {
  arrowup: "A",
  arrowdown: "B",
  arrowright: "C",
  arrowleft: "D",
};

interface ChordMods {
  ctrl: boolean;
  alt: boolean;
  meta: boolean;
  shift: boolean;
}

function modifierParam(mods: ChordMods): number {
  return (
    1 +
    (mods.shift ? 1 : 0) +
    (mods.alt ? 2 : 0) +
    (mods.ctrl ? 4 : 0) +
    (mods.meta ? 8 : 0)
  );
}

/** Sequence for a named (non-single-char) key under modifiers. */
function namedKeySequence(key: string, mods: ChordMods): string | undefined {
  const lower = key.toLowerCase();
  const param = modifierParam(mods);
  const modified = param > 1;

  if (lower in FUNCTION_KEYS) {
    const base = FUNCTION_KEYS[lower]!;
    if (!modified) return base;
    if (base.startsWith("\x1bO")) return `\x1b[1;${param}${base.slice(2)}`;
    return `${base.slice(0, -1)};${param}~`;
  }
  if (lower in ARROW_KEYS) {
    return modified
      ? `\x1b[1;${param}${ARROW_KEYS[lower]}`
      : `\x1b[${ARROW_KEYS[lower]}`;
  }
  if (lower in CSI_KEYS) {
    return modified ? `\x1b[${CSI_KEYS[lower]};${param}~` : `\x1b[${CSI_KEYS[lower]}~`;
  }
  switch (lower) {
    case "enter":
    case "return":
      return modified && mods.ctrl ? `\x1b[27;${param};13~` : "\r";
    case "tab":
      if (mods.shift && !mods.ctrl && !mods.alt && !mods.meta) return "\x1b[Z";
      return modified ? `\x1b[27;${param};9~` : "\t";
    case "escape":
    case "esc":
      return "\x1b";
    case "backspace":
      return mods.ctrl ? "\x08" : "\x7f";
    case "space":
      return mods.ctrl ? "\x00" : " ";
    default:
      return undefined;
  }
}

function chordSequence(mods: ChordMods, key: string): string | undefined {
  if (key.length > 1) return namedKeySequence(key, mods);
  let out = key;
  if (mods.ctrl) {
    const mapped = controlCodeForChar(key);
    if (mapped !== undefined) out = mapped;
  } else if (mods.shift && /[a-z]/.test(key)) {
    out = key.toUpperCase();
  }
  if (mods.alt || mods.meta) out = `\x1b${out}`;
  return out;
}

/**
 * Parse a chord such as `Ctrl+R`, `Alt+.`, `Ctrl+Alt+Delete`, `F5`.
 * Returns undefined when the payload is not a chord.
 */
export function parseKeyChord(payload: string): string | undefined {
  const trimmed = payload.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  // Bare named keys (F5, Enter, Tab, …) count as chords.
  if (lower in FUNCTION_KEYS || lower in CSI_KEYS || lower in ARROW_KEYS) {
    return namedKeySequence(trimmed, {
      ctrl: false,
      alt: false,
      meta: false,
      shift: false,
    });
  }
  if (/^(enter|return|tab|escape|esc|backspace|space)$/i.test(lower)) {
    return namedKeySequence(trimmed, {
      ctrl: false,
      alt: false,
      meta: false,
      shift: false,
    });
  }
  const mods: ChordMods = { ctrl: false, alt: false, meta: false, shift: false };
  let rest = trimmed;
  let consumed = false;
  for (;;) {
    const match = /^(ctrl|alt|meta|shift)\+/i.exec(rest);
    if (!match) break;
    const name = match[1]!.toLowerCase();
    if (name === "ctrl") mods.ctrl = true;
    else if (name === "alt") mods.alt = true;
    else if (name === "meta") mods.meta = true;
    else mods.shift = true;
    rest = rest.slice(match[0].length);
    consumed = true;
  }
  if (!consumed || rest.length === 0) return undefined;
  // `Ctrl++` means Ctrl plus the '+' key itself.
  const key = rest === "+" ? "+" : rest;
  if (
    key.length > 1 &&
    !(key.toLowerCase() in FUNCTION_KEYS) &&
    !(key.toLowerCase() in CSI_KEYS) &&
    !(key.toLowerCase() in ARROW_KEYS) &&
    !/^(enter|return|tab|escape|esc|backspace|space)$/i.test(key)
  ) {
    return undefined;
  }
  return chordSequence(mods, key);
}

/** Decode `\n` `\r` `\t` `\e` `\\` and `\xNN` escapes; unknown stays literal. */
export function decodeEscapedLiteral(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch !== "\\" || i + 1 >= text.length) {
      out += ch;
      continue;
    }
    const next = text[i + 1]!;
    if (next === "n") {
      out += "\n";
      i += 1;
    } else if (next === "r") {
      out += "\r";
      i += 1;
    } else if (next === "t") {
      out += "\t";
      i += 1;
    } else if (next === "e" || next === "E") {
      out += "\x1b";
      i += 1;
    } else if (next === "\\") {
      out += "\\";
      i += 1;
    } else if (next === "x") {
      const hex = text.slice(i + 2, i + 4);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        out += String.fromCharCode(Number.parseInt(hex, 16));
        i += 3;
      } else {
        out += ch;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Resolve a custom quick-key payload to the exact bytes to send: literal
 * keys verbatim, chords to their sequences, anything else as escaped text.
 */
export function decodeQuickKeyPayload(payload: string, literal = false): string {
  if (literal) return payload;
  const chord = parseKeyChord(payload);
  if (chord !== undefined) return chord;
  return decodeEscapedLiteral(payload);
}

export function decodeCustomQuickKey(key: CustomQuickKeyLike): string {
  return decodeQuickKeyPayload(key.payload, key.literal ?? false);
}

/** Move a quick key up (−1) or down (+1); returns a new array. */
export function moveQuickKey<T extends { id: string }>(
  keys: readonly T[],
  id: string,
  direction: -1 | 1,
): T[] {
  const idx = keys.findIndex((k) => k.id === id);
  if (idx < 0) return [...keys];
  const target = idx + direction;
  if (target < 0 || target >= keys.length) return [...keys];
  const next = [...keys];
  const [item] = next.splice(idx, 1);
  next.splice(target, 0, item!);
  return next;
}

/* -------------------------------------------------------------------------- */
/* Re-attach sequencing (T10b M1)                                              */
/* -------------------------------------------------------------------------- */

export interface SeqChunk {
  /** Stream byte offset where this chunk starts. */
  seq: number;
  data: Uint8Array;
  /** True for a replay snapshot from `terminal.attach`. */
  replay?: boolean;
}

/**
 * Trim a chunk against the next expected stream offset. Returns the bytes
 * still to write and the new expected offset, or null when the chunk is
 * fully duplicated. A replay chunk may start ahead of `expected` (bytes
 * before the retained window were already seen by the previous renderer);
 * the gap is jumped.
 */
export function trimChunkToSeq(
  expected: number,
  chunk: SeqChunk,
): { data: Uint8Array; nextExpected: number; skippedBytes: number } | null {
  let start = expected;
  if (chunk.replay && chunk.seq > start) start = chunk.seq;
  const end = chunk.seq + chunk.data.byteLength;
  if (end <= start) return null;
  const offset = Math.max(0, start - chunk.seq);
  return {
    data: offset === 0 ? chunk.data : chunk.data.subarray(offset),
    nextExpected: end,
    // Bytes before `start` that this chunk does not cover (a truncated
    // replay window, or the already-written prefix of a straddler).
    skippedBytes: offset,
  };
}

/* -------------------------------------------------------------------------- */
/* OSC notifications (T10b, C14): parsing, sanitising, rate limiting           */
/* -------------------------------------------------------------------------- */

export const OSC_TEXT_MAX_CHARS = 200;

export interface OscNotification {
  title: string;
  body?: string;
}

/** Strip control characters (C0, DEL, C1) and cap length. */
export function sanitizeOscText(text: string, max = OSC_TEXT_MAX_CHARS): string {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) continue;
    out += ch;
  }
  return out.trim().slice(0, max);
}

/** OSC 9: `ESC ] 9 ; <text> BEL` — the handler param is the text itself. */
export function parseOsc9(params: string): OscNotification | null {
  const title = sanitizeOscText(params);
  return title ? { title } : null;
}

/** OSC 777: `ESC ] 777 ; notify ; <title> ; <body>` (body may contain ';'). */
export function parseOsc777(params: string): OscNotification | null {
  const parts = params.split(";");
  if (parts[0] !== "notify") return null;
  const title = sanitizeOscText(parts[1] ?? "");
  if (!title) return null;
  const body = sanitizeOscText(parts.slice(2).join(";"));
  return body ? { title, body } : { title };
}

/** Per-pane rate limiter: at most one notification per interval. */
export class OscRateLimiter {
  private readonly lastByKey = new Map<string, number>();
  private readonly intervalMs: number;
  private readonly now: () => number;

  constructor(intervalMs = 1000, now: () => number = () => Date.now()) {
    this.intervalMs = intervalMs;
    this.now = now;
  }

  /** True when a notification for `key` may proceed now. */
  tryAcquire(key: string): boolean {
    const t = this.now();
    const last = this.lastByKey.get(key);
    if (last !== undefined && t - last < this.intervalMs) return false;
    this.lastByKey.set(key, t);
    return true;
  }

  clear(key?: string): void {
    if (key === undefined) this.lastByKey.clear();
    else this.lastByKey.delete(key);
  }
}
