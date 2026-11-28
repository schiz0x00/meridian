import type {
  BootstrapSnapshot,
  LogEntry,
  MonitoringState,
  Settings,
  ToastPayload,
} from "@shared/types";
import type {
  BackupExportResult,
  BackupImportResult,
  MeridianApi,
  WindowAction,
  WindowActionResult,
} from "@shared/ipc";
import type { SettingsPatch, FilePurpose } from "@shared/schemas";
import type { MeridianEvent } from "@shared/ipc";

/* -------------------------------------------------------------------------- */
/* Errors                                                                      */
/* -------------------------------------------------------------------------- */

/** Renderer-side error type. `code` mirrors the IPC error code when known. */
export class MeridianApiError extends Error {
  readonly code: string;
  readonly details?: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "MeridianApiError";
    this.code = code;
    this.details = details;
  }
}

const CODE_PREFIX = /^([A-Z][A-Z0-9_]+):\s*/;

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  if (typeof error === "object" && error !== null) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === "string") return msg;
  }
  return String(error);
}

function isDuckTypedCode(
  error: unknown,
): error is { code: string; message?: unknown; details?: unknown } {
  return (
    typeof error === "object" &&
    error !== null &&
    typeof (error as { code?: unknown }).code === "string" &&
    (error as { code: string }).code.length > 0
  );
}

/**
 * Normalize any thrown value into a {@link MeridianApiError}.
 *
 * The preload bridge throws plain `Error`s; a leading `CODE: ` prefix is
 * parsed when present. Duck-typed `{code}` objects are honored. Falls back to
 * code `"INTERNAL"`. Errors are never swallowed.
 */
export function toMeridianError(error: unknown): MeridianApiError {
  if (error instanceof MeridianApiError) return error;

  if (isDuckTypedCode(error)) {
    const message = messageOf(error);
    const details = (error as { details?: unknown }).details;
    return new MeridianApiError(error.code, message, details);
  }

  let message = messageOf(error);
  let code = "INTERNAL";
  const match = CODE_PREFIX.exec(message);
  if (match && match[1]) {
    code = match[1];
    message = message.slice(match[0].length);
  }
  return new MeridianApiError(code, message);
}

/* -------------------------------------------------------------------------- */
/* Typed client                                                                */
/* -------------------------------------------------------------------------- */

function bridge(): MeridianApi {
  const api = (window as unknown as { meridian?: MeridianApi }).meridian;
  if (!api) {
    throw new MeridianApiError(
      "INTERNAL",
      "Meridian bridge is unavailable; the preload script did not load.",
    );
  }
  return api;
}

/** Wrap a bridge call, normalizing errors. */
async function call<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw toMeridianError(error);
  }
}

export const api = {
  /* app */
  bootstrap(): Promise<BootstrapSnapshot> {
    return call(() => bridge().app.bootstrap());
  },
  window(action: WindowAction): Promise<WindowActionResult> {
    return call(() => bridge().app.window(action));
  },
  openExternal(url: string): Promise<void> {
    return call(() => bridge().app.openExternal(url));
  },
  showItemInFolder(path: string): Promise<void> {
    return call(() => bridge().app.showItemInFolder(path));
  },
  quit(): Promise<void> {
    return call(() => bridge().app.quit());
  },

  /* settings */
  updateSettings(patch: SettingsPatch): Promise<Settings> {
    return call(() => bridge().settings.update(patch));
  },

  /* logs */
  listLogs(limit?: number): Promise<LogEntry[]> {
    return call(() => bridge().logs.list(limit));
  },
  clearLogs(): Promise<void> {
    return call(() => bridge().logs.clear());
  },
  openLogFolder(): Promise<void> {
    return call(() => bridge().logs.openFolder());
  },

  /* backup */
  exportConfig(): Promise<BackupExportResult> {
    return call(() => bridge().backup.exportConfig());
  },
  importConfig(mode?: "merge" | "replace"): Promise<BackupImportResult> {
    return call(() => bridge().backup.importConfig(mode));
  },

  /* shell */
  pickFile(purpose: FilePurpose, multiple?: boolean): Promise<string[]> {
    return call(() => bridge().shell.pickFile(purpose, multiple));
  },
  pickSaveFile(purpose: FilePurpose, defaultName?: string): Promise<string | null> {
    return call(() => bridge().shell.pickSaveFile(purpose, defaultName));
  },

  /* events */
  onEvent(listener: (event: MeridianEvent) => void): () => void {
    return bridge().onEvent(listener);
  },
} as const;

export type { ToastPayload, MonitoringState };
