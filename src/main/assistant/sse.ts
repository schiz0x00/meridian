import { MeridianError } from "../../shared/ipc";

/* -------------------------------------------------------------------------- */
/* Assistant (T8a) — incremental Server-Sent Events parser                     */
/*                                                                             */
/* Pure and synchronous: feed arbitrary byte/string chunks (split anywhere,    */
/* including inside a multi-byte UTF-8 character or a CRLF pair), collect     */
/* completed events, then call `flush()` at end of stream to dispatch a       */
/* trailing event that lacks its terminating blank line.                       */
/* -------------------------------------------------------------------------- */

export const SSE_MAX_EVENT_BYTES = 1024 * 1024;

export interface SseEvent {
  /** Value of the `event:` field, if present. */
  event?: string;
  /** Concatenated `data:` payload (lines joined with "\n"). */
  data: string;
}

export class SseParser {
  private readonly decoder = new TextDecoder("utf-8");
  private buffer = "";
  private dataLines: string[] = [];
  private eventName: string | undefined;
  private eventBytes = 0;
  private ended = false;

  /** Feed a chunk; returns events completed by a blank line in it. */
  push(chunk: Uint8Array | string): SseEvent[] {
    if (this.ended) throw new MeridianError("VALIDATION", "SSE parser already flushed");
    const text =
      typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    this.buffer += text;
    const events: SseEvent[] = [];
    for (;;) {
      const line = this.takeLine();
      if (line === null) break;
      const event = this.consumeLine(line);
      if (event !== null) events.push(event);
    }
    return events;
  }

  /** End of stream: dispatch any pending event without a trailing blank line. */
  flush(): SseEvent[] {
    if (this.ended) return [];
    this.ended = true;
    this.buffer += this.decoder.decode();
    const events: SseEvent[] = [];
    // A final line without a terminator is still a line.
    if (this.buffer.length > 0) {
      let line = this.buffer;
      this.buffer = "";
      if (line.endsWith("\r")) line = line.slice(0, -1);
      const event = this.consumeLine(line);
      if (event !== null) events.push(event);
    }
    const pending = this.dispatch();
    if (pending !== null) events.push(pending);
    return events;
  }

  /** Take one complete line (LF or CRLF terminated); null if none is buffered. */
  private takeLine(): string | null {
    const idx = this.buffer.indexOf("\n");
    if (idx === -1) {
      // Guard the cap even before a line completes.
      this.assertSize(this.buffer.length);
      return null;
    }
    let line = this.buffer.slice(0, idx);
    this.buffer = this.buffer.slice(idx + 1);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    return line;
  }

  private assertSize(extra: number): void {
    if (this.eventBytes + extra > SSE_MAX_EVENT_BYTES) {
      throw new MeridianError(
        "QUOTA",
        `SSE event exceeds the ${SSE_MAX_EVENT_BYTES} byte limit`,
      );
    }
  }

  private consumeLine(line: string): SseEvent | null {
    this.eventBytes += Buffer.byteLength(line, "utf8") + 1;
    this.assertSize(0);
    if (line === "") return this.dispatch();
    if (line.startsWith(":")) return null; // comment / keep-alive
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      this.dataLines.push(value);
    } else if (field === "event") {
      this.eventName = value;
    }
    // id:/retry: and unknown fields are ignored.
    return null;
  }

  private dispatch(): SseEvent | null {
    if (this.dataLines.length === 0 && this.eventName === undefined) {
      this.eventBytes = 0;
      return null;
    }
    const event: SseEvent =
      this.dataLines.length === 0 ? { data: "" } : { data: this.dataLines.join("\n") };
    if (this.eventName !== undefined) event.event = this.eventName;
    this.dataLines = [];
    this.eventName = undefined;
    this.eventBytes = 0;
    return event;
  }
}

/** Feed a fetch response body through the parser as an async generator. */
export async function* streamSseEvents(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const parser = new SseParser();
  try {
    for (;;) {
      if (signal?.aborted) throw abortError();
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        for (const event of parser.push(value)) yield event;
      }
    }
    for (const event of parser.flush()) yield event;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // best effort
    }
  }
}

export function abortError(): Error {
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  );
}
