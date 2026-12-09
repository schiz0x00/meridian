import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerSnapshot } from "../../src/shared/types";

const mocks = vi.hoisted(() => ({
  home: vi.fn(),
  list: vi.fn(),
  stat: vi.fn(),
  mkdir: vi.fn(),
  rename: vi.fn(),
  remove: vi.fn(),
  chmod: vi.fn(),
  readText: vi.fn(),
  writeText: vi.fn(),
  upload: vi.fn(),
  uploadDropped: vi.fn(),
  download: vi.fn(),
  transfers: vi.fn(),
  cancelTransfer: vi.fn(),
  clearFinishedTransfers: vi.fn(),
}));

vi.mock("../../src/renderer/src/api/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/renderer/src/api/client")>();
  return {
    MeridianApiError: actual.MeridianApiError,
    toMeridianError: actual.toMeridianError,
    api: {
      ...actual.api,
      sftp: {
        home: mocks.home,
        list: mocks.list,
        stat: mocks.stat,
        mkdir: mocks.mkdir,
        rename: mocks.rename,
        remove: mocks.remove,
        chmod: mocks.chmod,
        readText: mocks.readText,
        writeText: mocks.writeText,
        upload: mocks.upload,
        uploadDropped: mocks.uploadDropped,
        download: mocks.download,
        transfers: mocks.transfers,
        cancelTransfer: mocks.cancelTransfer,
        clearFinishedTransfers: mocks.clearFinishedTransfers,
      },
    },
  };
});

import { MeridianApiError } from "../../src/renderer/src/api/client";
import { useFilesStore } from "../../src/renderer/src/state/files";
import { useUiStore } from "../../src/renderer/src/state/ui";

function server(partial: Partial<ServerSnapshot> = {}): ServerSnapshot {
  return {
    id: "srv-1",
    name: "Fixture",
    host: "127.0.0.1",
    port: 2222,
    username: "test",
    authType: "key",
    groupIds: [],
    tags: [],
    notes: "",
    terminalType: "ssh",
    sftpDefaultDir: "",
    metricsEnabled: true,
    containersEnabled: false,
    containerRuntime: "docker",
    agentForwarding: false,
    keepaliveSeconds: 30,
    hiddenDisks: [],
    hasPassword: false,
    hasKey: true,
    hasKeyPassphrase: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...partial,
  };
}

