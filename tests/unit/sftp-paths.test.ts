import { describe, expect, it } from "vitest";
import {
  isBinaryContent,
  mapSftpStatusCode,
  normalizeSftpError,
  sortSftpEntries,
  validateRemotePath,
} from "../../src/main/sftp/service";
import { MeridianError } from "../../src/shared/ipc";
import type { SftpEntry } from "../../src/shared/types";

function entry(name: string, type: SftpEntry["type"]): SftpEntry {
  return {
    name,
    path: `/x/${name}`,
    type,
    size: type === "file" ? 10 : 0,
    mode: 0o644,
    uid: 1000,
    gid: 1000,
    modifiedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("validateRemotePath", () => {
  it("normalises redundant separators, dot segments and trailing slash", () => {
    expect(validateRemotePath("/a//b///c")).toBe("/a/b/c");
    expect(validateRemotePath("/a/./b/../c")).toBe("/a/c");
    expect(validateRemotePath("/a/b/")).toBe("/a/b");
    expect(validateRemotePath("/")).toBe("/");
    expect(validateRemotePath("/tmp/meridian-sftp-x")).toBe("/tmp/meridian-sftp-x");
  });

  it("rejects empty, relative, NUL-containing and overlong paths", () => {
    expect(() => validateRemotePath("")).toThrow(MeridianError);
    expect(() => validateRemotePath("relative/path")).toThrow(/absolute/);
    expect(() => validateRemotePath("/a\0b")).toThrow(/NUL/);
    expect(() => validateRemotePath(`/${"a".repeat(4096)}`)).toThrow(/4096/);
    // exactly at limit is fine after leading slash (4096 chars total)
    expect(validateRemotePath(`/${"a".repeat(4095)}`).length).toBe(4096);
  });

  it("throws MeridianError with VALIDATION code", () => {
    try {
      validateRemotePath("nope");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MeridianError);
      expect((error as MeridianError).code).toBe("VALIDATION");
    }
  });
});

describe("SFTP status-code / error mapping", () => {
  it("maps numeric ssh2 status codes", () => {
    expect(mapSftpStatusCode(2)).toBe("SFTP_NOT_FOUND");
    expect(mapSftpStatusCode(3)).toBe("PERMISSION_DENIED");
    expect(mapSftpStatusCode(8)).toBe("UNSUPPORTED");
    expect(mapSftpStatusCode(6)).toBe("NETWORK");
    expect(mapSftpStatusCode(7)).toBe("NETWORK");
    expect(mapSftpStatusCode(0)).toBeNull();
  });

  it("maps errors carrying numeric codes, with context", () => {
    const notFound = Object.assign(new Error("No such file"), { code: 2 });
    const mapped = normalizeSftpError(notFound, "/missing");
    expect(mapped.code).toBe("SFTP_NOT_FOUND");
    expect(mapped.message).toContain("/missing");

    const denied = Object.assign(new Error("Permission denied"), { code: 3 });
    expect(normalizeSftpError(denied).code).toBe("PERMISSION_DENIED");
  });

  it("maps FAILURE messages mentioning existence to CONFLICT", () => {
    const exists = Object.assign(new Error("Failure"), { code: 4 });
    // message-based path
    expect(normalizeSftpError(new Error("File exists")).code).toBe("CONFLICT");
    expect(normalizeSftpError(new Error("already exists")).code).toBe("CONFLICT");
    void exists;
  });

  it("maps message-only errors and passes MeridianErrors through", () => {
    expect(normalizeSftpError(new Error("No such file")).code).toBe("SFTP_NOT_FOUND");
    expect(normalizeSftpError(new Error("Permission denied")).code).toBe(
      "PERMISSION_DENIED",
    );
    const own = new MeridianError("QUOTA", "too big");
    expect(normalizeSftpError(own)).toBe(own);
    expect(normalizeSftpError(new Error("something odd")).code).toBe("INTERNAL");
    expect(normalizeSftpError(new Error("something odd")).message).toContain(
      "something odd",
    );
  });
});

describe("isBinaryContent", () => {
  it("accepts plain ASCII and UTF-8 text", () => {
    expect(isBinaryContent(Buffer.from("hello world\n"))).toBe(false);
    expect(isBinaryContent(Buffer.from("héllo 🌍 こんにちは"))).toBe(false);
    expect(isBinaryContent(Buffer.alloc(0))).toBe(false);
  });

  it("detects NUL bytes", () => {
    expect(isBinaryContent(Buffer.from([0x61, 0x00, 0x62]))).toBe(true);
  });

  it("detects invalid UTF-8", () => {
    expect(isBinaryContent(Buffer.from([0xff, 0xfe, 0x61, 0x62]))).toBe(true);
    expect(isBinaryContent(Buffer.from([0x80, 0x80, 0x80]))).toBe(true);
  });

  it("only samples the first 8 KB", () => {
    const buf = Buffer.concat([Buffer.alloc(8189, 0x61), Buffer.from([0x00])]);
    expect(buf.length).toBe(8190);
    // NUL is inside first 8KB here (offset 8189) -> binary; padding past it fine
    expect(isBinaryContent(buf)).toBe(true);
    const late = Buffer.concat([Buffer.alloc(8192, 0x61), Buffer.from([0x00])]);
    expect(isBinaryContent(late)).toBe(false);
  });
});

describe("sortSftpEntries", () => {
  it("puts directories first, then case-insensitive name order", () => {
    const sorted = sortSftpEntries([
      entry("Zebra.txt", "file"),
      entry("Beta", "directory"),
      entry("apple.txt", "file"),
      entry("alpha", "directory"),
      entry("Link", "symlink"),
      entry("banana.txt", "file"),
    ]);
    expect(sorted.map((e) => e.name)).toEqual([
      "alpha",
      "Beta",
      "apple.txt",
      "banana.txt",
      "Link",
      "Zebra.txt",
    ]);
  });

  it("does not mutate the input array", () => {
    const input = [entry("b.txt", "file"), entry("a.txt", "file")];
    const sorted = sortSftpEntries(input);
    expect(input.map((e) => e.name)).toEqual(["b.txt", "a.txt"]);
    expect(sorted.map((e) => e.name)).toEqual(["a.txt", "b.txt"]);
  });
});
