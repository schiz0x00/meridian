import { describe, expect, it } from "vitest";
import type { SftpEntry, TransferSnapshot } from "../../src/shared/types";
import {
  aggregateTransfers,
  baseName,
  breadcrumbs,
  computeWindow,
  isBrokenSymlink,
  isSymlinkToDirectory,
  detectLanguage,
  entryIconKind,
  estimateEtaSeconds,
  estimateSpeed,
  filterEntries,
  findExistingNames,
  isFileDrag,
  isFileDragTypes,
  resolveDropFolder,
  formatModeOctal,
  formatPermissions,
  joinPosix,
  modeToPermissionBits,
  normalizePosixPath,
  parentPath,
  parseAbsolutePath,
  parseModeOctal,
  permissionBitsToMode,
  smoothSpeed,
  sortEntries,
  transferProgress,
  validateNewName,
  visibleEntries,
} from "../../src/renderer/src/lib/files";

function entry(partial: Partial<SftpEntry> & { name: string }): SftpEntry {
  const type = partial.type ?? "file";
  return {
    path: partial.path ?? `/home/test/${partial.name}`,
    type,
    size: partial.size ?? 10,
    mode: partial.mode ?? 0o644,
    uid: partial.uid ?? 1000,
    gid: partial.gid ?? 1000,
    modifiedAt: partial.modifiedAt ?? "2026-01-01T00:00:00.000Z",
    ...(partial.linkTarget !== undefined ? { linkTarget: partial.linkTarget } : {}),
    ...partial,
  };
}

describe("POSIX paths", () => {
  it("normalises root, duplicate slashes, dot and dotdot", () => {
    expect(normalizePosixPath("/")).toBe("/");
    expect(normalizePosixPath("//a//b/")).toBe("/a/b");
    expect(normalizePosixPath("/a/./b/../c")).toBe("/a/c");
    expect(normalizePosixPath("/a/../../b")).toBe("/b");
    expect(normalizePosixPath("/a/b/")).toBe("/a/b");
  });

  it("keeps spaces and unicode in segment names", () => {
    expect(normalizePosixPath("/my dir/café ☕")).toBe("/my dir/café ☕");
    expect(baseName("/my dir/café ☕")).toBe("café ☕");
  });

  it("parent and basename handle root", () => {
    expect(parentPath("/")).toBe("/");
    expect(parentPath("/a")).toBe("/");
    expect(parentPath("/a/b/c")).toBe("/a/b");
    expect(baseName("/")).toBe("/");
    expect(baseName("/a/b.txt")).toBe("b.txt");
  });

  it("joins directories and names", () => {
    expect(joinPosix("/", "a")).toBe("/a");
    expect(joinPosix("/a/b", "c d")).toBe("/a/b/c d");
    expect(joinPosix("/a/b/", "c")).toBe("/a/b/c");
  });

  it("builds breadcrumbs from root", () => {
    expect(breadcrumbs("/")).toEqual([{ label: "/", path: "/" }]);
    expect(breadcrumbs("/a/b c")).toEqual([
      { label: "/", path: "/" },
      { label: "a", path: "/a" },
      { label: "b c", path: "/a/b c" },
    ]);
  });

  it("parses typed paths and rejects relative/empty/NUL", () => {
    expect(parseAbsolutePath("/a//b/")).toEqual({ ok: true, path: "/a/b" });
    expect(parseAbsolutePath("relative/path").ok).toBe(false);
    expect(parseAbsolutePath("").ok).toBe(false);
    expect(parseAbsolutePath("/a\0b").ok).toBe(false);
    expect(parseAbsolutePath("  /spaced  ")).toEqual({ ok: true, path: "/spaced" });
  });
});

