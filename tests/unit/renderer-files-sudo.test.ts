// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createElement, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readText: vi.fn(),
  writeText: vi.fn(),
  writeTextSudo: vi.fn(),
  list: vi.fn(),
  recordRecent: vi.fn(),
}));

vi.mock("../../src/renderer/src/api/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/renderer/src/api/client")>();
  return {
    MeridianApiError: actual.MeridianApiError,
    toMeridianError: actual.toMeridianError,
    api: { ...actual.api, sftp: mocks },
  };
});

import { MeridianApiError } from "../../src/renderer/src/api/client";
import { useAppStore } from "../../src/renderer/src/state/app";
import { useFilesStore } from "../../src/renderer/src/state/files";
import { useUiStore } from "../../src/renderer/src/state/ui";

/* Loaded dynamically: the node tsconfig has no jsx flag (TS6142). */
const editorSpecifier: string = "../../src/renderer/src/components/files/FileEditor";
const { FileEditor } = (await import(editorSpecifier)) as {
  FileEditor: ComponentType;
};

const PATH = "/etc/app.conf";
const READ_AT = "2026-01-01T00:00:00.000Z";
const SAVED_AT = "2026-01-02T00:00:00.000Z";

const entry = {
  name: "app.conf",
  path: PATH,
  type: "file",
  size: 4,
  mode: 0o644,
  uid: 0,
  gid: 0,
  modifiedAt: SAVED_AT,
};

const refused = (): MeridianApiError =>
  new MeridianApiError("PERMISSION_DENIED", "Permission denied");

const editor = () => useFilesStore.getState().editor!;
const store = () => useFilesStore.getState();

async function openEdited(): Promise<void> {
  await store().openFile("srv-1", PATH);
  store().setEditorContent("new\n");
}

/** Open, edit and have the normal save refused. */
async function refusedSave(overwrite = false): Promise<void> {
  await openEdited();
  mocks.writeText.mockRejectedValueOnce(refused());
  await expect(store().saveEditor({ overwrite })).rejects.toBeTruthy();
}

beforeEach(() => {
  vi.clearAllMocks();
  useFilesStore.setState({ browsers: {}, editor: null });
  useUiStore.setState({ toasts: [], confirmRequest: null });
  useAppStore.setState({
    snapshot: {
      settings: { theme: "dark" },
      servers: [{ id: "srv-1", name: "web-01" }],
    },
  } as unknown as Parameters<typeof useAppStore.setState>[0]);
  mocks.readText.mockResolvedValue({
    path: PATH,
    content: "old\n",
    size: 4,
    modifiedAt: READ_AT,
  });
  mocks.writeTextSudo.mockResolvedValue(entry);
  mocks.list.mockResolvedValue({ path: "/etc", entries: [] });
  mocks.recordRecent.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
});

describe("files store: save with sudo", () => {
  it("offers sudo when the save is refused, and keeps the edits", async () => {
    await refusedSave();

    expect(editor()).toMatchObject({
      sudoOffer: { overwrite: false },
      content: "new\n",
      dirty: true,
      saving: false,
      error: "Permission denied",
    });
  });

  it.each(["CONFLICT", "NETWORK", "SFTP_NOT_FOUND"] as const)(
    "offers nothing after %s",
    async (code) => {
      await refusedSave();
      mocks.writeText.mockRejectedValueOnce(new MeridianApiError(code, "no"));

      await store()
        .saveEditor()
        .catch(() => undefined);

      expect(editor().sudoOffer).toBeNull();
    },
  );

  it("drops the offer on reload and on a successful save", async () => {
    await refusedSave();
    await store().reloadEditor();
    expect(editor().sudoOffer).toBeNull();

    await refusedSave();
    mocks.writeText.mockResolvedValueOnce(entry);
    await store().saveEditor();
    expect(editor().sudoOffer).toBeNull();
  });

  it("saves with the time the file was read", async () => {
    await refusedSave();

    await expect(store().saveEditorWithSudo()).resolves.toBe(true);

    expect(mocks.writeTextSudo).toHaveBeenCalledWith("srv-1", PATH, "new\n", {
      expectedModifiedAt: READ_AT,
    });
    expect(editor()).toMatchObject({
      sudoOffer: null,
      originalContent: "new\n",
      expectedModifiedAt: SAVED_AT,
      dirty: false,
      saving: false,
      error: null,
    });
  });

  it("remembers that the refused save was an overwrite", async () => {
    await refusedSave(true);

    await store().saveEditorWithSudo();

    expect(mocks.writeTextSudo).toHaveBeenCalledWith("srv-1", PATH, "new\n", {});
  });

  it("does not mark text typed during the save as saved", async () => {
    await refusedSave();
    let finish: (value: unknown) => void = () => undefined;
    mocks.writeTextSudo.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const saving = store().saveEditorWithSudo();
    store().setEditorContent("newer\n");
    finish(entry);
    await saving;

    expect(editor()).toMatchObject({
      content: "newer\n",
      originalContent: "old\n",
      dirty: true,
      saving: false,
      modifiedAt: SAVED_AT,
      expectedModifiedAt: SAVED_AT,
    });
  });

  it("shows the conflict panel state on CONFLICT", async () => {
    await refusedSave();
    mocks.writeTextSudo.mockRejectedValueOnce(
      new MeridianApiError("CONFLICT", "changed"),
    );

    await expect(store().saveEditorWithSudo()).resolves.toBe(false);

    expect(editor()).toMatchObject({ conflict: true, content: "new\n" });
  });

  it("keeps the edits and the offer after another error", async () => {
    await refusedSave();
    mocks.writeTextSudo.mockRejectedValueOnce(
      new MeridianApiError("AUTH_FAILED", "sudo did not accept the password"),
    );

    await expect(store().saveEditorWithSudo()).rejects.toBeTruthy();

    expect(editor()).toMatchObject({
      sudoOffer: { overwrite: false },
      content: "new\n",
      dirty: true,
      saving: false,
      error: "sudo did not accept the password",
    });
  });
});

