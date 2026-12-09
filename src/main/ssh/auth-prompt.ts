import { randomUUID } from "node:crypto";
import { MeridianError } from "../../shared/ipc";
import type { MeridianEvent } from "../../shared/ipc";
import type { AuthPromptPrompt } from "../../shared/types";

/* -------------------------------------------------------------------------- */
/* Pure helpers (unit-tested): sanitising + password-prompt classification     */
/* -------------------------------------------------------------------------- */

export const MAX_AUTH_PROMPTS = 8;
export const MAX_PROMPT_TEXT_CHARS = 256;
export const MAX_INSTRUCTIONS_CHARS = 1024;
export const DEFAULT_AUTH_PROMPT_TIMEOUT_MS = 120_000;

/** Marker phrase in AUTH_FAILED messages for "needs interactive sign-in". */
export const NEEDS_SIGN_IN_MARKER = "needs interactive sign-in";

/**
 * Whole ANSI/VT escape sequences: CSI (`ESC [ … final`), OSC
 * (`ESC ] … BEL` or `ESC ] … ESC \`), other `ESC …` forms (intermediate
 * bytes 0x20–0x2F then a final byte, covering two-byte `ESC x` too), and a
 * lone trailing ESC. Stripped before control characters so sequence bodies
 * (e.g. `[31m`) never survive into the rendered text.
 */
// Built from a string so the source carries no literal control characters
// (the no-control-regex lint rule rejects /\x1b/ style literals).
const ESCAPE_SEQUENCE_RE = new RegExp(
  "\\u001b\\[[0-?]*[ -/]*[@-~]|\\u001b\\[[0-?]*[ -/]*|" +
    "\\u001b\\][^\\u0007\\u001b]*(?:\\u0007|\\u001b\\\\)|\\u001b\\][^\\u0007\\u001b]*|" +
    "\\u001b[ -/]+[@-~]|\\u001b[@-~]|\\u001b",
  "g",
);

/** Bidirectional overrides/isolates: a server must not reorder prompt text. */
const BIDI_CONTROL_RE = /[‪-‮⁦-⁩]/g;

/**
 * Strip escape sequences, bidirectional override/isolate characters and
 * remaining control characters (keeping tab/newline where allowed), then cap
 * the length. Prompt/instruction/name text comes from an untrusted server
 * and is shown as plain text in the renderer.
 */
export function sanitizePromptText(
  value: string,
  maxChars: number,
  options: { keepNewlines?: boolean } = {},
): string {
  const stripped = value.replace(ESCAPE_SEQUENCE_RE, "").replace(BIDI_CONTROL_RE, "");
  let out = "";
  for (const ch of stripped) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      if (
        ch === "\t" ||
        (options.keepNewlines === true && (ch === "\n" || ch === "\r"))
      ) {
        if (ch === "\r") continue;
        out += ch;
      }
      continue;
    }
    // C1 controls and other Cc unicode characters.
    if (/\p{Cc}/u.test(ch)) continue;
    out += ch;
  }
  return out.slice(0, maxChars);
}

export function sanitizeAuthPrompts(
  prompts: readonly { text: string; echo: boolean }[],
): AuthPromptPrompt[] {
  return prompts.slice(0, MAX_AUTH_PROMPTS).map((p) => ({
    text: sanitizePromptText(p.text, MAX_PROMPT_TEXT_CHARS),
    echo: p.echo,
  }));
}

/**
 * Short, tested list of prompt shapes that ask for the account password.
 * Case-insensitive. Anything else (verification codes, OTPs, …) is NOT a
 * password prompt and must go to the user.
 */
const PASSWORD_PROMPT_PATTERNS: readonly RegExp[] = [
  /^password\s*:?\s*$/i,
  /^password for .+:\s*$/i,
  /^enter password\s*:?\s*$/i,
  /^\(.+\)\s*password\s*:?\s*$/i,
  /^.+ password\s*:\s*$/i,
];

export function isPasswordPrompt(text: string): boolean {
  const cleaned = sanitizePromptText(text, MAX_PROMPT_TEXT_CHARS).trim();
  return PASSWORD_PROMPT_PATTERNS.some((re) => re.test(cleaned));
}