describe("sorting and filtering", () => {
  const entries = [
    entry({ name: "zeta.txt", size: 5 }),
    entry({ name: "Alpha", type: "directory", size: 0 }),
    entry({ name: "beta.txt", size: 50, modifiedAt: "2026-06-01T00:00:00.000Z" }),
    entry({ name: ".hidden", size: 1 }),
    entry({ name: "Gamma", type: "directory", size: 0 }),
    entry({ name: "link", type: "symlink", linkTarget: "/elsewhere" }),
  ];

  it("puts directories first, then case-insensitive name", () => {
    const sorted = sortEntries(entries, "name", "asc");
    expect(sorted.map((e) => e.name)).toEqual([
      "Alpha",
      "Gamma",
      ".hidden",
      "beta.txt",
      "link",
      "zeta.txt",
    ]);
  });

  it("keeps directories first when descending by name", () => {
    const sorted = sortEntries(entries, "name", "desc");
    expect(sorted.slice(0, 2).map((e) => e.type)).toEqual(["directory", "directory"]);
    expect(sorted[2]?.name).toBe("zeta.txt");
  });

  it("sorts by size and modified within type groups", () => {
    expect(
      sortEntries(entries, "size", "asc")
        .filter((e) => e.type === "file")
        .map((e) => e.name),
    ).toEqual([".hidden", "zeta.txt", "beta.txt"]);
    expect(
      sortEntries(entries, "modified", "desc").filter((e) => e.type === "file")[0]
        ?.name,
    ).toBe("beta.txt");
  });

  it("does not mutate the input array", () => {
    const copy = [...entries];
    sortEntries(entries, "size", "desc");
    expect(entries).toEqual(copy);
  });

  it("hides dotfiles unless showHidden, and applies the text filter", () => {
    expect(
      filterEntries(entries, { filter: "", showHidden: false }).map((e) => e.name),
    ).not.toContain(".hidden");
    expect(
      filterEntries(entries, { filter: "", showHidden: true }).map((e) => e.name),
    ).toContain(".hidden");
    expect(
      filterEntries(entries, { filter: "TA", showHidden: true }).map((e) => e.name),
    ).toEqual(["zeta.txt", "beta.txt"]);
  });

  it("visibleEntries composes filter then sort", () => {
    const visible = visibleEntries(entries, {
      filter: "",
      showHidden: false,
      sortKey: "name",
      sortDir: "asc",
    });
    expect(visible.map((e) => e.name)).toEqual([
      "Alpha",
      "Gamma",
      "beta.txt",
      "link",
      "zeta.txt",
    ]);
  });
});

describe("permissions", () => {
  it("formats mode bits including special bits", () => {
    expect(formatPermissions(0o755, "directory")).toBe("drwxr-xr-x");
    expect(formatPermissions(0o644, "file")).toBe("-rw-r--r--");
    expect(formatPermissions(0o4755, "file")).toBe("-rwsr-xr-x");
    expect(formatPermissions(0o2644, "file")).toBe("-rw-r-Sr--");
    expect(formatPermissions(0o1777, "directory")).toBe("drwxrwxrwt");
    expect(formatPermissions(0o777, "symlink")).toBe("lrwxrwxrwx");
    expect(formatPermissions(0o000, "file")).toBe("----------");
  });

  it("round-trips the checkbox model", () => {
    for (const mode of [0o755, 0o644, 0o600, 0o4755, 0o2750, 0o1777, 0o000, 0o7777]) {
      expect(permissionBitsToMode(modeToPermissionBits(mode))).toBe(mode);
    }
  });

  it("maps individual bits correctly", () => {
    const bits = modeToPermissionBits(0o751);
    expect(bits.owner).toEqual({ read: true, write: true, execute: true });
    expect(bits.group).toEqual({ read: true, write: false, execute: true });
    expect(bits.other).toEqual({ read: false, write: false, execute: true });
    expect(bits.setuid).toBe(false);
    expect(bits.sticky).toBe(false);
  });

  it("formats and parses octal fields", () => {
    expect(formatModeOctal(0o755)).toBe("755");
    expect(formatModeOctal(0o644)).toBe("644");
    expect(formatModeOctal(0o4755)).toBe("4755");
    expect(parseModeOctal("755")).toBe(0o755);
    expect(parseModeOctal("0644")).toBe(0o644);
    expect(parseModeOctal("4755")).toBe(0o4755);
    expect(parseModeOctal("888")).toBeNull();
    expect(parseModeOctal("75")).toBeNull();
    expect(parseModeOctal("")).toBeNull();
    expect(parseModeOctal("rwx")).toBeNull();
  });
});

describe("new-name validation", () => {
  it("accepts ordinary names with spaces and unicode", () => {
    expect(validateNewName("my file ☕.txt")).toBeNull();
    expect(validateNewName(".hidden")).toBeNull();
  });

  it("rejects empty, dot segments, slashes, NUL and overlong names", () => {
    expect(validateNewName("")).not.toBeNull();
    expect(validateNewName("   ")).not.toBeNull();
    expect(validateNewName(".")).not.toBeNull();
    expect(validateNewName("..")).not.toBeNull();
    expect(validateNewName("a/b")).not.toBeNull();
    expect(validateNewName("a\0b")).not.toBeNull();
    expect(validateNewName("x".repeat(256))).not.toBeNull();
  });
});

