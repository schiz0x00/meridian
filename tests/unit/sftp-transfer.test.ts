import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  pipelinedDownload,
  pipelinedUpload,
  type PipelinedSftp,
} from "../../src/main/sftp/service";
import { MeridianError } from "../../src/shared/ipc";

/* -------------------------------------------------------------------------- */
/* Fake SFTP: 25 ms latency per request, optional short reads.                 */
/* -------------------------------------------------------------------------- */

const LATENCY_MS = 25;
const SIZE = 8 * 1024 * 1024;

function pattern(size: number): Buffer {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) buf[i] = i % 251;
  return buf;
}

class FakeSftp implements PipelinedSftp {
  readonly files = new Map<string, Buffer>();
  readRequests = 0;
  writeRequests = 0;
  /** Cap bytes returned per read, to exercise short-read handling. */
  maxReadBytes = Number.POSITIVE_INFINITY;
  private readonly handles = new Map<string, { path: string; mode: string }>();
  private counter = 0;

  private delay(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
  }

  open(
    path: string,
    mode: string,
    callback: (err: Error | undefined, handle: Buffer) => void,
  ): void {
    void this.delay().then(() => {
      if (mode.includes("r") && !this.files.has(path)) {
        const err = Object.assign(new Error("No such file"), { code: 2 });
        callback(err, Buffer.alloc(0));
        return;
      }
      if (mode === "w") this.files.set(path, Buffer.alloc(0));
      this.counter += 1;
      const id = `h${this.counter}`;
      this.handles.set(id, { path, mode });
      callback(undefined, Buffer.from(id));
    });
  }

  read(
    handle: Buffer,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
    callback: (err: Error | undefined, bytesRead: number) => void,
  ): void {
    this.readRequests += 1;
    void this.delay().then(() => {
      const entry = this.handles.get(handle.toString());
      const data = entry ? this.files.get(entry.path) : undefined;
      if (!entry || !data) {
        callback(Object.assign(new Error("bad handle"), { code: 4 }), 0);
        return;
      }
      const wanted = Math.min(length, this.maxReadBytes);
      const available = Math.max(0, Math.min(wanted, data.length - position));
      data.copy(buffer, offset, position, position + available);
      callback(undefined, available);
    });
  }

  write(
    handle: Buffer,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
    callback: (err?: Error | null) => void,
  ): void {
    this.writeRequests += 1;
    void this.delay().then(() => {
      const entry = this.handles.get(handle.toString());
      if (!entry) {
        callback(Object.assign(new Error("bad handle"), { code: 4 }));
        return;
      }
      const current = this.files.get(entry.path) ?? Buffer.alloc(0);
      const needed = position + length;
      const next =
        current.length >= needed
          ? current
          : Buffer.concat([current, Buffer.alloc(needed - current.length)]);
      buffer.copy(next, position, offset, offset + length);
      this.files.set(entry.path, next);
      callback(null);
    });
  }

  close(handle: Buffer, callback: (err?: Error | null) => void): void {
    void this.delay().then(() => {
      this.handles.delete(handle.toString());
      callback(null);
    });
  }
}

let dir: string;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function makeDir(): string {
  dir = mkdtempSync(join(tmpdir(), "meridian-sftp-engine-"));
  return dir;
}

describe("pipelined transfer engine against a 25 ms-latency fake SFTP", () => {
  it("8 MB download (with short reads) finishes < 1.5 s with correct content", async () => {
    const fake = new FakeSftp();
    fake.maxReadBytes = 16 * 1024;
    fake.files.set("/remote/blob.bin", pattern(SIZE));
    const localDir = makeDir();
    const part = join(localDir, "blob.bin.part");
    let progress = 0;
    const started = Date.now();
    await pipelinedDownload(fake, "/remote/blob.bin", part, {
      total: SIZE,
      isCancelled: () => false,
      onProgress: (n) => {
        progress += n;
      },
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(1500);
    expect(progress).toBe(SIZE);
    expect(readFileSync(part)).toEqual(pattern(SIZE));
    // Many requests were issued, but pipelined: far fewer than sequential
    // round trips (512 reads / 32 in flight ~= 16 rounds).
    expect(fake.readRequests).toBeGreaterThan(256);
  }, 10_000);

  it("8 MB upload finishes < 1.5 s with correct content", async () => {
    const fake = new FakeSftp();
    const localDir = makeDir();
    const src = join(localDir, "blob.bin");
    writeFileSync(src, pattern(SIZE));
    let progress = 0;
    const started = Date.now();
    await pipelinedUpload(fake, src, "/remote/blob.bin", {
      total: SIZE,
      isCancelled: () => false,
      onProgress: (n) => {
        progress += n;
      },
    });
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(1500);
    expect(progress).toBe(SIZE);
    expect(fake.files.get("/remote/blob.bin")).toEqual(pattern(SIZE));
    expect(fake.writeRequests).toBe(256); // 8 MB / 32 KB chunks
  }, 10_000);

  it("cancel stops issuing new read requests", async () => {
    const fake = new FakeSftp();
    fake.files.set("/remote/blob.bin", pattern(SIZE));
    const localDir = makeDir();
    const part = join(localDir, "blob.bin.part");
    let cancelled = false;
    const pending = pipelinedDownload(fake, "/remote/blob.bin", part, {
      total: SIZE,
      isCancelled: () => cancelled,
      onProgress: () => undefined,
    });
    // Let a few windows of requests go out, then cancel.
    await new Promise((r) => setTimeout(r, 120));
    cancelled = true;
    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    const requestsAtSettle = fake.readRequests;
    await new Promise((r) => setTimeout(r, 100));
    expect(fake.readRequests).toBe(requestsAtSettle);
    // And it stopped well short of the whole file.
    expect(requestsAtSettle).toBeLessThan(256);
  }, 10_000);

  it("cancel stops issuing new write requests", async () => {
    const fake = new FakeSftp();
    const localDir = makeDir();
    const src = join(localDir, "blob.bin");
    writeFileSync(src, pattern(SIZE));
    let cancelled = false;
    const pending = pipelinedUpload(fake, src, "/remote/blob.bin", {
      total: SIZE,
      isCancelled: () => cancelled,
      onProgress: () => undefined,
    });
    await new Promise((r) => setTimeout(r, 120));
    cancelled = true;
    await expect(pending).rejects.toBeInstanceOf(MeridianError);
    const requestsAtSettle = fake.writeRequests;
    await new Promise((r) => setTimeout(r, 100));
    expect(fake.writeRequests).toBe(requestsAtSettle);
    expect(requestsAtSettle).toBeLessThan(256);
  }, 10_000);
});
