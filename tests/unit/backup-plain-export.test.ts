import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IpcMainInvokeEvent } from "electron";
import { IPC } from "../../src/shared/ipc";
import type { PersistedState } from "../../src/shared/types";
import { JsonStore } from "../../src/main/store/store";
import { SecretStore } from "../../src/main/store/secrets";
import { createDefaultState } from "../../src/main/store/defaults";
import { backupEnvelopeSchema } from "../../src/shared/schemas";

/**
 * Plain config export/import (T12c) driven through the real IPC
 * handlers, following the fake-`ipcMain` pattern of
 * `sftp-upload-paths.test.ts`. Dialogs are stubbed to temp files
 * inside a fresh mkdtemp directory.
 */
const hoisted = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>(),
  savePath: null as string | null,
  openPaths: [] as string[],
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (
      channel: string,
      fn: (event: unknown, payload: unknown) => Promise<unknown>,
    ) => {
      hoisted.handlers.set(channel, fn);
    },
  },
  BrowserWindow: class {
    static getAllWindows(): unknown[] {
      return [];
    }
  },
  Notification: class {
    static isSupported(): boolean {
      return false;
    }
    show(): void {}
  },
  app: {
    quit(): void {},
    isPackaged: false,
    getPath(): string {
      return "/tmp";
    },
  },
  dialog: {
    showOpenDialog: async () => ({
      canceled: hoisted.openPaths.length === 0,
      filePaths: hoisted.openPaths,
    }),
    showSaveDialog: async () => ({
      canceled: hoisted.savePath === null,
      filePath: hoisted.savePath ?? undefined,
    }),
  },
  shell: {
    openExternal: async () => undefined,
    showItemInFolder: () => undefined,
  },
  powerMonitor: {
    on: () => undefined,
    removeListener: () => undefined,
  },
  nativeTheme: { shouldUseDarkColors: true },
  screen: {
    getAllDisplays: () => [],
    getPrimaryDisplay: () => ({
      workArea: { x: 0, y: 0, width: 1920, height: 1080 },
    }),
  },
  safeStorage: { isEncryptionAvailable: () => false },
}));

vi.mock("../../src/main/window", () => ({
  getMainWindow: () => null,
}));

import { registerBackupIpc, buildPlainConfigData } from "../../src/main/ipc/backup";
import type { IpcContext } from "../../src/main/ipc/index";
import type { Logger } from "../../src/main/logger";

const dirs: string[] = [];
const CONVERSATION_SENTINEL = "conversation-secret-from-server-output";
const API_KEY_REF = "prov-secret-ref-value";

function makeEnv(): {
  dir: string;
  store: JsonStore<PersistedState>;
  secrets: SecretStore;
} {
  const dir = mkdtempSync(join(tmpdir(), "meridian-plain-export-"));
  dirs.push(dir);
  const store = new JsonStore<PersistedState>({
    filePath: join(dir, "config.json"),
    defaults: createDefaultState(),
    debounceMs: 0,
  });
  store.load();
  const secrets = new SecretStore({
    dir,
    testMode: true,
    testMasterKey: randomBytes(32).toString("base64"),
  });
  secrets.init();
  return { dir, store, secrets };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  hoisted.handlers.clear();
  hoisted.savePath = null;
  hoisted.openPaths = [];
});

const fakeEvent = {
  senderFrame: { url: "file:///index.html" },
} as unknown as IpcMainInvokeEvent;

const noopLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

function seedState(store: JsonStore<PersistedState>): void {
  const now = "2026-01-01T00:00:00.000Z";
  store.update((draft) => {
    draft.servers.push({
      id: "srv-1",
      name: "seed-server",
      host: "127.0.0.1",
      port: 2222,
      username: "someone",
      authType: "password",
      passwordRef: "srvpass:srv-1",
      groupIds: [],
      tags: [],
      notes: "",
      terminalType: "ssh",
      sftpDefaultDir: "/",
      metricsEnabled: false,
      containersEnabled: false,
      containerRuntime: "docker",
      agentForwarding: false,
      keepaliveSeconds: 30,
      hiddenDisks: [],
      createdAt: now,
      updatedAt: now,
    } as PersistedState["servers"][number]);
    draft.snippets.push({
      id: "snip-1",
      name: "seed-snippet",
      command: "echo snippet-command-sentinel",
      description: "",
      tags: [],
      createdAt: now,
      updatedAt: now,
    } as PersistedState["snippets"][number]);
    draft.assistant.providers.push({
      id: "prov-1",
      name: "seed-provider",
      kind: "openai",
      baseUrl: "https://example.invalid/v1",
      model: "m1",
      apiKeyRef: API_KEY_REF,
      extraHeaderRefs: { "x-org": "header-ref-value" },
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });
    draft.assistant.skills = [
      {
        id: "skill-1",
        name: "seed-skill",
        description: "seed skill",
        prompt: "seed skill prompt",
        createdAt: now,
        updatedAt: now,
      },
    ];
    draft.assistant.conversations.push({
      id: "conv-1",
      title: "seed conversation",
      providerId: "prov-1",
      messages: [
        { id: "m1", role: "user", content: CONVERSATION_SENTINEL, createdAt: now },
      ],
      createdAt: now,
      updatedAt: now,
    });
  });
  store.flush();
}