describe("language detection", () => {
  it("maps extensions and special names", () => {
    expect(detectLanguage("app.ts")).toBe("typescript");
    expect(detectLanguage("app.tsx")).toBe("typescript");
    expect(detectLanguage("main.js")).toBe("javascript");
    expect(detectLanguage("data.JSON")).toBe("json");
    expect(detectLanguage("style.scss")).toBe("css");
    expect(detectLanguage("index.html")).toBe("html");
    expect(detectLanguage("README.md")).toBe("markdown");
    expect(detectLanguage("script.py")).toBe("python");
    expect(detectLanguage("query.sql")).toBe("sql");
    expect(detectLanguage("notes.txt")).toBe("plain");
    expect(detectLanguage("Dockerfile")).toBe("plain");
    expect(detectLanguage(".gitignore")).toBe("plain");
    expect(detectLanguage("no-extension")).toBe("plain");
    expect(detectLanguage("/some/dir/file.py")).toBe("python");
  });

  it("classifies entry icons without following symlinks", () => {
    expect(entryIconKind(entry({ name: "d", type: "directory" }))).toBe("folder");
    expect(entryIconKind(entry({ name: "l", type: "symlink" }))).toBe("symlink");
    expect(entryIconKind(entry({ name: "x.ts" }))).toBe("code");
    expect(entryIconKind(entry({ name: "x.txt" }))).toBe("file");
    expect(entryIconKind(entry({ name: "dev", type: "other" }))).toBe("other");
  });
});

describe("transfer maths", () => {
  function transfer(partial: Partial<TransferSnapshot>): TransferSnapshot {
    return {
      id: partial.id ?? "t1",
      serverId: "s1",
      direction: "upload",
      remotePath: "/tmp/f",
      localName: "f",
      bytesTotal: 100,
      bytesDone: 0,
      state: "running",
      ...partial,
    };
  }

  it("computes progress with clamping and unknown totals", () => {
    expect(transferProgress(transfer({ bytesDone: 25 }))).toBe(0.25);
    expect(transferProgress(transfer({ bytesDone: 250 }))).toBe(1);
    expect(transferProgress(transfer({ bytesTotal: 0, bytesDone: 0 }))).toBeNull();
  });

  it("aggregates active/finished and bytes", () => {
    const agg = aggregateTransfers([
      transfer({ id: "a", bytesDone: 50 }),
      transfer({ id: "b", state: "done", bytesDone: 100 }),
      transfer({ id: "c", state: "queued", bytesTotal: 0, bytesDone: 0 }),
    ]);
    expect(agg.activeCount).toBe(2);
    expect(agg.finishedCount).toBe(1);
    expect(agg.totalCount).toBe(3);
    expect(agg.bytesDone).toBe(150);
    expect(agg.bytesTotal).toBe(200);
    expect(agg.fraction).toBe(0.75);
  });

  it("estimates speed and ETA defensively", () => {
    expect(estimateSpeed(1000, 1000)).toBe(1000);
    expect(estimateSpeed(0, 1000)).toBe(0);
    expect(estimateSpeed(100, 0)).toBe(0);
    expect(estimateEtaSeconds(500, 100)).toBe(5);
    expect(estimateEtaSeconds(0, 0)).toBe(0);
    expect(estimateEtaSeconds(10, 0)).toBeNull();
  });

  it("smooths speed samples towards the latest value", () => {
    expect(smoothSpeed(0, 100)).toBe(100);
    expect(smoothSpeed(100, 200, 0.5)).toBe(150);
    expect(smoothSpeed(100, 0)).toBe(100);
  });
});

describe("computeWindow", () => {
  it("starts at the top with no scroll offset", () => {
    const w = computeWindow({
      scrollTop: 0,
      viewportHeight: 320,
      rowHeight: 32,
      rowCount: 5000,
      overscan: 10,
    });
    expect(w.startIndex).toBe(0);
    expect(w.endIndex).toBe(20);
    expect(w.topPad).toBe(0);
    expect(w.bottomPad).toBe((5000 - 20) * 32);
  });

  it("clamps a stale deep scroll offset to a filtered row count", () => {
    // Scrolled to the bottom of 5000 rows, then filtered down to 10 rows:
    // the window must still cover real rows instead of rendering nothing.
    const w = computeWindow({
      scrollTop: 4999 * 32,
      viewportHeight: 320,
      rowHeight: 32,
      rowCount: 10,
      overscan: 10,
    });
    expect(w.startIndex).toBe(0);
    expect(w.endIndex).toBe(10);
    expect(w.bottomPad).toBe(0);
  });

  it("handles empty lists and offsets past the end", () => {
    expect(
      computeWindow({ scrollTop: 0, viewportHeight: 320, rowHeight: 32, rowCount: 0 }),
    ).toEqual({ startIndex: 0, endIndex: 0, topPad: 0, bottomPad: 0 });
    const w = computeWindow({
      scrollTop: 10_000_000,
      viewportHeight: 320,
      rowHeight: 32,
      rowCount: 100,
      overscan: 5,
    });
    expect(w.startIndex).toBeLessThan(100);
    expect(w.endIndex).toBeLessThanOrEqual(100);
    expect(w.endIndex).toBeGreaterThan(w.startIndex);
  });

  it("windows around a mid-list scroll position", () => {
    const w = computeWindow({
      scrollTop: 1000 * 32,
      viewportHeight: 320,
      rowHeight: 32,
      rowCount: 5000,
      overscan: 10,
    });
    expect(w.startIndex).toBe(990);
    expect(w.topPad).toBe(990 * 32);
    expect(w.endIndex).toBe(1020);
  });
});

