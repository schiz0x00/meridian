import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ServerInput } from "../../src/shared/schemas";
import type { TransferSnapshot } from "../../src/shared/types";
import { InventoryService } from "../../src/main/services/inventory";
import { KeyService } from "../../src/main/services/keys";
import { SftpService } from "../../src/main/sftp/service";
import { ConnectionManager } from "../../src/main/ssh/connection-manager";
import { acceptHostKey } from "../../src/main/ssh/host-keys";
import {
  SSHD_HOST,
  SSHD_PORT,
  SSHD_USER,
  createTestEnv,
  ensureSshd,
  noopLogger,
  readFixturePrivateKey,
  type TestEnv,
} from "./helpers/sshd";

const TIMEOUT = 60_000;
let env: TestEnv;
let cm: ConnectionManager;
let sftp: SftpService;
let srcId: string;
let dstId: string;
let root: string;

function input(name: string, keyId: string): ServerInput {
  return {
    name,
    host: SSHD_HOST,
    port: SSHD_PORT,
    username: SSHD_USER,
    authType: "key",
    keyId,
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
  };
}
function partFiles(dir: string): string[] {
  return readdirSync(dir).filter((n) => n.includes(".meridian-part-"));
}
function sha(p: string): string {
  return createHash("sha256").update(readFileSync(p)).digest("hex");
}
async function waitBytes(id: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const f = sftp.transfers().find((t) => t.id === id);
    if (f && f.bytesDone > 0) return;
    if (Date.now() > deadline) throw new Error("no progress");
    await new Promise((r) => setTimeout(r, 25));
  }
}
async function waitDone(id: string): Promise<TransferSnapshot> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const f = sftp.transfers().find((t) => t.id === id);
    if (f && ["done", "error", "cancelled"].includes(f.state)) return f;
    if (Date.now() > deadline) throw new Error("no finish");
    await new Promise((r) => setTimeout(r, 50));
  }
}

beforeAll(async () => {
  await ensureSshd();
  root = mkdtempSync(join(tmpdir(), "meridian-sftp-copy-"));
  env = createTestEnv();
  cm = new ConnectionManager({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    connectTimeoutMs: 4000,
    idleMs: 60_000,
  });
  const inv = new InventoryService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: () => {},
    connectionManager: cm,
    connectTimeoutMs: 4000,
  });
  const keys = new KeyService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: () => {},
    connectionManager: cm,
  });
  const imported = keys.import({
    name: "fixture",
    privateKey: readFixturePrivateKey(),
  });
  srcId = inv.createServer(input("copy-src", imported.id)).id;
  dstId = inv.createServer(input("copy-dst", imported.id)).id;
  const probe = await inv.probeServer({
    ...input("copy-src", imported.id),
    serverId: srcId,
  });
  env.store.update((d) => {
    d.knownHosts = acceptHostKey(d, probe.hostKey!, false);
  });
  sftp = new SftpService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    connectionManager: cm,
    emit: () => {},
  });
}, 30_000);

afterAll(async () => {
  await sftp?.shutdown().catch(() => undefined);
  await cm?.shutdown().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
  env?.cleanup();
});

describe("cross-server copy (T10c)", () => {
  it(
    "32 MB file copied between servers with identical SHA-256",
    async () => {
      const srcDir = join(root, "src1");
      mkdirSync(srcDir, { recursive: true });
      const src = join(srcDir, "big.bin");
      writeFileSync(src, randomBytes(32 * 1024 * 1024));
      const dstDir = join(root, "dst1");
      mkdirSync(dstDir, { recursive: true });
      const t = sftp.enqueueCopy({
        sourceServerId: srcId,
        sourcePath: src,
        destinationServerId: dstId,
        destinationDir: dstDir,
      });
      expect(t.direction).toBe("copy");
      const done = await waitDone(t.id);
      expect(done.state).toBe("done");
      expect(sha(join(dstDir, "big.bin"))).toBe(sha(src));
      expect(partFiles(dstDir)).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "same-server copy to another folder works",
    async () => {
      const srcDir = join(root, "src2");
      mkdirSync(srcDir, { recursive: true });
      const src = join(srcDir, "a.txt");
      writeFileSync(src, "same server\n");
      const dstDir = join(root, "dst2");
      mkdirSync(dstDir, { recursive: true });
      const t = sftp.enqueueCopy({
        sourceServerId: srcId,
        sourcePath: src,
        destinationServerId: srcId,
        destinationDir: dstDir,
      });
      expect((await waitDone(t.id)).state).toBe("done");
      expect(readFileSync(join(dstDir, "a.txt"), "utf8")).toBe("same server\n");
    },
    TIMEOUT,
  );

  it(
    "cancel mid-way leaves no destination, no part file, existing destination untouched",
    async () => {
      const srcDir = join(root, "src3");
      mkdirSync(srcDir, { recursive: true });
      const src = join(srcDir, "victim.bin");
      writeFileSync(src, randomBytes(32 * 1024 * 1024));
      const dstDir = join(root, "dst3");
      mkdirSync(dstDir, { recursive: true });
      const existing = join(dstDir, "victim.bin");
      writeFileSync(existing, "ORIGINAL");
      const t = sftp.enqueueCopy({
        sourceServerId: srcId,
        sourcePath: src,
        destinationServerId: dstId,
        destinationDir: dstDir,
        overwrite: true,
      });
      await waitBytes(t.id);
      sftp.cancelTransfer(t.id);
      const done = await waitDone(t.id);
      expect(done.state).toBe("cancelled");
      expect(readFileSync(existing, "utf8")).toBe("ORIGINAL");
      expect(partFiles(dstDir)).toEqual([]);
      expect(existsSync(existing)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "destination permission error is reported with destination named",
    async () => {
      const srcDir = join(root, "src4");
      mkdirSync(srcDir, { recursive: true });
      const src = join(srcDir, "x.bin");
      writeFileSync(src, randomBytes(1024 * 1024));
      const dstDir = join(root, "dst4");
      mkdirSync(dstDir, { recursive: true });
      chmodSync(dstDir, 0o555);
      let done: TransferSnapshot;
      try {
        const t = sftp.enqueueCopy({
          sourceServerId: srcId,
          sourcePath: src,
          destinationServerId: dstId,
          destinationDir: dstDir,
        });
        done = await waitDone(t.id);
      } finally {
        chmodSync(dstDir, 0o755);
      }
      expect(done!.state).toBe("error");
      expect(done!.error?.message).toContain("on destination copy-dst:");
      expect(done!.error?.message).not.toContain(dstId);
      expect(partFiles(dstDir)).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "folders are rejected",
    async () => {
      const dir = join(root, "src5");
      mkdirSync(dir, { recursive: true });
      const t = sftp.enqueueCopy({
        sourceServerId: srcId,
        sourcePath: dir,
        destinationServerId: dstId,
        destinationDir: root,
      });
      const done = await waitDone(t.id);
      expect(done.state).toBe("error");
      expect(done.error?.message).toContain("source");
    },
    TIMEOUT,
  );
});
