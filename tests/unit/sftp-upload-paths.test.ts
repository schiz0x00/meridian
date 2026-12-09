import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter } from "node:path";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IpcMainInvokeEvent } from "electron";
import type { IpcResult } from "../../src/shared/ipc";
import { IPC } from "../../src/shared/ipc";
import {
  classifyLocalUploadPaths,
  localUploadName,
  MAX_DROPPED_UPLOAD_PATHS,
  type LocalUploadStatLike,
} from "../../src/main/sftp/service";
import type { SftpService } from "../../src/main/sftp/service";
import { sftpUploadPathsSchema } from "../../src/shared/schemas";

/**
 * Minimal fake `ipcMain` (same pattern as tests/integration/security.test.ts):
 * captures the handlers `registerHandler` attaches so these tests drive the
 * real `sftp:uploadPaths` IPC path — sender validation, zod parsing and the
 * envelope — without Electron. The stubbed service runs the real path
 * classifier against real temp files.
 */
const hoisted = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>(),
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
    showOpenDialog: async () => ({ canceled: true, filePaths: [] as string[] }),
    showSaveDialog: async () => ({
      canceled: true,
      filePath: undefined as string | undefined,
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

import { registerSftpIpc } from "../../src/main/ipc/sftp";
import type { IpcContext } from "../../src/main/ipc/index";
import type { Logger } from "../../src/main/logger";

let workDir: string | null = null;
afterEach(() => {
  if (workDir) {
    rmSync(workDir, { recursive: true, force: true });
    workDir = null;
  }
});

function makeWorkDir(): string {
  workDir = mkdtempSync(join(tmpdir(), "meridian-sftp-upload-paths-"));
  return workDir;
}

const fakeEvent = {
  senderFrame: { url: "file:///index.html" },
} as unknown as IpcMainInvokeEvent;

interface StubResult {
  transfers: { id: string; localName: string; remotePath: string }[];
  skipped: { name: string; reason: string }[];
}

function registerHandlerWithStub(): {
  invoke: (payload: unknown) => Promise<IpcResult<StubResult>>;
  enqueueUploadPaths: ReturnType<typeof vi.fn>;
} {
  const enqueueUploadPaths = vi.fn(
    async (
      _serverId: string,
      remoteDir: string,
      paths: readonly string[],
    ): Promise<StubResult> => {
      const { accepted, skipped } = await classifyLocalUploadPaths(paths);
      return {
        transfers: accepted.map((p, i) => ({
          id: `t-${i}`,
          localName: localUploadName(p),
          remotePath: `${remoteDir}/${localUploadName(p)}`,
        })),
        skipped,
      };
    },
  );
  const stubSftp = {
    enqueueUploadPaths,
  } as unknown as SftpService;
  const ctx = {
    logger: {
      error: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      debug: () => undefined,
    },
  } as unknown as IpcContext;
  void (ctx.logger as Logger);
  registerSftpIpc(ctx, stubSftp);
  const handler = hoisted.handlers.get(IPC.sftpUploadPaths);
  if (!handler) throw new Error("sftp:uploadPaths handler was not registered");
  return {
    invoke: (payload: unknown) =>
      handler(fakeEvent, payload) as Promise<IpcResult<StubResult>>,
    enqueueUploadPaths,
  };
}

describe("sftpUploadPathsSchema (handler payload validation)", () => {
  const ok = {
    serverId: "srv-1",
    remoteDir: "/remote/dir",
    paths: ["/local/a.txt"],
  };

  it("accepts 1 and 200 absolute POSIX paths", () => {
    expect(sftpUploadPathsSchema.safeParse(ok).success).toBe(true);
    const twoHundred = {
      ...ok,
      paths: Array.from({ length: 200 }, (_, i) => `/local/f${i}.txt`),
    };
    expect(sftpUploadPathsSchema.safeParse(twoHundred).success).toBe(true);
    expect(MAX_DROPPED_UPLOAD_PATHS).toBe(200);
  });

  it("accepts Windows drive and UNC absolute paths", () => {
    expect(
      sftpUploadPathsSchema.safeParse({
        ...ok,
        paths: ["C:\\Users\\test\\a.txt", "D:/data/b.txt", "\\\\server\\share\\c.txt"],
      }).success,
    ).toBe(true);
  });

  it("rejects empty and over-limit path lists", () => {
    expect(sftpUploadPathsSchema.safeParse({ ...ok, paths: [] }).success).toBe(false);
    const tooMany = {
      ...ok,
      paths: Array.from({ length: 201 }, (_, i) => `/local/f${i}.txt`),
    };
    expect(sftpUploadPathsSchema.safeParse(tooMany).success).toBe(false);
  });

  it("rejects relative, empty and NUL-containing paths", () => {
    for (const bad of ["relative/a.txt", "./a.txt", "a.txt", "", "/a\0b.txt"]) {
      expect(
        sftpUploadPathsSchema.safeParse({ ...ok, paths: [bad] }).success,
        `path ${JSON.stringify(bad)}`,
      ).toBe(false);
    }
  });

  it("rejects a relative or missing remoteDir / serverId", () => {
    expect(
      sftpUploadPathsSchema.safeParse({ ...ok, remoteDir: "relative" }).success,
    ).toBe(false);
    expect(sftpUploadPathsSchema.safeParse({ ...ok, serverId: "" }).success).toBe(
      false,
    );
  });
});

describe("classifyLocalUploadPaths", () => {
  function fakeStat(
    kinds: ReadonlyMap<string, "file" | "directory" | "other">,
  ): (path: string) => Promise<LocalUploadStatLike> {
    return async (path) => {
      const kind = kinds.get(path);
      if (kind === undefined) {
        throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
      }
      return {
        isFile: () => kind === "file",
        isDirectory: () => kind === "directory",
      };
    };
  }

  it("accepts regular files in order and skips the rest with reasons", async () => {
    const kinds = new Map<string, "file" | "directory" | "other">([
      ["/local/a.txt", "file"],
      ["/local/dir", "directory"],
      ["/local/b.bin", "file"],
      ["/local/fifo", "other"],
    ]);
    const result = await classifyLocalUploadPaths(
      [
        "/local/a.txt",
        "/local/dir",
        "/local/missing.txt",
        "/local/fifo",
        "/local/b.bin",
      ],
      fakeStat(kinds),
    );
    expect(result.accepted).toEqual(["/local/a.txt", "/local/b.bin"]);
    expect(result.skipped).toEqual([
      {
        name: "dir",
        reason: "Is a folder — directory uploads are not supported",
      },
      { name: "missing.txt", reason: "File not found" },
      { name: "fifo", reason: "Not a regular file" },
    ]);
  });

  it("reports permission errors and relative paths as skipped", async () => {
    const denied = async (): Promise<LocalUploadStatLike> => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    };
    const result = await classifyLocalUploadPaths(
      ["/local/secret.txt", "relative.txt"],
      denied,
    );
    expect(result.accepted).toEqual([]);
    expect(result.skipped).toEqual([
      { name: "secret.txt", reason: "Permission denied" },
      { name: "relative.txt", reason: "Path is not absolute" },
    ]);
  });

  it("throws VALIDATION for an empty or over-limit batch", async () => {
    await expect(classifyLocalUploadPaths([])).rejects.toMatchObject({
      code: "VALIDATION",
    });
    const tooMany = Array.from(
      { length: MAX_DROPPED_UPLOAD_PATHS + 1 },
      (_, i) => `/local/f${i}.txt`,
    );
    await expect(classifyLocalUploadPaths(tooMany)).rejects.toMatchObject({
      code: "VALIDATION",
    });
  });

  it("classifies real files on disk (file vs directory vs missing)", async () => {
    const dir = makeWorkDir();
    const file = join(dir, "real.txt");
    writeFileSync(file, "real\n");
    const subdir = join(dir, "subdir");
    mkdirSync(subdir);
    const missing = join(dir, "nope.txt");
    const result = await classifyLocalUploadPaths([file, subdir, missing]);
    expect(result.accepted).toEqual([file]);
    expect(result.skipped.map((s) => s.name)).toEqual(["subdir", "nope.txt"]);
    expect(result.skipped[0]?.reason).toMatch(/folder/i);
    expect(result.skipped[1]?.reason).toMatch(/not found/i);
  });
});

describe("sftp:uploadPaths handler through the IPC envelope", () => {
  it("queues regular files and reports a dropped directory as skipped", async () => {
    const dir = makeWorkDir();
    // Exercise the (OS-delimiter-separated) test-path convention too: the
    // handler itself only sees resolved absolute paths.
    const file = join(dir, "dropped.txt");
    writeFileSync(file, "dropped payload\n");
    const subdir = join(dir, "dropped-folder");
    mkdirSync(subdir);
    const { invoke, enqueueUploadPaths } = registerHandlerWithStub();

    const result = await invoke({
      serverId: "srv-1",
      remoteDir: "/remote",
      paths: [file, subdir],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.transfers).toEqual([
        {
          id: "t-0",
          localName: "dropped.txt",
          remotePath: "/remote/dropped.txt",
        },
      ]);
      expect(result.data.skipped).toHaveLength(1);
      expect(result.data.skipped[0]?.name).toBe("dropped-folder");
      expect(result.data.skipped[0]?.reason).toMatch(/folder/i);
    }
    expect(enqueueUploadPaths).toHaveBeenCalledWith("srv-1", "/remote", [file, subdir]);
    // The delimiter convention the preload test hook relies on.
    expect([file, subdir].join(delimiter)).toContain(file);
  });

  it("rejects an over-limit batch and relative paths with VALIDATION", async () => {
    const { invoke, enqueueUploadPaths } = registerHandlerWithStub();
    const tooMany = {
      serverId: "srv-1",
      remoteDir: "/remote",
      paths: Array.from({ length: 201 }, (_, i) => `/local/f${i}.txt`),
    };
    const over = await invoke(tooMany);
    expect(over.ok).toBe(false);
    if (!over.ok) expect(over.error.code).toBe("VALIDATION");

    const relative = await invoke({
      serverId: "srv-1",
      remoteDir: "/remote",
      paths: ["relative.txt"],
    });
    expect(relative.ok).toBe(false);
    if (!relative.ok) expect(relative.error.code).toBe("VALIDATION");

    const nul = await invoke({
      serverId: "srv-1",
      remoteDir: "/remote",
      paths: ["/local/a\0b.txt"],
    });
    expect(nul.ok).toBe(false);
    if (!nul.ok) expect(nul.error.code).toBe("VALIDATION");

    // None of the invalid payloads reached the service.
    expect(enqueueUploadPaths).not.toHaveBeenCalled();
  });

  it("rejects a sender that is not the app frame", async () => {
    const { invoke } = registerHandlerWithStub();
    const handler = hoisted.handlers.get(IPC.sftpUploadPaths)!;
    const foreign = {
      senderFrame: { url: "https://example.invalid/" },
    } as unknown as IpcMainInvokeEvent;
    const result = (await handler(foreign, {
      serverId: "srv-1",
      remoteDir: "/remote",
      paths: ["/local/a.txt"],
    })) as IpcResult<StubResult>;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("FORBIDDEN");
    void invoke;
  });
});