describe("symlink target classification", () => {
  it("distinguishes dir links, file links and broken links", () => {
    const dirLink = entry({
      name: "ld",
      type: "symlink",
      linkTarget: "/target",
      linkTargetType: "directory",
    });
    const fileLink = entry({
      name: "lf",
      type: "symlink",
      linkTarget: "/target.txt",
      linkTargetType: "file",
    });
    const broken = entry({
      name: "lb",
      type: "symlink",
      linkTarget: "/missing",
    });
    const plain = entry({ name: "p.txt" });

    expect(isSymlinkToDirectory(dirLink)).toBe(true);
    expect(isBrokenSymlink(dirLink)).toBe(false);
    expect(isSymlinkToDirectory(fileLink)).toBe(false);
    expect(isBrokenSymlink(fileLink)).toBe(false);
    expect(isBrokenSymlink(broken)).toBe(true);
    expect(isSymlinkToDirectory(broken)).toBe(false);
    expect(isBrokenSymlink(plain)).toBe(false);
    expect(isSymlinkToDirectory(plain)).toBe(false);
  });
});

describe("drag-and-drop upload helpers (T5c)", () => {
  it("accepts only Files drags, ignoring text and HTML drags", () => {
    expect(isFileDragTypes(["Files"])).toBe(true);
    expect(isFileDrag({ types: ["Files"] })).toBe(true);
    expect(isFileDrag({ types: ["text/plain"] })).toBe(false);
    expect(isFileDrag({ types: ["text/html"] })).toBe(false);
    expect(isFileDrag({ types: ["text/plain", "text/html"] })).toBe(false);
    expect(isFileDragTypes([])).toBe(false);
    expect(isFileDragTypes(null)).toBe(false);
    expect(isFileDragTypes(undefined)).toBe(false);
    expect(isFileDrag(null)).toBe(false);
    expect(isFileDrag(undefined)).toBe(false);
    expect(isFileDrag({})).toBe(false);
  });

  it("resolves the drop folder from the row under the pointer", () => {
    const current = "/home/test";
    const dir = entry({ name: "sub", type: "directory", path: "/home/test/sub" });
    const file = entry({ name: "a.txt", path: "/home/test/a.txt" });
    const dirLink = entry({
      name: "ld",
      type: "symlink",
      path: "/home/test/ld",
      linkTarget: "/elsewhere",
      linkTargetType: "directory",
    });
    const fileLink = entry({
      name: "lf",
      type: "symlink",
      path: "/home/test/lf",
      linkTarget: "/elsewhere.txt",
      linkTargetType: "file",
    });
    expect(resolveDropFolder(current, dir)).toBe("/home/test/sub");
    expect(resolveDropFolder(current, dirLink)).toBe("/home/test/ld");
    // Non-folder rows, missing entries and no row: the shown folder.
    expect(resolveDropFolder(current, file)).toBe(current);
    expect(resolveDropFolder(current, fileLink)).toBe(current);
    expect(resolveDropFolder(current, null)).toBe(current);
    expect(resolveDropFolder(current, undefined)).toBe(current);
  });

  it("finds dropped names already present in the target listing", () => {
    const entries = [
      entry({ name: "a.txt" }),
      entry({ name: "b.txt" }),
      entry({ name: "sub", type: "directory" }),
    ];
    expect(findExistingNames(["a.txt", "new.txt"], entries)).toEqual(["a.txt"]);
    expect(findExistingNames(["new.txt"], entries)).toEqual([]);
    expect(findExistingNames([], entries)).toEqual([]);
    // Drop order preserved, duplicates in the drop reported once.
    expect(findExistingNames(["b.txt", "a.txt", "b.txt"], entries)).toEqual([
      "b.txt",
      "a.txt",
    ]);
    // Matching is by exact remote name (case-sensitive).
    expect(findExistingNames(["A.TXT"], entries)).toEqual([]);
    expect(findExistingNames(["sub"], entries)).toEqual(["sub"]);
  });
});
