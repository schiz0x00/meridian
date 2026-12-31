/**
 * In-memory SFTP and connection manager, enough to build an SftpService.
 */
import { posix } from "node:path";
import { vi } from "vitest";
import { SftpService, type SftpServiceDeps } from "../../src/main/sftp/service";

export interface FakeNode {
  type: "file" | "dir" | "symlink" | "other";
  content: Buffer;
  mode: number;
  uid: number;
  gid: number;
  mtime: number;
  target?: string;
}

export const LOGIN_UID = 1000;
export const HOME = "/home/test";

type Callback = (error?: unknown, value?: unknown) => void;

function sftpError(code: number, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export const noSuchFile = (): Error => sftpError(2, "No such file");
export const denied = (): Error => sftpError(3, "Permission denied");
export const failure = (): Error => sftpError(4, "Failure");

function statsOf(node: FakeNode): Record<string, unknown> {
  return {
    mode: node.mode,
    uid: node.uid,
    gid: node.gid,
    size: node.content.length,
    mtime: node.mtime,
    atime: node.mtime,
    isFile: () => node.type === "file",
    isDirectory: () => node.type === "dir",
    isSymbolicLink: () => node.type === "symlink",
  };
}

export class FakeFs {
  readonly nodes = new Map<string, FakeNode>();
  /** Every writeFile call, in order. */
  readonly writes: {
    path: string;
    content: string;
    options: { mode?: number; flag?: string };
  }[] = [];
  readonly unlinks: { path: string; channel: number }[] = [];
  /** Return an error to make an operation fail. */
  fail: (operation: string, path: string, channel: number) => Error | null = () => null;

  add(path: string, node: Partial<FakeNode> = {}): FakeNode {
    const full: FakeNode = {
      type: "file",
      content: Buffer.from(""),
      mode: 0o644,
      uid: LOGIN_UID,
      gid: LOGIN_UID,
      mtime: 1_700_000_000,
      ...node,
    };
    this.nodes.set(path, full);
    return full;
  }

  private follow(path: string): string {
    const node = this.nodes.get(path);
    return node?.type === "symlink" && node.target ? this.follow(node.target) : path;
  }

  channel(id: number): Record<string, unknown> {
    const run = (
      operation: string,
      path: string,
      callback: Callback,
      body: () => unknown,
    ): void => {
      const injected = this.fail(operation, path, id);
      queueMicrotask(() => {
        if (injected) return callback(injected);
        let value: unknown;
        try {
          value = body();
        } catch (error) {
          return callback(error);
        }
        callback(undefined, value);
      });
    };
    const get = (path: string): FakeNode => {
      const node = this.nodes.get(path);
      if (!node) throw noSuchFile();
      return node;
    };
    return {
      on: () => undefined,
      end: () => undefined,
      lstat: (path: string, cb: Callback) =>
        run("lstat", path, cb, () => statsOf(get(path))),
      stat: (path: string, cb: Callback) =>
        run("stat", path, cb, () => statsOf(get(this.follow(path)))),
      realpath: (path: string, cb: Callback) =>
        run("realpath", path, cb, () => {
          if (path === ".") return HOME;
          const resolved = this.follow(path);
          get(resolved);
          return resolved;
        }),
      readlink: (path: string, cb: Callback) =>
        run("readlink", path, cb, () => get(path).target),
      readFile: (path: string, cb: Callback) =>
        run("readFile", path, cb, () => Buffer.from(get(this.follow(path)).content)),
      writeFile: (
        path: string,
        data: Buffer,
        options: { mode?: number; flag?: string },
        cb: Callback,
      ) => {
        this.writes.push({ path, content: data.toString("utf8"), options });
        run("writeFile", path, cb, () => {
          const resolved = this.follow(path);
          const existing = this.nodes.get(resolved);
          if (existing && options.flag === "wx") throw failure();
          if (existing) {
            existing.content = Buffer.from(data);
            existing.mtime += 1;
            return;
          }
          if (!this.nodes.has(posix.dirname(resolved))) throw noSuchFile();
          this.add(resolved, { content: Buffer.from(data), mode: options.mode });
        });
      },
      chmod: (path: string, mode: number, cb: Callback) =>
        run("chmod", path, cb, () => {
          get(this.follow(path)).mode = mode;
        }),
      unlink: (path: string, cb: Callback) => {
        this.unlinks.push({ path, channel: id });
        run("unlink", path, cb, () => {
          get(path);
          this.nodes.delete(path);
        });
      },
      ext_openssh_rename: (from: string, to: string, cb: Callback) =>
        run("rename", to, cb, () => {
          this.nodes.set(to, get(from));
          this.nodes.delete(from);
        }),
    };
  }

  /** Paths of staged temporary copies that still exist. */
  temps(): string[] {
    return [...this.nodes.keys()].filter((path) => path.includes(".meridian-tmp-"));
  }
}

export function makeService(
  deps: Partial<SftpServiceDeps> = {},
  connection: Record<string, unknown> = {},
): { service: SftpService; fs: FakeFs; logger: SftpServiceDeps["logger"] } {
  const fs = new FakeFs();
  fs.add("/", { type: "dir" });
  fs.add(HOME, { type: "dir", mode: 0o755 });
  fs.add("/etc", { type: "dir", uid: 0, gid: 0, mode: 0o755 });
  let channels = 0;
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new SftpService({
    store: {
      data: {
        servers: [{ id: "srv-1", name: "web-01", username: "test", host: "10.0.0.5" }],
      },
    } as unknown as SftpServiceDeps["store"],
    logger,
    emit: () => undefined,
    connectionManager: {
      openSftp: () => {
        channels += 1;
        return Promise.resolve({
          sftp: fs.channel(channels),
          lease: { connection: { status: "ready" }, release: () => undefined },
        });
      },
      ...connection,
    } as unknown as SftpServiceDeps["connectionManager"],
    ...deps,
  });
  return { service, fs, logger };
}
