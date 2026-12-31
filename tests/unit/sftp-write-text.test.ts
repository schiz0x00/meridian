import { describe, expect, it } from "vitest";
import { denied, failure, makeService } from "./sftp-fake";

/** A group-writable file owned by someone else: written in place. */
function sharedFile() {
  const made = makeService();
  made.fs.add("/etc/shared.conf", {
    content: Buffer.from("old\n"),
    uid: 0,
    mode: 0o664,
  });
  return made;
}

describe("writeText to a file owned by another user", () => {
  it("succeeds when only restoring the mode is refused", async () => {
    const { service, fs } = sharedFile();
    fs.fail = (operation, path) =>
      operation === "chmod" && path === "/etc/shared.conf" ? denied() : null;

    const entry = await service.writeText("srv-1", "/etc/shared.conf", "new\n");

    expect(entry.path).toBe("/etc/shared.conf");
    expect(fs.nodes.get("/etc/shared.conf")!.content.toString()).toBe("new\n");
    expect(fs.temps()).toEqual([]);
  });

  it("still fails when the chmod fails for another reason", async () => {
    const { service, fs } = sharedFile();
    fs.fail = (operation, path) =>
      operation === "chmod" && path === "/etc/shared.conf" ? failure() : null;

    await expect(
      service.writeText("srv-1", "/etc/shared.conf", "new\n"),
    ).rejects.toMatchObject({ code: "INTERNAL" });
  });

  it("still fails when the write itself is refused", async () => {
    const { service, fs } = sharedFile();
    fs.fail = (operation, path) =>
      operation === "writeFile" && path === "/etc/shared.conf" ? denied() : null;

    await expect(
      service.writeText("srv-1", "/etc/shared.conf", "new\n"),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(fs.nodes.get("/etc/shared.conf")!.content.toString()).toBe("old\n");
  });
});
