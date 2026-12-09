import { dialog } from "electron";
import { readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { MAX_BACKUP_BYTES } from "../../shared/constants";
import { IPC, MeridianError } from "../../shared/ipc";
import {
  backupEnvelopeSchema,
  backupImportSchema,
  settingsSchema,
} from "../../shared/schemas";
import type { BackupImportCounts, BackupImportResult } from "../../shared/ipc";
import type { PersistedState, Settings } from "../../shared/types";
import { atomicWriteFileSync } from "../store/atomic";
import { deepMerge } from "../store/store";
import { getMainWindow } from "../window";
import { closeAllPooledConnections, registerHandler, type IpcContext } from "./index";

const BACKUP_VERSION = 1;

const SECRET_REF_KEYS = new Set([
  "passwordRef",
  "keyPassphraseRef",
  "apiKeyRef",
  /* Assistant (T8a): extra header values live behind these refs. */
  "extraHeaderRefs",
]);

/** Array collections carried in a backup envelope. */
const BACKUP_ARRAY_COLLECTIONS = [
  "servers",
  "groups",
  "keys",
  "snippets",
  "containerTemplates",
  "tunnels",
  "alertRules",
  "proxyProfiles",
] as const;

type BackupArrayCollection = (typeof BACKUP_ARRAY_COLLECTIONS)[number];
type BackupData = z.infer<typeof backupEnvelopeSchema>["data"];
type IdRecord = { id: string } & Record<string, unknown>;

/** Recursively remove secret references; secret values are never exported. */
function stripSecretRefs<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripSecretRefs(item)) as unknown as T;
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SECRET_REF_KEYS.has(key)) continue;
      out[key] = stripSecretRefs(entry);
    }
    return out as unknown as T;
  }
  return value;
}

function isIdRecord(value: unknown): value is IdRecord {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    (value as { id: string }).id.length > 0
  );
}

function readCollection(state: PersistedState, key: BackupArrayCollection): IdRecord[] {
  const value = (state as unknown as Record<string, unknown>)[key];
  return Array.isArray(value) ? value.filter(isIdRecord) : [];
}

export function registerBackupIpc(ctx: IpcContext): void {
  const logger = ctx.logger;

  registerHandler(
    IPC.backupExportConfig,
    z.void(),
    async () => {
      const state = ctx.store.data;
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
      const parent = getMainWindow();
      const saveOptions = {
        title: "Export Meridian configuration",
        defaultPath: `meridian-config-${timestamp}.json`,
        filters: [{ name: "Meridian backup", extensions: ["json"] }],
      };
      const result = parent
        ? await dialog.showSaveDialog(parent, saveOptions)
        : await dialog.showSaveDialog(saveOptions);

      if (result.canceled || !result.filePath) {
        return { canceled: true };
      }

      const data: Record<string, unknown> = {};
      for (const key of BACKUP_ARRAY_COLLECTIONS) {
        data[key] = stripSecretRefs(readCollection(state, key));
      }
      data.settings = stripSecretRefs(state.settings);
      /* Assistant (T8a): providers/conversations ride along additively;
       * secret refs (API key + extra headers) are stripped above. */
      data.assistantProviders = stripSecretRefs(state.assistant?.providers ?? []);
      data.assistantConversations = stripSecretRefs(
        state.assistant?.conversations ?? [],
      );

      const envelope = {
        kind: "meridian-config" as const,
        version: BACKUP_VERSION,
        exportedAt: new Date().toISOString(),
        data,
      };

      atomicWriteFileSync(
        result.filePath,
        `${JSON.stringify(envelope, null, 2)}\n`,
        0o600,
      );

      return { canceled: false, path: result.filePath };
    },
    { logger },
  );

  registerHandler(
    IPC.backupImportConfig,
    backupImportSchema,
    async ({ mode }): Promise<BackupImportResult> => {
      const parent = getMainWindow();
      const openOptions = {
        title: "Import Meridian configuration",
        properties: ["openFile"] as "openFile"[],
        filters: [
          { name: "Meridian backup", extensions: ["json"] },
          { name: "All files", extensions: ["*"] },
        ],
      };
      const picked = parent
        ? await dialog.showOpenDialog(parent, openOptions)
        : await dialog.showOpenDialog(openOptions);

      if (picked.canceled || picked.filePaths.length === 0) {
        return { canceled: true, mode };
      }

      const filePath = picked.filePaths[0]!;
      let size: number;
      try {
        size = statSync(filePath).size;
      } catch (error) {
        throw new MeridianError("NOT_FOUND", "Unable to read backup file", {
          message: error instanceof Error ? error.message : String(error),
        });
      }
      if (size > MAX_BACKUP_BYTES) {
        throw new MeridianError(
          "QUOTA",
          `Backup file exceeds ${MAX_BACKUP_BYTES} byte limit`,
        );
      }

      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      } catch (error) {
        throw new MeridianError("VALIDATION", "Backup file is not valid JSON", {
          message: error instanceof Error ? error.message : String(error),
        });
      }

      const envelope = backupEnvelopeSchema.parse(raw);
      const imported = applyImport(ctx, envelope.data, mode);
      // Import replaces server records wholesale; pooled SSH connections
      // still reference the pre-import profiles (possibly to different
      // hosts). Close the pool (managers stay usable and registered).
      void closeAllPooledConnections();
      return { canceled: false, mode, imported };
    },
    { logger },
  );
}