describe("FileEditor: save with sudo", () => {
  const confirmation = () => useUiStore.getState().confirmRequest;
  const escape = () => fireEvent.keyDown(document, { key: "Escape" });

  async function show(overwrite = false): Promise<void> {
    await refusedSave(overwrite);
    render(createElement(FileEditor));
  }

  async function answer(ok: boolean): Promise<void> {
    await act(async () => {
      useUiStore.getState().resolveConfirm(ok);
      await Promise.resolve();
    });
  }

  it("confirms with the server name and path before writing", async () => {
    await show();
    expect(screen.getByTestId("editor-sudo").textContent).toContain(
      "may not write this file",
    );

    fireEvent.click(screen.getByTestId("editor-sudo-save"));
    expect(confirmation()!.message).toBe(
      `“${PATH}” on web-01 will be written as root.`,
    );
    expect(mocks.writeTextSudo).not.toHaveBeenCalled();
    await answer(true);

    await waitFor(() => expect(mocks.writeTextSudo).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByTestId("editor-sudo")).toBeNull());
  });

  it("says that an overwrite replaces the newer version", async () => {
    await show(true);

    fireEvent.click(screen.getByTestId("editor-sudo-save"));

    expect(confirmation()!.message).toContain(
      "This replaces the newer version on the server.",
    );
    await answer(false);
  });

  it("sends nothing when declined", async () => {
    await show();

    fireEvent.click(screen.getByTestId("editor-sudo-save"));
    await answer(false);

    expect(mocks.writeTextSudo).not.toHaveBeenCalled();
    expect(screen.getByTestId("editor-sudo")).toBeTruthy();
  });

  it("is hidden while a conflict is shown", async () => {
    await show();

    act(() => {
      useFilesStore.setState({ editor: { ...editor(), conflict: true } });
    });

    expect(screen.queryByTestId("editor-sudo")).toBeNull();
  });

  it("ignores Escape from the confirmation until the save settles", async () => {
    let finish: (value: unknown) => void = () => undefined;
    mocks.writeTextSudo.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await show();

    fireEvent.click(screen.getByTestId("editor-sudo-save"));
    const asked = confirmation();
    escape();
    // Neither closed nor replaced by the question about discarding.
    expect(confirmation()).toBe(asked);
    await answer(true);
    escape();
    expect(confirmation()).toBeNull();
    expect(store().editor).not.toBeNull();

    act(() => finish(entry));
    await waitFor(() => expect(useUiStore.getState().toasts).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    escape();
    await waitFor(() => expect(store().editor).toBeNull());
  });

  it("still ignores an Escape that arrives just as the confirmation closes", async () => {
    await show();

    fireEvent.click(screen.getByTestId("editor-sudo-save"));
    await answer(false);
    escape();

    expect(confirmation()).toBeNull();
    expect(store().editor).not.toBeNull();
  });
});
