import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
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

const TIMEOUT = 30_000;

/**
 * The local sshd serves this same machine, so the "remote" root is a temp
 * directory created here and removed in afterAll. Every remote path used
 * below lives inside `root` (plus `secondDir`, the symlink-target fixture
 * for the recursive-delete test).
 */
let env: TestEnv;
let connectionManager: ConnectionManager;
let sftp: SftpService;
let serverId: string;
let root: string;
let secondDir: string;
const transferEvents: TransferSnapshot[] = [];

function baseInput(overrides: Partial<ServerInput> = {}): ServerInput {
  return {
    name: "fixture",
    host: SSHD_HOST,
    port: SSHD_PORT,
    username: SSHD_USER,
    authType: "key",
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
    ...overrides,
  };
}

function freshDir(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toMatchObject({ code });
}

async function expectReject(
  promise: Promise<unknown>,
  code: string,
  messagePart: string,
): Promise<void> {
  const error: unknown = await promise.catch((e: unknown) => e);
  expect(error).toMatchObject({ code });
  expect((error as Error).message).toContain(messagePart);
}

function partFilesIn(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.includes(".meridian-part-"));
}

function tempFilesIn(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.startsWith(".meridian-tmp-"));
}

function sha256OfFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

async function waitForTransferBytes(id: string): Promise<void> {
  const deadline = Date.now() + 25_000;
  for (;;) {
    const found = sftp.transfers().find((t) => t.id === id);
    if (found && found.bytesDone > 0) return;
    if (Date.now() > deadline) throw new Error(`transfer ${id} made no progress`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function waitForTransfer(id: string): Promise<TransferSnapshot> {
  const deadline = Date.now() + 25_000;
  for (;;) {
    const found = sftp.transfers().find((t) => t.id === id);
    if (
      found &&
      (found.state === "done" || found.state === "error" || found.state === "cancelled")
    ) {
      return found;
    }
    if (Date.now() > deadline) {
      throw new Error(`transfer ${id} did not finish (state=${found?.state})`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

beforeAll(async () => {
  await ensureSshd();
  root = mkdtempSync(join(tmpdir(), "meridian-sftp-"));
  secondDir = mkdtempSync(join(tmpdir(), "meridian-sftp-linktarget-"));

  env = createTestEnv();
  connectionManager = new ConnectionManager({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    connectTimeoutMs: 4000,
    idleMs: 60_000,
  });
  const inventory = new InventoryService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: () => {},
    connectionManager,
    connectTimeoutMs: 4000,
  });
  const keys = new KeyService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    emit: () => {},
    connectionManager,
  });

  const imported = keys.import({
    name: "fixture",
    privateKey: readFixturePrivateKey(),
  });
  const server = inventory.createServer(
    baseInput({ keyId: imported.id, name: "sftp" }),
  );
  serverId = server.id;

  // Trust the fixture host key (probe -> accept), as in ssh-foundation.test.
  const probe = await inventory.probeServer({
    ...baseInput({ keyId: imported.id, name: "sftp" }),
    serverId: server.id,
  });
  expect(probe.hostKey).not.toBeNull();
  env.store.update((draft) => {
    draft.knownHosts = acceptHostKey(draft, probe.hostKey!, false);
  });

  sftp = new SftpService({
    store: env.store,
    secrets: env.secrets,
    logger: noopLogger,
    connectionManager,
    emit: (event) => {
      if (event.type === "sftp:transfer") transferEvents.push({ ...event.transfer });
    },
  });
}, 30_000);

afterAll(async () => {
  await sftp?.shutdown().catch(() => undefined);
  await connectionManager?.shutdown().catch(() => undefined);
  rmSync(root, { recursive: true, force: true });
  rmSync(secondDir, { recursive: true, force: true });
  env?.cleanup();
});

describe("SFTP service against local sshd", () => {
  it(
    "home() returns the realpath of '.'",
    async () => {
      const home = await sftp.home(serverId);
      expect(home.startsWith("/")).toBe(true);
      expect(home.length).toBeGreaterThan(1);
      expect(home.endsWith("/")).toBe(false);
    },
    TIMEOUT,
  );

  it(
    "mkdir + writeText(create) -> readText round-trips UTF-8; stat agrees",
    async () => {
      const dir = join(root, "roundtrip");
      await sftp.mkdir(serverId, dir);
      await expectCode(sftp.mkdir(serverId, dir), "CONFLICT");
      const file = join(dir, "héllo.txt");
      const content = "héllo 🌍 こんにちは\nsecond line\n";
      const created = await sftp.writeText(serverId, file, content, { create: true });
      expect(created.type).toBe("file");
      expect(created.size).toBe(Buffer.byteLength(content, "utf8"));
      expect(created.path).toBe(file);

      const read = await sftp.readText(serverId, file);
      expect(read.content).toBe(content);
      expect(read.size).toBe(Buffer.byteLength(content, "utf8"));
      expect(read.modifiedAt).toBe(created.modifiedAt);

      const st = await sftp.stat(serverId, file);
      expect(st.name).toBe("héllo.txt");
      expect(st.size).toBe(read.size);
      expect(st.type).toBe("file");
    },
    TIMEOUT,
  );

  it(
    "list/stat resolve symlink target types; broken links leave it undefined",
    async () => {
      const dir = freshDir("linktypes");
      const targetDir = join(dir, "target-dir");
      const targetFile = join(dir, "target.txt");
      mkdirSync(targetDir);
      writeFileSync(targetFile, "target\n");
      symlinkSync(targetDir, join(dir, "link-to-dir"), "dir");
      symlinkSync(targetFile, join(dir, "link-to-file"), "file");
      symlinkSync(join(dir, "missing"), join(dir, "broken-link"), "file");

      const listing = await sftp.list(serverId, dir);
      const byName = new Map(listing.entries.map((e) => [e.name, e]));

      const dirLink = byName.get("link-to-dir")!;
      expect(dirLink.type).toBe("symlink");
      expect(dirLink.linkTargetType).toBe("directory");
      expect(dirLink.linkTarget).toContain("target-dir");

      const fileLink = byName.get("link-to-file")!;
      expect(fileLink.type).toBe("symlink");
      expect(fileLink.linkTargetType).toBe("file");

      const broken = byName.get("broken-link")!;
      expect(broken.type).toBe("symlink");
      expect(broken.linkTargetType).toBeUndefined();

      // The plain targets are not symlinks and carry no linkTargetType.
      expect(byName.get("target-dir")!.linkTargetType).toBeUndefined();
      expect(byName.get("target.txt")!.linkTargetType).toBeUndefined();

      const statDirLink = await sftp.stat(serverId, join(dir, "link-to-dir"));
      expect(statDirLink.type).toBe("symlink");
      expect(statDirLink.linkTargetType).toBe("directory");

      const statBroken = await sftp.stat(serverId, join(dir, "broken-link"));
      expect(statBroken.type).toBe("symlink");
      expect(statBroken.linkTargetType).toBeUndefined();
    },
    TIMEOUT,
  );

  it(
    "writeText preserves the existing file mode",
    async () => {
      const dir = freshDir("modekeep");
      const file = join(dir, "a.txt");
      await sftp.writeText(serverId, file, "one", { create: true });
      await sftp.chmod(serverId, file, 0o600);
      await sftp.writeText(serverId, file, "two-two");
      const st = await sftp.stat(serverId, file);
      expect(st.mode & 0o777).toBe(0o600);
      expect((await sftp.readText(serverId, file)).content).toBe("two-two");
    },
    TIMEOUT,
  );

  it(
    "create:true on an existing file fails with CONFLICT",
    async () => {
      const dir = freshDir("conflict-create");
      const file = join(dir, "a.txt");
      await sftp.writeText(serverId, file, "first", { create: true });
      await expectCode(
        sftp.writeText(serverId, file, "second", { create: true }),
        "CONFLICT",
      );
      expect((await sftp.readText(serverId, file)).content).toBe("first");
    },
    TIMEOUT,
  );

  it(
    "stale expectedModifiedAt fails with CONFLICT; fresh one succeeds",
    async () => {
      const dir = freshDir("conflict-mtime");
      const file = join(dir, "a.txt");
      const created = await sftp.writeText(serverId, file, "v1", { create: true });
      // Move the remote mtime forward (same machine) so the stale stamp differs.
      const later = new Date(Date.parse(created.modifiedAt) + 10_000);
      utimesSync(file, later, later);
      await expectCode(
        sftp.writeText(serverId, file, "v2", {
          expectedModifiedAt: created.modifiedAt,
        }),
        "CONFLICT",
      );
      const fresh = await sftp.stat(serverId, file);
      await sftp.writeText(serverId, file, "v2", {
        expectedModifiedAt: fresh.modifiedAt,
      });
      expect((await sftp.readText(serverId, file)).content).toBe("v2");
    },
    TIMEOUT,
  );

  it(
    "list reports types/sizes, dirs first then case-insensitive, symlinks with target",
    async () => {
      const dir = freshDir("listing");
      await sftp.mkdir(serverId, join(dir, "Beta"));
      await sftp.mkdir(serverId, join(dir, "alpha"));
      await sftp.writeText(serverId, join(dir, "Zebra.txt"), "zebra-content", {
        create: true,
      });
      await sftp.writeText(serverId, join(dir, "apple.txt"), "apple", { create: true });
      symlinkSync(secondDir, join(dir, "linkdir"), "dir");

      const listing = await sftp.list(serverId, dir);
      expect(listing.path).toBe(dir);
      expect(listing.entries.map((e) => e.name)).toEqual([
        "alpha",
        "Beta",
        "apple.txt",
        "linkdir",
        "Zebra.txt",
      ]);
      const byName = new Map(listing.entries.map((e) => [e.name, e]));
      expect(byName.get("alpha")?.type).toBe("directory");
      expect(byName.get("Zebra.txt")?.type).toBe("file");
      expect(byName.get("Zebra.txt")?.size).toBe(Buffer.byteLength("zebra-content"));
      expect(byName.get("apple.txt")?.size).toBe(5);
      expect(byName.get("linkdir")?.type).toBe("symlink");
      expect(byName.get("linkdir")?.linkTarget).toBe(secondDir);
      expect(byName.get("linkdir")?.path).toBe(join(dir, "linkdir"));
      // uid/gid/mode/modifiedAt are populated
      expect(typeof byName.get("apple.txt")?.uid).toBe("number");
      expect(byName.get("apple.txt")?.modifiedAt.length).toBeGreaterThan(0);

      // stat on the symlink itself does not follow it
      const linkStat = await sftp.stat(serverId, join(dir, "linkdir"));
      expect(linkStat.type).toBe("symlink");
      expect(linkStat.linkTarget).toBe(secondDir);
    },
    TIMEOUT,
  );

  it(
    "rename moves a file",
    async () => {
      const dir = freshDir("rename");
      const from = join(dir, "before.txt");
      const to = join(dir, "after.txt");
      await sftp.writeText(serverId, from, "renameme", { create: true });
      await sftp.rename(serverId, from, to);
      await expectCode(sftp.stat(serverId, from), "SFTP_NOT_FOUND");
      expect((await sftp.readText(serverId, to)).content).toBe("renameme");

      // Rename onto an existing destination: CONFLICT, nothing overwritten.
      const other = join(dir, "other.txt");
      await sftp.writeText(serverId, other, "other-content", { create: true });
      await expectReject(
        sftp.rename(serverId, other, to),
        "CONFLICT",
        "Destination already exists",
      );
      expect((await sftp.readText(serverId, to)).content).toBe("renameme");
      expect((await sftp.readText(serverId, other)).content).toBe("other-content");
    },
    TIMEOUT,
  );

  it(
    "chmod is visible in stat",
    async () => {
      const dir = freshDir("chmod");
      const file = join(dir, "a.txt");
      await sftp.writeText(serverId, file, "x", { create: true });
      await sftp.chmod(serverId, file, 0o640);
      const st = await sftp.stat(serverId, file);
      expect(st.mode & 0o777).toBe(0o640);
    },
    TIMEOUT,
  );

  it(
    "missing paths fail with SFTP_NOT_FOUND",
    async () => {
      const dir = freshDir("missing");
      await expectCode(sftp.stat(serverId, join(dir, "nope.txt")), "SFTP_NOT_FOUND");
      await expectCode(sftp.list(serverId, join(dir, "nodir")), "SFTP_NOT_FOUND");
      await expectCode(
        sftp.readText(serverId, join(dir, "nope.txt")),
        "SFTP_NOT_FOUND",
      );
    },
    TIMEOUT,
  );

  it(
    "binary files are refused as text (UNSUPPORTED)",
    async () => {
      const dir = freshDir("binary");
      const file = join(dir, "blob.bin");
      writeFileSync(file, Buffer.from([0x00, 0x01, 0xff, 0xfe, 0x61, 0x00]));
      await expectCode(sftp.readText(serverId, file), "UNSUPPORTED");
    },
    TIMEOUT,
  );

  it(
    "files/content over 2 MB are refused (QUOTA)",
    async () => {
      const dir = freshDir("quota");
      const bigFile = join(dir, "big.txt");
      writeFileSync(bigFile, Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
      await expectCode(sftp.readText(serverId, bigFile), "QUOTA");
      await expectCode(
        sftp.writeText(
          serverId,
          join(dir, "big-write.txt"),
          "a".repeat(2 * 1024 * 1024 + 1),
        ),
        "QUOTA",
      );
    },
    TIMEOUT,
  );

  it(
    "recursive remove deletes a tree but never follows symlinks",
    async () => {
      const keep = join(secondDir, "keep.txt");
      writeFileSync(keep, "keep-me");
      const tree = join(root, "tree");
      mkdirSync(join(tree, "sub", "deep"), { recursive: true });
      writeFileSync(join(tree, "sub", "deep", "file.txt"), "nested");
      writeFileSync(join(tree, "top.txt"), "top");
      symlinkSync(secondDir, join(tree, "linkdir"), "dir");
      symlinkSync(keep, join(tree, "linkfile"));

      await sftp.remove(serverId, tree, true);
      expect(existsSync(tree)).toBe(false);
      // The symlink target and its contents are untouched.
      expect(existsSync(secondDir)).toBe(true);
      expect(readFileSync(keep, "utf8")).toBe("keep-me");
    },
    TIMEOUT,
  );

  it(
    "non-recursive remove: file unlinks, non-empty dir refused, '/' refused",
    async () => {
      const dir = freshDir("remove");
      const file = join(dir, "a.txt");
      await sftp.writeText(serverId, file, "bye", { create: true });
      await sftp.remove(serverId, file);
      expect(existsSync(file)).toBe(false);

      const sub = join(dir, "sub");
      await sftp.mkdir(serverId, sub);
      await sftp.writeText(serverId, join(sub, "inner.txt"), "inner", { create: true });
      await expectReject(
        sftp.remove(serverId, sub),
        "CONFLICT",
        "Directory is not empty",
      );

      await expectCode(sftp.remove(serverId, "/", true), "VALIDATION");
    },
    TIMEOUT,
  );

  it(
    "upload then download a 3 MB random file byte-for-byte, with progress events",
    async () => {
      const payload = randomBytes(3 * 1024 * 1024);
      const srcDir = freshDir("up-src");
      const src = join(srcDir, "blob.bin");
      writeFileSync(src, payload);
      const destDir = freshDir("up-dest");

      const upEventsBefore = transferEvents.length;
      const upload = sftp.enqueueUpload(serverId, src, destDir);
      expect(upload.direction).toBe("upload");
      expect(upload.localName).toBe("blob.bin");
      expect(upload.remotePath).toBe(join(destDir, "blob.bin"));
      const upDone = await waitForTransfer(upload.id);
      expect(upDone.state).toBe("done");
      expect(upDone.bytesTotal).toBe(payload.length);
      expect(upDone.bytesDone).toBe(payload.length);
      expect(readFileSync(join(destDir, "blob.bin")).equals(payload)).toBe(true);

      const dlDir = freshDir("dl-dest");
      const dlLocal = join(dlDir, "blob.bin");
      const download = sftp.enqueueDownload(
        serverId,
        join(destDir, "blob.bin"),
        dlLocal,
      );
      const dlDone = await waitForTransfer(download.id);
      expect(dlDone.state).toBe("done");
      expect(readFileSync(dlLocal).equals(payload)).toBe(true);

      // Progress events were emitted for the upload.
      const upEvents = transferEvents
        .slice(upEventsBefore)
        .filter((e) => e.id === upload.id);
      expect(upEvents.some((e) => e.state === "running")).toBe(true);
      expect(upEvents.some((e) => e.bytesDone > 0)).toBe(true);
      const last = upEvents[upEvents.length - 1]!;
      expect(last.state).toBe("done");
      expect(last.bytesDone).toBe(payload.length);
    },
    TIMEOUT,
  );

  it(
    "cancelling a queued transfer marks it cancelled",
    async () => {
      const srcDir = freshDir("cancel-src");
      const src = join(srcDir, "blob.bin");
      writeFileSync(src, randomBytes(3 * 1024 * 1024));
      const d1 = freshDir("cancel-1");
      const d2 = freshDir("cancel-2");
      const d3 = freshDir("cancel-3");

      // Enqueue synchronously: the first two occupy the concurrency slots,
      // the third is still queued when we cancel it in the same tick.
      const t1 = sftp.enqueueUpload(serverId, src, d1);
      const t2 = sftp.enqueueUpload(serverId, src, d2);
      const t3 = sftp.enqueueUpload(serverId, src, d3);
      expect(t3.state).toBe("queued");
      sftp.cancelTransfer(t3.id);

      const cancelled = await waitForTransfer(t3.id);
      expect(cancelled.state).toBe("cancelled");
      expect(await waitForTransfer(t1.id)).toMatchObject({ state: "done" });
      expect(await waitForTransfer(t2.id)).toMatchObject({ state: "done" });
    },
    TIMEOUT,
  );

  it(
    "a transfer with a missing local file ends in state error",
    async () => {
      const dir = freshDir("errdest");
      const t = sftp.enqueueUpload(serverId, join(root, "does-not-exist.bin"), dir);
      const done = await waitForTransfer(t.id);
      expect(done.state).toBe("error");
      expect(done.error?.code).toBe("NOT_FOUND");
    },
    TIMEOUT,
  );

  it(
    "writeText overwrite replaces the inode atomically and leaves no temp files",
    async () => {
      const dir = freshDir("atomic-write");
      const file = join(dir, "a.txt");
      await sftp.writeText(serverId, file, "v1", { create: true });
      const inoBefore = statSync(file).ino;
      await sftp.writeText(serverId, file, "v2-with-more-content");
      expect(statSync(file).ino).not.toBe(inoBefore);
      expect(readFileSync(file, "utf8")).toBe("v2-with-more-content");
      expect(tempFilesIn(dir)).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "writeText through a symlink updates the target, keeps the link and its mode",
    async () => {
      const dir = freshDir("symlink-write");
      const target = join(dir, "real.txt");
      writeFileSync(target, "before-link-write");
      chmodSync(target, 0o640);
      const inoBefore = statSync(target).ino;
      const link = join(dir, "link.txt");
      symlinkSync(target, link);

      const entry = await sftp.writeText(serverId, link, "after-link-write");
      // The returned entry describes the resolved target.
      expect(entry.path).toBe(target);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readlinkSync(link)).toBe(target);
      expect(readFileSync(target, "utf8")).toBe("after-link-write");
      expect(statSync(target).ino).not.toBe(inoBefore);
      expect(statSync(target).mode & 0o777).toBe(0o640);
      expect(tempFilesIn(dir)).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "writeText falls back to in-place writing when the directory is not writable",
    async () => {
      const dir = freshDir("readonly-dir");
      const file = join(dir, "a.txt");
      await sftp.writeText(serverId, file, "v1", { create: true });
      const inoBefore = statSync(file).ino;
      chmodSync(dir, 0o555);
      try {
        // Temp creation must fail (directory not writable), but the existing
        // file itself is writable, so the in-place fallback succeeds.
        await sftp.writeText(serverId, file, "v2-in-place");
      } finally {
        chmodSync(dir, 0o755);
      }
      expect(readFileSync(file, "utf8")).toBe("v2-in-place");
      expect(statSync(file).ino).toBe(inoBefore); // in-place: same inode
      expect(tempFilesIn(dir)).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "a cancelled upload leaves the existing remote file byte-identical and no part file",
    async () => {
      const destDir = freshDir("cancel-up-dest");
      const victim = join(destDir, "victim.bin");
      writeFileSync(victim, "ORIGINAL-REMOTE");
      const srcDir = freshDir("cancel-up-src");
      const src = join(srcDir, "victim.bin");
      writeFileSync(src, randomBytes(32 * 1024 * 1024));

      const t = sftp.enqueueUpload(serverId, src, destDir);
      await waitForTransferBytes(t.id);
      sftp.cancelTransfer(t.id);
      const done = await waitForTransfer(t.id);
      expect(done.state).toBe("cancelled");
      expect(readFileSync(victim, "utf8")).toBe("ORIGINAL-REMOTE");
      expect(partFilesIn(destDir)).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "a cancelled download leaves the existing local file byte-identical and no part file",
    async () => {
      const remoteDir = freshDir("cancel-dl-remote");
      const remote = join(remoteDir, "big.bin");
      writeFileSync(remote, randomBytes(32 * 1024 * 1024));
      const localDir = freshDir("cancel-dl-local");
      const local = join(localDir, "out.bin");
      writeFileSync(local, "ORIGINAL-LOCAL");

      const t = sftp.enqueueDownload(serverId, remote, local);
      await waitForTransferBytes(t.id);
      sftp.cancelTransfer(t.id);
      const done = await waitForTransfer(t.id);
      expect(done.state).toBe("cancelled");
      expect(readFileSync(local, "utf8")).toBe("ORIGINAL-LOCAL");
      expect(partFilesIn(localDir)).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "a failed upload (unwritable remote dir) preserves the existing remote file",
    async () => {
      const destDir = freshDir("err-up-dest");
      const victim = join(destDir, "victim.bin");
      writeFileSync(victim, "ORIGINAL-REMOTE");
      const srcDir = freshDir("err-up-src");
      const src = join(srcDir, "victim.bin");
      writeFileSync(src, randomBytes(1024 * 1024));

      chmodSync(destDir, 0o555);
      let done: TransferSnapshot;
      try {
        const t = sftp.enqueueUpload(serverId, src, destDir);
        done = await waitForTransfer(t.id);
      } finally {
        chmodSync(destDir, 0o755);
      }
      expect(done.state).toBe("error");
      expect(readFileSync(victim, "utf8")).toBe("ORIGINAL-REMOTE");
      expect(partFilesIn(destDir)).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "a failed download (unreadable remote file) preserves the existing local file",
    async () => {
      const remoteDir = freshDir("err-dl-remote");
      const remote = join(remoteDir, "secret.bin");
      writeFileSync(remote, randomBytes(1024 * 1024));
      const localDir = freshDir("err-dl-local");
      const local = join(localDir, "out.bin");
      writeFileSync(local, "ORIGINAL-LOCAL");

      chmodSync(remote, 0o000);
      let done: TransferSnapshot;
      try {
        const t = sftp.enqueueDownload(serverId, remote, local);
        done = await waitForTransfer(t.id);
      } finally {
        chmodSync(remote, 0o644);
      }
      expect(done.state).toBe("error");
      expect(done.error?.code).toBe("PERMISSION_DENIED");
      expect(readFileSync(local, "utf8")).toBe("ORIGINAL-LOCAL");
      expect(partFilesIn(localDir)).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "32 MB upload/download round trip is byte-identical (SHA-256)",
    async () => {
      const srcDir = freshDir("big32-src");
      const src = join(srcDir, "big.bin");
      writeFileSync(src, randomBytes(32 * 1024 * 1024));
      const expected = sha256OfFile(src);

      const destDir = freshDir("big32-dest");
      const up = sftp.enqueueUpload(serverId, src, destDir);
      expect((await waitForTransfer(up.id)).state).toBe("done");
      expect(sha256OfFile(join(destDir, "big.bin"))).toBe(expected);
      expect(partFilesIn(destDir)).toEqual([]);

      const dlDir = freshDir("big32-local");
      const local = join(dlDir, "big.bin");
      const down = sftp.enqueueDownload(serverId, join(destDir, "big.bin"), local);
      expect((await waitForTransfer(down.id)).state).toBe("done");
      expect(sha256OfFile(local)).toBe(expected);
      expect(partFilesIn(dlDir)).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "clearFinishedTransfers drops finished entries",
    async () => {
      sftp.clearFinishedTransfers();
      expect(sftp.transfers()).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "shutdown() closes channels: further ops reject, nothing hangs",
    async () => {
      const other = new SftpService({
        store: env.store,
        secrets: env.secrets,
        logger: noopLogger,
        connectionManager,
        emit: () => {},
      });
      const home = await other.home(serverId);
      expect(home.startsWith("/")).toBe(true);
      await other.shutdown();
      await expectCode(other.home(serverId), "CANCELLED");
      // The shared service is unaffected by the other's shutdown.
      expect((await sftp.home(serverId)).startsWith("/")).toBe(true);
    },
    TIMEOUT,
  );
});