function register(env: ReturnType<typeof makeEnv>): void {
  const ctx = {
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    version: "0.1.0",
  } as unknown as IpcContext;
  registerBackupIpc(ctx);
}

async function invoke(channel: string, payload: unknown): Promise<unknown> {
  const handler = hoisted.handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return handler(fakeEvent, payload);
}

interface EnvelopeResult<T> {
  ok: boolean;
  data?: T;
  error?: { message: string };
}

describe("plain config export (T12c)", () => {
  it("buildPlainConfigData omits conversations and secret refs, keeps providers and skills", () => {
    const env = makeEnv();
    seedState(env.store);
    const data = buildPlainConfigData(env.store.data);
    expect(data.assistantConversations).toBeUndefined();
    const text = JSON.stringify(data);
    expect(text).not.toContain(CONVERSATION_SENTINEL);
    expect(text).not.toContain(API_KEY_REF);
    expect(text).not.toContain("header-ref-value");
    expect(text).not.toContain("srvpass:srv-1");
    const providers = data.assistantProviders as Array<Record<string, unknown>>;
    expect(providers).toHaveLength(1);
    expect(providers[0]).not.toHaveProperty("apiKeyRef");
    const skills = data.assistantSkills as Array<Record<string, unknown>>;
    expect(skills.map((s) => s.id)).toEqual(["skill-1"]);
    // Scripts ride along exactly as written.
    expect(text).toContain("echo snippet-command-sentinel");
  });

  it("IPC export writes a file without conversations or secret refs", async () => {
    const env = makeEnv();
    seedState(env.store);
    register(env);
    const savePath = join(env.dir, "export.json");
    hoisted.savePath = savePath;
    const result = (await invoke(IPC.backupExportConfig, undefined)) as EnvelopeResult<{
      canceled: boolean;
      path?: string;
    }>;
    expect(result.ok).toBe(true);
    expect(result.data?.canceled).toBe(false);
    const written = readFileSync(savePath, "utf8");
    expect(written).not.toContain(CONVERSATION_SENTINEL);
    expect(written).not.toContain("assistantConversations");
    expect(written).not.toContain(API_KEY_REF);
    const envelope = backupEnvelopeSchema.parse(JSON.parse(written) as unknown);
    expect(envelope.kind).toBe("meridian-config");
    expect(envelope.data.assistantConversations).toBeUndefined();
    expect(envelope.data.assistantProviders).toHaveLength(1);
    expect(envelope.data.assistantSkills).toHaveLength(1);
  });

  it("importing an older plain export that has conversations still works", async () => {
    const env = makeEnv();
    register(env);
    const now = "2026-01-01T00:00:00.000Z";
    const oldEnvelope = {
      kind: "meridian-config",
      version: 1,
      exportedAt: now,
      data: {
        servers: [],
        assistantProviders: [{ id: "prov-old", name: "old-provider" }],
        assistantConversations: [
          {
            id: "conv-old",
            title: "old conversation",
            providerId: "prov-old",
            messages: [
              {
                id: "m1",
                role: "user",
                content: CONVERSATION_SENTINEL,
                createdAt: now,
              },
            ],
            createdAt: now,
            updatedAt: now,
          },
        ],
        assistantSkills: [
          { id: "skill-old", name: "old-skill", description: "", prompt: "p" },
        ],
      },
    };
    const filePath = join(env.dir, "old-export.json");
    writeFileSync(filePath, `${JSON.stringify(oldEnvelope, null, 2)}\n`);
    hoisted.openPaths = [filePath];
    const result = (await invoke(IPC.backupImportConfig, {
      mode: "merge",
    })) as EnvelopeResult<{
      canceled: boolean;
      imported?: {
        assistantConversations?: number;
        assistantProviders?: number;
        assistantSkills?: number;
      };
    }>;
    expect(result.ok).toBe(true);
    expect(result.data?.canceled).toBe(false);
    expect(result.data?.imported?.assistantConversations).toBe(1);
    expect(result.data?.imported?.assistantSkills).toBe(1);
    expect(env.store.data.assistant.conversations.map((c) => c.id)).toEqual([
      "conv-old",
    ]);
    expect(env.store.data.assistant.conversations[0]?.messages[0]?.content).toBe(
      CONVERSATION_SENTINEL,
    );
  });
});