/* -------------------------------------------------------------------------- */
/* Broker: one prompt shown at a time per server; others queue their turn.     */
/* Answers are held only in memory until used and are never logged.            */
/* -------------------------------------------------------------------------- */

export interface AuthPromptBrokerDeps {
  emit: (event: MeridianEvent) => void;
  isLocked?: () => boolean;
  timeoutMs?: number;
}

export interface AuthPromptAskInput {
  serverId: string;
  serverName: string;
  username: string;
  host: string;
  name?: string;
  instructions?: string;
  prompts: readonly { text: string; echo: boolean }[];
  interactive: boolean;
}

interface PendingPrompt {
  requestId: string;
  serverId: string;
  payload: {
    requestId: string;
    serverId: string;
    serverName: string;
    username: string;
    host: string;
    name?: string;
    instructions?: string;
    prompts: AuthPromptPrompt[];
    timeoutMs: number;
    expiresAt: number;
  };
  resolve: (answers: string[]) => void;
  reject: (error: MeridianError) => void;
  timer: NodeJS.Timeout | null;
  settled: boolean;
}

interface ServerQueue {
  active: PendingPrompt | null;
  queue: PendingPrompt[];
}

export class AuthPromptBroker {
  private readonly emit: (event: MeridianEvent) => void;
  private readonly isLocked: () => boolean;
  private readonly timeoutMs: number;
  private readonly byServer = new Map<string, ServerQueue>();
  private readonly byRequest = new Map<string, PendingPrompt>();
  private closed = false;

  constructor(deps: AuthPromptBrokerDeps) {
    this.emit = deps.emit;
    this.isLocked = deps.isLocked ?? (() => false);
    const t = deps.timeoutMs;
    this.timeoutMs =
      t !== undefined && Number.isFinite(t) && t > 0
        ? Math.floor(t)
        : DEFAULT_AUTH_PROMPT_TIMEOUT_MS;
  }

  get promptTimeoutMs(): number {
    return this.timeoutMs;
  }

  /** Number of prompts currently shown or queued (diagnostics/tests). */
  pendingCount(): number {
    return this.byRequest.size;
  }

  needsSignInError(serverName: string): MeridianError {
    return new MeridianError(
      "AUTH_FAILED",
      `Authentication for ${serverName} ${NEEDS_SIGN_IN_MARKER}: the server asked a question that must be answered interactively. Open a terminal, files or use Sign in.`,
    );
  }

  /**
   * Ask the user (via the renderer) for answers to `prompts`.
   * Rejects with AUTH_FAILED when non-interactive, locked, cancelled or timed
   * out. Resolves with the answers in order.
   */
  async ask(input: AuthPromptAskInput): Promise<string[]> {
    if (!input.interactive) {
      throw this.needsSignInError(input.serverName);
    }
    if (this.closed) {
      throw new MeridianError(
        "AUTH_FAILED",
        `Authentication prompt was not answered for ${input.serverName}: sign-in is unavailable.`,
      );
    }
    if (this.isLocked()) {
      throw new MeridianError(
        "AUTH_FAILED",
        `Authentication prompt was not answered for ${input.serverName}: the app is locked.`,
      );
    }
    const prompts = sanitizeAuthPrompts(input.prompts);
    const nameRaw =
      input.name !== undefined
        ? sanitizePromptText(input.name, MAX_PROMPT_TEXT_CHARS)
        : "";
    const instructionsRaw =
      input.instructions !== undefined
        ? sanitizePromptText(input.instructions, MAX_INSTRUCTIONS_CHARS, {
            keepNewlines: true,
          })
        : "";
    const requestId = randomUUID();
    const payload: PendingPrompt["payload"] = {
      requestId,
      serverId: input.serverId,
      serverName: input.serverName,
      username: input.username,
      host: input.host,
      prompts,
      timeoutMs: this.timeoutMs,
      // Provisional until shown; updated when the prompt becomes active.
      expiresAt: Date.now() + this.timeoutMs,
      ...(nameRaw.trim() ? { name: nameRaw } : {}),
      ...(instructionsRaw.trim() ? { instructions: instructionsRaw } : {}),
    };
    return new Promise<string[]>((resolve, reject) => {
      const pending: PendingPrompt = {
        requestId,
        serverId: input.serverId,
        payload,
        resolve,
        reject,
        timer: null,
        settled: false,
      };
      this.byRequest.set(requestId, pending);
      let q = this.byServer.get(input.serverId);
      if (!q) {
        q = { active: null, queue: [] };
        this.byServer.set(input.serverId, q);
      }
      if (q.active === null) {
        q.active = pending;
        this.show(pending);
      } else {
        q.queue.push(pending);
      }
    });
  }