function applyImport(
  ctx: IpcContext,
  data: BackupData,
  mode: "merge" | "replace",
): BackupImportCounts {
  const counts: BackupImportCounts = {
    servers: 0,
    groups: 0,
    keys: 0,
    snippets: 0,
    containerTemplates: 0,
    tunnels: 0,
    alertRules: 0,
    proxyProfiles: 0,
  };

  ctx.store.update((draft: PersistedState) => {
    const target = draft as unknown as Record<string, unknown>;

    for (const key of BACKUP_ARRAY_COLLECTIONS) {
      const incomingRaw = (data as unknown as Record<string, unknown>)[key];
      if (!Array.isArray(incomingRaw)) continue;

      const incoming = incomingRaw
        .filter(isIdRecord)
        .map((record) => stripSecretRefs(record));

      const existing = readCollection(draft, key);
      let next: IdRecord[];

      if (mode === "replace") {
        next = [...incoming];
      } else {
        next = [...existing];
        for (const record of incoming) {
          const idx = next.findIndex((item) => item.id === record.id);
          if (idx >= 0) next[idx] = record;
          else next.push(record);
        }
      }

      target[key] = next;
      counts[key] = incoming.length;
    }

    if (data.settings) {
      const merged = deepMerge<Settings>(draft.settings, data.settings);
      draft.settings = settingsSchema.parse(merged);
    }

    /* Assistant (T8a): additive merge/replace of stripped records. */
    draft.assistant ??= { providers: [], conversations: [] };
    const mergeAssistant = <T extends { id: string }>(
      existing: T[],
      incoming: T[],
    ): T[] => {
      if (mode === "replace") return [...incoming];
      const next = [...existing];
      for (const record of incoming) {
        const idx = next.findIndex((r) => r.id === record.id);
        if (idx >= 0) next[idx] = record;
        else next.push(record);
      }
      return next;
    };
    if (data.assistantProviders !== undefined) {
      const incoming = data.assistantProviders
        .filter(isIdRecord)
        .map((r) =>
          stripSecretRefs(r),
        ) as unknown as PersistedState["assistant"]["providers"];
      draft.assistant.providers = mergeAssistant(
        draft.assistant.providers ?? [],
        incoming,
      );
      counts.assistantProviders = incoming.length;
    }
    if (data.assistantConversations !== undefined) {
      const incoming = data.assistantConversations
        .filter(isIdRecord)
        .map((r) =>
          stripSecretRefs(r),
        ) as unknown as PersistedState["assistant"]["conversations"];
      draft.assistant.conversations = mergeAssistant(
        draft.assistant.conversations ?? [],
        incoming,
      );
      counts.assistantConversations = incoming.length;
    }
  });

  ctx.store.flush();
  return counts;
}
