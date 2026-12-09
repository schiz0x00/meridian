import { describe, expect, it } from "vitest";
import {
  decodeUtf8Chunk,
  isBinaryContent,
  isLogPath,
  removeBookmarkById,
  sideErrorMessage,
  sniffImageMime,
  upsertBookmark,
  upsertRecent,
  MAX_BOOKMARKS_PER_SERVER,
} from "../../src/main/sftp/service";
import { createLatestRequestGate } from "../../src/renderer/src/lib/files";
import type { SftpBookmark } from "../../src/shared/types";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

describe("sniffImageMime", () => {
  it("detects each supported magic-byte type", () => {
    expect(sniffImageMime(PNG)).toBe("image/png");
    expect(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe(
      "image/jpeg",
    );
    expect(sniffImageMime(Buffer.from("GIF89a....", "ascii"))).toBe("image/gif");
    expect(sniffImageMime(Buffer.from("GIF87a....", "ascii"))).toBe("image/gif");
    const webp = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      Buffer.alloc(4),
      Buffer.from("WEBP", "ascii"),
    ]);
    expect(sniffImageMime(webp)).toBe("image/webp");
    expect(sniffImageMime(Buffer.from("BM....", "ascii"))).toBe("image/bmp");
    expect(sniffImageMime(Buffer.from([0, 0, 1, 0, 9]))).toBe("image/x-icon");
  });
  it("SVG is never an image", () => {
    expect(
      sniffImageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')),
    ).toBeNull();
    expect(sniffImageMime(Buffer.from('<?xml version="1.0"?><svg></svg>'))).toBeNull();
  });
  it("a text file with a .png name is not an image", () => {
    expect(
      sniffImageMime(Buffer.from("<html><script>alert(1)</script></html>")),
    ).toBeNull();
    expect(sniffImageMime(Buffer.from("hello world\n"))).toBeNull();
  });
  it("truncated headers are not images", () => {
    expect(sniffImageMime(Buffer.from([0x89, 0x50]))).toBeNull();
    expect(sniffImageMime(Buffer.from([0xff, 0xd8]))).toBeNull();
    expect(sniffImageMime(Buffer.from("RIFF"))).toBeNull();
    expect(sniffImageMime(Buffer.alloc(0))).toBeNull();
    expect(sniffImageMime(Buffer.from([0, 0, 1]))).toBeNull();
  });
});

describe("binary detection", () => {
  it("NUL in first 8KB is binary, plain text is not", () => {
    expect(isBinaryContent(Buffer.from("a\0b"))).toBe(true);
    expect(isBinaryContent(Buffer.from("hello\nworld\n"))).toBe(false);
    expect(isBinaryContent(Buffer.alloc(0))).toBe(false);
  });
  it("log paths", () => {
    expect(isLogPath("/var/log/syslog")).toBe(true);
    expect(isLogPath("/tmp/app.log")).toBe(true);
    expect(isLogPath("/tmp/app.txt")).toBe(false);
  });
});

describe("decodeUtf8Chunk (r1: never split a multi-byte character)", () => {
  it("leaves an incomplete trailing sequence unconsumed", () => {
    const full = Buffer.from("héllo 🌍 world", "utf8");
    // Cut inside the 4-byte emoji at the end of the first chunk.
    const emojiStart = full.indexOf(0xf0);
    const chunk = full.subarray(0, emojiStart + 2);
    const { text, consumed } = decodeUtf8Chunk(Buffer.from(chunk));
    expect(consumed).toBe(emojiStart);
    expect(text).toBe("héllo ");
    // The carried-over bytes complete the character in the next chunk.
    const rest = decodeUtf8Chunk(Buffer.from(full.subarray(consumed)));
    expect(rest.text).toBe("🌍 world");
    expect(rest.consumed).toBe(full.length - consumed);
  });
  it("consumes the whole buffer for plain ASCII", () => {
    const buf = Buffer.from("plain ascii\n");
    expect(decodeUtf8Chunk(buf)).toEqual({
      text: "plain ascii\n",
      consumed: buf.length,
    });
  });
});

describe("sideErrorMessage (r1: server name, never id)", () => {
  it("formats permission errors as 'Permission denied on destination <name>: <path>'", () => {
    const err = Object.assign(new Error("Permission denied"), { code: 3 });
    const named = sideErrorMessage(
      err,
      "destination",
      "web-02",
      "/srv/data/payload.dat",
    );
    expect(named.code).toBe("PERMISSION_DENIED");
    expect(named.message).toBe(
      "Permission denied on destination web-02: /srv/data/payload.dat",
    );
  });
});

describe("createLatestRequestGate (r1: latest request wins)", () => {
  it("only the newest token is current; invalidate stales in-flight work", () => {
    const gate = createLatestRequestGate();
    const first = gate.begin();
    expect(gate.isCurrent(first)).toBe(true);
    const second = gate.begin();
    expect(gate.isCurrent(first)).toBe(false);
    expect(gate.isCurrent(second)).toBe(true);
    // User types while `second` is in flight: its response must be ignored.
    gate.invalidate();
    expect(gate.isCurrent(second)).toBe(false);
    const third = gate.begin();
    expect(gate.isCurrent(third)).toBe(true);
  });
});

function bm(i: number, over: Partial<SftpBookmark> = {}): SftpBookmark {
  return {
    id: `id-${i}`,
    serverId: "s1",
    path: `/p/${i}`,
    name: `n${i}`,
    kind: "folder",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

describe("bookmark/recent reducers", () => {
  it("upsert dedups by server+path and preserves id/createdAt on rename", () => {
    const one = upsertBookmark([], bm(1));
    const renamed = upsertBookmark(one, bm(99, { path: "/p/1", name: "new name" }));
    expect(renamed).toHaveLength(1);
    expect(renamed[0]!.id).toBe("id-1");
    expect(renamed[0]!.name).toBe("new name");
  });
  it("enforces 100 bookmarks per server", () => {
    let list: SftpBookmark[] = [];
    for (let i = 0; i < MAX_BOOKMARKS_PER_SERVER; i += 1)
      list = upsertBookmark(list, bm(i));
    expect(list).toHaveLength(100);
    expect(() => upsertBookmark(list, bm(1000))).toThrow(/limit/);
    // Another server is unaffected.
    expect(upsertBookmark(list, bm(1001, { serverId: "s2" }))).toHaveLength(101);
  });
  it("remove by id is server-scoped", () => {
    const list = [bm(1), bm(2, { serverId: "s2" })];
    expect(removeBookmarkById(list, "s1", "id-1")).toEqual([bm(2, { serverId: "s2" })]);
  });
  it("recents: most-recent-first, dedup, cap 20 per server", () => {
    let list = upsertRecent([], {
      serverId: "s1",
      path: "/a",
      kind: "file",
      openedAt: "2026-01-01T00:00:00.000Z",
    });
    list = upsertRecent(list, {
      serverId: "s1",
      path: "/b",
      kind: "folder",
      openedAt: "2026-01-02T00:00:00.000Z",
    });
    list = upsertRecent(list, {
      serverId: "s1",
      path: "/a",
      kind: "file",
      openedAt: "2026-01-03T00:00:00.000Z",
    });
    expect(list.map((x) => x.path)).toEqual(["/a", "/b"]);
    for (let i = 0; i < 25; i += 1) {
      list = upsertRecent(list, {
        serverId: "s1",
        path: `/r/${i}`,
        kind: "file",
        openedAt: "2026-01-03T00:00:00.000Z",
      });
    }
    expect(list.filter((x) => x.serverId === "s1")).toHaveLength(20);
    expect(list[0]!.path).toBe("/r/24");
  });
});