  private show(pending: PendingPrompt): void {
    // Recheck lock at show time: a prompt queued while unlocked must not be
    // delivered after the app locks.
    if (this.isLocked()) {
      this.settle(
        pending,
        undefined,
        new MeridianError(
          "AUTH_FAILED",
          `Authentication prompt was not answered for ${pending.payload.serverName}: the app is locked.`,
        ),
      );
      return;
    }
    pending.payload.expiresAt = Date.now() + this.timeoutMs;
    pending.timer = setTimeout(() => {
      this.settle(
        pending,
        undefined,
        new MeridianError(
          "AUTH_FAILED",
          `Authentication prompt was not answered for ${pending.payload.serverName} within ${Math.round(this.timeoutMs / 1000)} seconds.`,
        ),
      );
    }, this.timeoutMs);
    pending.timer.unref?.();
    try {
      this.emit({ type: "auth:prompt", ...pending.payload });
    } catch {
      // A broken listener must not strand the connecting attempt; the
      // timeout above still bounds it.
    }
  }

  private settle(
    pending: PendingPrompt,
    answers: string[] | undefined,
    error: MeridianError | undefined,
  ): void {
    if (pending.settled) return;
    pending.settled = true;
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    this.byRequest.delete(pending.requestId);
    const q = this.byServer.get(pending.serverId);
    if (q) {
      if (q.active === pending) {
        q.active = null;
        const next = q.queue.shift();
        if (next) {
          q.active = next;
          // Notify the renderer this one is done before showing the next.
          this.emitDone(pending.requestId);
          this.show(next);
          if (answers !== undefined) pending.resolve(answers);
          else
            pending.reject(
              error ??
                new MeridianError(
                  "AUTH_FAILED",
                  "Authentication prompt was not answered",
                ),
            );
          return;
        }
      } else {
        const idx = q.queue.indexOf(pending);
        if (idx >= 0) q.queue.splice(idx, 1);
      }
      if (q.active === null && q.queue.length === 0)
        this.byServer.delete(pending.serverId);
    }
    this.emitDone(pending.requestId);
    if (answers !== undefined) pending.resolve(answers);
    else
      pending.reject(
        error ??
          new MeridianError("AUTH_FAILED", "Authentication prompt was not answered"),
      );
  }

  private emitDone(requestId: string): void {
    try {
      this.emit({ type: "auth:done", requestId });
    } catch {
      // best effort
    }
  }

  /** Renderer answered. Throws NOT_FOUND for unknown/already-settled ids. */
  respond(requestId: string, answers: readonly string[]): void {
    const pending = this.byRequest.get(requestId);
    if (!pending || pending.settled) {
      throw new MeridianError(
        "NOT_FOUND",
        "Authentication prompt was not found or already resolved",
      );
    }
    if (pending.payload.prompts.length !== answers.length) {
      // Keep the prompt pending so the user can correct and resubmit.
      throw new MeridianError("VALIDATION", "Answers must match the number of prompts");
    }
    this.settle(pending, [...answers], undefined);
  }

  /** Renderer cancelled. Fails only that attempt. */
  cancel(requestId: string): void {
    const pending = this.byRequest.get(requestId);
    if (!pending || pending.settled) {
      throw new MeridianError(
        "NOT_FOUND",
        "Authentication prompt was not found or already resolved",
      );
    }
    this.settle(
      pending,
      undefined,
      new MeridianError(
        "AUTH_FAILED",
        `Authentication prompt was not answered for ${pending.payload.serverName}: cancelled by the user.`,
      ),
    );
  }

  shutdown(): void {
    this.closed = true;
    for (const pending of [...this.byRequest.values()]) {
      this.settle(
        pending,
        undefined,
        new MeridianError(
          "AUTH_FAILED",
          "Authentication prompt was not answered: sign-in was interrupted.",
        ),
      );
    }
  }
}
