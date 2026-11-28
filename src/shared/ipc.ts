import type { FilePurpose, SettingsPatch, WindowAction } from "./schemas";
import type {
  BootstrapSnapshot,
  LogEntry,
  MonitoringState,
  Settings,
  ToastPayload,
} from "./types";

/* -------------------------------------------------------------------------- */
/* Channels                                                                    */
/* -------------------------------------------------------------------------- */

export const IPC = {
  appBootstrap: "app:bootstrap",
  appWindow: "app:window",
  appOpenExternal: "app:openExternal",
  appShowItemInFolder: "app:showItemInFolder",
  appQuit: "app:quit",
  settingsUpdate: "settings:update",
  logsList: "logs:list",
  logsClear: "logs:clear",
  logsOpenFolder: "logs:openFolder",
  backupExportConfig: "backup:exportConfig",
  backupImportConfig: "backup:importConfig",
  shellPickFile: "shell:pickFile",
  shellPickSaveFile: "shell:pickSaveFile",
  testPing: "test:ping",
} as const;

export type IpcChannel = (typeof IPC)[keyof typeof IPC];

/* -------------------------------------------------------------------------- */
/* Errors                                                                      */
/* -------------------------------------------------------------------------- */

export type ErrorCode =
  | "VALIDATION"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "TIMEOUT"
  | "NETWORK"
  | "AUTH_FAILED"
  | "HOST_KEY_UNKNOWN"
  | "HOST_KEY_MISMATCH"
  | "SFTP_NOT_FOUND"
  | "PERMISSION_DENIED"
  | "DOCKER_UNAVAILABLE"
  | "CANCELLED"
  | "LOCKED"
  | "DECRYPT_FAILED"
  | "UNSUPPORTED"
  | "QUOTA"
  | "INTERNAL";

export interface SerializedError {
  code: ErrorCode;
  message: string;
  details?: unknown;
}

export class MeridianError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "MeridianError";
    this.code = code;
    this.details = details;
  }

  toJSON(): SerializedError {
    return { code: this.code, message: this.message, details: this.details };
  }
}

export function isMeridianError(value: unknown): value is MeridianError {
  return value instanceof MeridianError;
}

/* -------------------------------------------------------------------------- */
/* Envelope                                                                    */
/* -------------------------------------------------------------------------- */

export type IpcResult<T> =
  { ok: true; data: T } | { ok: false; error: SerializedError };

/* -------------------------------------------------------------------------- */
/* Events                                                                      */
/* -------------------------------------------------------------------------- */

export type MeridianEvent =
  | { type: "settings:changed"; settings: Settings }
  | { type: "toast"; toast: ToastPayload }
  | { type: "monitoring:state"; state: MonitoringState };

/* -------------------------------------------------------------------------- */
/* Results                                                                     */
/* -------------------------------------------------------------------------- */

export interface WindowActionResult {
  maximized: boolean;
}

export interface BackupExportResult {
  canceled: boolean;
  path?: string;
}

export interface BackupImportCounts {
  servers: number;
  groups: number;
  keys: number;
  snippets: number;
  containerTemplates: number;
  tunnels: number;
  alertRules: number;
  proxyProfiles: number;
}

export interface BackupImportResult {
  canceled: boolean;
  mode: "merge" | "replace";
  imported?: BackupImportCounts;
}

/* -------------------------------------------------------------------------- */
/* Preload API                                                                 */
/* -------------------------------------------------------------------------- */

export interface MeridianApi {
  readonly app: {
    bootstrap(): Promise<BootstrapSnapshot>;
    window(action: WindowAction): Promise<WindowActionResult>;
    openExternal(url: string): Promise<void>;
    showItemInFolder(path: string): Promise<void>;
    quit(): Promise<void>;
  };
  readonly settings: {
    update(patch: SettingsPatch): Promise<Settings>;
  };
  readonly logs: {
    list(limit?: number): Promise<LogEntry[]>;
    clear(): Promise<void>;
    openFolder(): Promise<void>;
  };
  readonly backup: {
    exportConfig(): Promise<BackupExportResult>;
    importConfig(mode?: "merge" | "replace"): Promise<BackupImportResult>;
  };
  readonly shell: {
    pickFile(purpose: FilePurpose, multiple?: boolean): Promise<string[]>;
    pickSaveFile(
      purpose: FilePurpose,
      defaultName?: string,
    ): Promise<string | null>;
  };
  readonly test: {
    ping(): Promise<{ pong: true; now: number }>;
  };
  onEvent(listener: (event: MeridianEvent) => void): () => void;
}

export type FilePurpose =
  "key" | "config" | "backup" | "image" | "script" | "any";

export type {
  LogEntry,
  MeridianEvent,
  MonitoringState,
  Settings,
  ToastPayload,
  WindowAction,
};