function resetStore(): void {
  useFilesStore.setState({
    browsers: {},
    editor: null,
    transfers: [],
    speedById: {},
    transfersOpen: false,
    transfersSeeded: false,
  });
  useUiStore.setState({ toasts: [] });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetStore();
  mocks.home.mockResolvedValue("/home/test");
  mocks.list.mockImplementation((_id: string, path: string) =>
    Promise.resolve({
      path,
      entries: [
        {
          name: "a.txt",
          path: `${path === "/" ? "" : path}/a.txt`,
          type: "file",
          size: 3,
          mode: 0o644,
          uid: 1000,
          gid: 1000,
          modifiedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    }),
  );
  mocks.transfers.mockResolvedValue([]);
});

describe("browser lifecycle", () => {
  it("starts at the server home when no default dir is set", async () => {
    await useFilesStore.getState().ensureServer(server());
    expect(mocks.home).toHaveBeenCalledWith("srv-1");
    const browser = useFilesStore.getState().browsers["srv-1"]!;
    expect(browser.currentPath).toBe("/home/test");
    expect(browser.loaded).toBe(true);
    expect(browser.history).toEqual(["/home/test"]);
  });

  it("prefers sftpDefaultDir over home", async () => {
    await useFilesStore
      .getState()
      .ensureServer(server({ sftpDefaultDir: "/srv/data" }));
    expect(mocks.home).not.toHaveBeenCalled();
    expect(useFilesStore.getState().browsers["srv-1"]!.currentPath).toBe("/srv/data");
  });

  it("remembers the last path per server within the session", async () => {
    await useFilesStore.getState().ensureServer(server());
    await useFilesStore.getState().navigateTo("srv-1", "/var/tmp");
    const calls = mocks.list.mock.calls.length;
    await useFilesStore.getState().ensureServer(server());
    expect(mocks.list.mock.calls.length).toBe(calls);
    expect(useFilesStore.getState().browsers["srv-1"]!.currentPath).toBe("/var/tmp");
  });

  it("tracks back/forward history and up", async () => {
    const store = useFilesStore.getState();
    await store.ensureServer(server());
    await store.navigateTo("srv-1", "/a");
    await store.navigateTo("srv-1", "/a/b");
    await store.goBack("srv-1");
    expect(useFilesStore.getState().browsers["srv-1"]!.currentPath).toBe("/a");
    await store.goForward("srv-1");
    expect(useFilesStore.getState().browsers["srv-1"]!.currentPath).toBe("/a/b");
    await store.goUp("srv-1");
    expect(useFilesStore.getState().browsers["srv-1"]!.currentPath).toBe("/a");
  });

  it("records listing errors on the browser state", async () => {
    mocks.list.mockRejectedValueOnce(
      new MeridianApiError("HOST_KEY_UNKNOWN", "no known host key"),
    );
    await useFilesStore.getState().ensureServer(server());
    const browser = useFilesStore.getState().browsers["srv-1"]!;
    expect(browser.error?.code).toBe("HOST_KEY_UNKNOWN");
    expect(browser.loaded).toBe(false);
  });

  it("updates sort, filter, hidden and selection", async () => {
    const store = useFilesStore.getState();
    await store.ensureServer(server());
    store.setSort("srv-1", "size");
    store.setSort("srv-1", "size");
    store.setFilter("srv-1", "a");
    store.setShowHidden("srv-1", true);
    store.setSelection(
      "srv-1",
      ["/home/test/a.txt"],
      "/home/test/a.txt",
      "/home/test/a.txt",
    );
    const browser = useFilesStore.getState().browsers["srv-1"]!;
    expect(browser.sortKey).toBe("size");
    expect(browser.sortDir).toBe("desc");
    expect(browser.filter).toBe("a");
    expect(browser.showHidden).toBe(true);
    expect(browser.selection).toEqual(["/home/test/a.txt"]);
    expect(browser.focusedPath).toBe("/home/test/a.txt");
  });
});

describe("mutations", () => {
  it("creates a folder and refreshes the listing", async () => {
    mocks.mkdir.mockResolvedValue(undefined);
    const store = useFilesStore.getState();
    await store.ensureServer(server());
    await store.createFolder("srv-1", "/home/test", "new dir");
    expect(mocks.mkdir).toHaveBeenCalledWith("srv-1", "/home/test/new dir");
    expect(mocks.list.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("creates a file through writeText with create:true", async () => {
    mocks.writeText.mockResolvedValue({
      name: "n.txt",
      path: "/home/test/n.txt",
      type: "file",
      size: 0,
      mode: 0o644,
      uid: 1000,
      gid: 1000,
      modifiedAt: "2026-01-01T00:00:00.000Z",
    });
    const store = useFilesStore.getState();
    await store.ensureServer(server());
    const created = await store.createFile("srv-1", "/home/test", "n.txt");
    expect(created).toBe("/home/test/n.txt");
    expect(mocks.writeText).toHaveBeenCalledWith("srv-1", "/home/test/n.txt", "", {
      create: true,
    });
  });

  it("propagates rename conflicts to the caller", async () => {
    mocks.rename.mockRejectedValue(
      new MeridianApiError("CONFLICT", "Destination already exists: /home/test/a.txt"),
    );
    const store = useFilesStore.getState();
    await store.ensureServer(server());
    await expect(
      store.renameEntry(
        "srv-1",
        useFilesStore.getState().browsers["srv-1"]!.listing!.entries[0]!,
        "a.txt",
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("chmod delegates the mode", async () => {
    mocks.chmod.mockResolvedValue(undefined);
    await useFilesStore.getState().chmodEntry("srv-1", "/home/test/a.txt", 0o600);
    expect(mocks.chmod).toHaveBeenCalledWith("srv-1", "/home/test/a.txt", 0o600);
  });
});

describe("editor", () => {
  beforeEach(() => {
    mocks.readText.mockResolvedValue({
      path: "/home/test/a.txt",
      content: "hello",
      size: 5,
      modifiedAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("opens a file, tracks dirty state and saves with expectedModifiedAt", async () => {
    mocks.writeText.mockResolvedValue({
      name: "a.txt",
      path: "/home/test/a.txt",
      type: "file",
      size: 7,
      mode: 0o644,
      uid: 1000,
      gid: 1000,
      modifiedAt: "2026-01-02T00:00:00.000Z",
    });
    const store = useFilesStore.getState();
    await store.openFile("srv-1", "/home/test/a.txt");
    expect(useFilesStore.getState().editor?.content).toBe("hello");
    store.setEditorContent("helloOK");
    expect(useFilesStore.getState().editor?.dirty).toBe(true);
    const saved = await store.saveEditor();
    expect(saved).toBe(true);
    expect(mocks.writeText).toHaveBeenCalledWith(
      "srv-1",
      "/home/test/a.txt",
      "helloOK",
      { expectedModifiedAt: "2026-01-01T00:00:00.000Z" },
    );
    const editor = useFilesStore.getState().editor!;
    expect(editor.dirty).toBe(false);
    expect(editor.expectedModifiedAt).toBe("2026-01-02T00:00:00.000Z");
  });

  it("flags a conflict when the file changed on the server", async () => {
    mocks.writeText.mockRejectedValueOnce(
      new MeridianApiError("CONFLICT", "File has been modified since it was read"),
    );
    const store = useFilesStore.getState();
    await store.openFile("srv-1", "/home/test/a.txt");
    store.setEditorContent("changed");
    const saved = await store.saveEditor();
    expect(saved).toBe(false);
    expect(useFilesStore.getState().editor?.conflict).toBe(true);
    expect(useFilesStore.getState().editor?.dirty).toBe(true);
  });

  it("marks binary/too-large files read-only instead of throwing", async () => {
    mocks.readText.mockRejectedValueOnce(
      new MeridianApiError("QUOTA", "File exceeds the 2097152 byte limit"),
    );
    await useFilesStore.getState().openFile("srv-1", "/home/test/a.txt");
    const editor = useFilesStore.getState().editor!;
    expect(editor.readOnlyReason).toContain("2097152");
    expect(editor.loading).toBe(false);
  });
});

describe("transfers", () => {
  it("seeds from the backend once", async () => {
    mocks.transfers.mockResolvedValue([
      {
        id: "seed-1",
        serverId: "srv-1",
        direction: "download",
        remotePath: "/home/test/a.txt",
        localName: "a.txt",
        bytesTotal: 3,
        bytesDone: 3,
        state: "done",
      },
    ]);
    await useFilesStore.getState().seedTransfers();
    await useFilesStore.getState().seedTransfers();
    expect(mocks.transfers).toHaveBeenCalledTimes(1);
    expect(useFilesStore.getState().transfers).toHaveLength(1);
  });

  it("applies progress events, toasts completion once and refreshes uploaded dirs", async () => {
    const store = useFilesStore.getState();
    await store.ensureServer(server());
    const listCalls = mocks.list.mock.calls.length;
    const base = {
      id: "up-1",
      serverId: "srv-1",
      direction: "upload" as const,
      remotePath: "/home/test/upload.txt",
      localName: "upload.txt",
      bytesTotal: 100,
    };
    store.applyTransfer({ ...base, bytesDone: 0, state: "queued" });
    store.applyTransfer({ ...base, bytesDone: 40, state: "running" });
    store.applyTransfer({ ...base, bytesDone: 100, state: "done" });
    store.applyTransfer({ ...base, bytesDone: 100, state: "done" });
    const state = useFilesStore.getState();
    expect(state.transfers).toHaveLength(1);
    expect(state.transfers[0]!.state).toBe("done");
    expect(mocks.list.mock.calls.length).toBeGreaterThan(listCalls);
    const successToasts = useUiStore
      .getState()
      .toasts.filter((t) => t.kind === "success");
    expect(successToasts).toHaveLength(1);
    expect(successToasts[0]!.title).toContain("Uploaded");
  });

  it("toasts failures with the backend message", () => {
    useFilesStore.getState().applyTransfer({
      id: "dl-1",
      serverId: "srv-1",
      direction: "download",
      remotePath: "/home/test/a.txt",
      localName: "a.txt",
      bytesTotal: 10,
      bytesDone: 0,
      state: "error",
      error: { code: "NETWORK", message: "Connection lost" },
    });
    const toasts = useUiStore.getState().toasts;
    expect(
      toasts.some((t) => t.kind === "error" && t.title.includes("Download failed")),
    ).toBe(true);
  });

  it("upload/download queue through the api and open the panel", async () => {
    mocks.upload.mockResolvedValue([
      {
        id: "up-2",
        serverId: "srv-1",
        direction: "upload",
        remotePath: "/home/test/x.txt",
        localName: "x.txt",
        bytesTotal: 0,
        bytesDone: 0,
        state: "queued",
      },
    ]);
    mocks.download.mockResolvedValue(null);
    const store = useFilesStore.getState();
    const queued = await store.uploadHere("srv-1", "/home/test");
    expect(queued).toHaveLength(1);
    expect(useFilesStore.getState().transfersOpen).toBe(true);
    const cancelled = await store.downloadFile("srv-1", "/home/test/a.txt");
    expect(cancelled).toBeNull();
    expect(mocks.download).toHaveBeenCalledWith("srv-1", "/home/test/a.txt");
  });

  it("uploadDropped queues transfers, opens the panel and passes skipped through", async () => {
    const skipped = [{ name: "folder", reason: "Is a folder" }];
    mocks.uploadDropped.mockResolvedValue({
      transfers: [
        {
          id: "drop-1",
          serverId: "srv-1",
          direction: "upload",
          remotePath: "/home/test/dropped.txt",
          localName: "dropped.txt",
          bytesTotal: 5,
          bytesDone: 0,
          state: "queued",
        },
      ],
      skipped,
    });
    const store = useFilesStore.getState();
    const file = new File(["hello"], "dropped.txt");
    const result = await store.uploadDropped("srv-1", "/home/test", [file]);
    expect(mocks.uploadDropped).toHaveBeenCalledWith("srv-1", "/home/test", [file]);
    expect(result.skipped).toEqual(skipped);
    expect(result.transfers).toHaveLength(1);
    expect(useFilesStore.getState().transfersOpen).toBe(true);
    expect(useFilesStore.getState().transfers).toHaveLength(1);
  });

  it("uploadDropped with only skipped items does not open the panel", async () => {
    mocks.uploadDropped.mockResolvedValue({
      transfers: [],
      skipped: [{ name: "folder", reason: "Is a folder" }],
    });
    const store = useFilesStore.getState();
    const result = await store.uploadDropped("srv-1", "/home/test", [
      new File(["x"], "folder"),
    ]);
    expect(result.transfers).toHaveLength(0);
    expect(useFilesStore.getState().transfersOpen).toBe(false);
  });
});

describe("navigation race (sequence tokens)", () => {
  function deferred<T>(): {
    promise: Promise<T>;
    resolve: (value: T) => void;
  } {
    let resolveFn: (value: T) => void = () => undefined;
    const promise = new Promise<T>((resolve) => {
      resolveFn = resolve;
    });
    return { promise, resolve: resolveFn };
  }

  function listingFor(path: string) {
    return {
      path,
      entries: [
        {
          name: "marker.txt",
          path: `${path}/marker.txt`,
          type: "file" as const,
          size: 1,
          mode: 0o644,
          uid: 1000,
          gid: 1000,
          modifiedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    };
  }

  it("discards a slow earlier listing that resolves after a later navigation", async () => {
    const store = useFilesStore.getState();
    await store.ensureServer(server());

    const slow = deferred<ReturnType<typeof listingFor>>();
    const fast = deferred<ReturnType<typeof listingFor>>();
    mocks.list
      .mockImplementationOnce(() => slow.promise)
      .mockImplementationOnce(() => fast.promise);

    const slowNav = store.navigateTo("srv-1", "/slow-big");
    const fastNav = store.navigateTo("srv-1", "/fast-small");

    // The later (fast) navigation resolves first and wins...
    fast.resolve(listingFor("/fast-small"));
    await fastNav;
    expect(useFilesStore.getState().browsers["srv-1"]!.currentPath).toBe("/fast-small");

    // ...then the stale slow response arrives and must be discarded.
    slow.resolve(listingFor("/slow-big"));
    await slowNav;

    const browser = useFilesStore.getState().browsers["srv-1"]!;
    expect(browser.currentPath).toBe("/fast-small");
    expect(browser.listing?.path).toBe("/fast-small");
    expect(browser.loading).toBe(false);
    expect(browser.pendingPath).toBeNull();
  });

  it("a refresh superseded by a navigation cannot overwrite the new folder", async () => {
    const store = useFilesStore.getState();
    await store.ensureServer(server());

    const staleRefresh = deferred<ReturnType<typeof listingFor>>();
    const nav = deferred<ReturnType<typeof listingFor>>();
    mocks.list
      .mockImplementationOnce(() => staleRefresh.promise)
      .mockImplementationOnce(() => nav.promise);

    const refreshPromise = store.refresh("srv-1");
    const navPromise = store.navigateTo("srv-1", "/elsewhere");
    nav.resolve(listingFor("/elsewhere"));
    await navPromise;
    staleRefresh.resolve(listingFor("/home/test"));
    await refreshPromise;

    expect(useFilesStore.getState().browsers["srv-1"]!.currentPath).toBe("/elsewhere");
  });
});
