// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement, type ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const createManyMock = vi.fn();

vi.mock("../../src/renderer/src/api/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/renderer/src/api/client")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      createManyServers: (...a: unknown[]) => createManyMock(...a),
    },
  };
});

/* Loaded dynamically: the node tsconfig has no jsx flag. */
const dialogSpecifier: string = "../../src/renderer/src/components/BatchAddDialog";
const { BatchAddDialog } = (await import(dialogSpecifier)) as {
  BatchAddDialog: ComponentType<Record<string, unknown>>;
};

const CONFIG = [
  "Include extra",
  "Host web",
  "  HostName 10.0.0.5",
  "  IdentityFile ~/.ssh/web",
  "  ProxyJump bastion",
  "Host bastion db",
  "  HostName 10.0.0.1",
  "  Port 2200",
  "Host proxied",
  "  ProxyCommand nc %h %p",
].join("\n");

function open(servers: unknown[] = []) {
  render(
    createElement(BatchAddDialog, {
      open: true,
      onClose: () => {},
      keys: [],
      servers,
    }),
  );
}

function type(testId: string, value: string) {
  fireEvent.change(screen.getByTestId(testId), { target: { value } });
}

function chooseFormat(name: RegExp) {
  fireEvent.click(screen.getByTestId("batch-add-format").querySelector("button")!);
  fireEvent.click(screen.getByRole("option", { name }));
}

const box = (alias: string) =>
  screen.getByRole("checkbox", { name: `Add ${alias}` }) as HTMLInputElement;

const submit = () => fireEvent.click(screen.getByTestId("batch-add-submit"));

beforeEach(() => {
  createManyMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("BatchAddDialog with an OpenSSH config", () => {
  it("previews the hosts and lists what was not read", () => {
    open();
    expect(screen.queryByTestId("batch-add-default-user")).toBeNull();
    chooseFormat(/OpenSSH config/);
    type("batch-add-text", CONFIG);

    const preview = () => screen.getByTestId("batch-add-preview").textContent;
    expect(preview()).toContain("Default user field");
    type("batch-add-default-user", "deploy");
    expect(preview()).toContain("via bastion");
    expect(preview()).toContain("~/.ssh/web");
    expect(preview()).toContain("ProxyCommand is not supported");
    expect(screen.getByTestId("batch-add-ignored").textContent).toContain(
      "Line 1: Include extra",
    );
    expect(box("proxied").disabled).toBe(true);
    expect(box("web").checked).toBe(true);
    expect(screen.getByTestId("batch-add-submit").textContent).toBe("Add 2 servers");
  });

  it("shows the ignored list when there are no hosts", () => {
    open();
    chooseFormat(/OpenSSH config/);
    type("batch-add-text", "Include other");
    expect(screen.getByTestId("batch-add-ignored")).toBeTruthy();
    expect(screen.queryByTestId("batch-add-preview")).toBeNull();
  });

  it("keeps unticked hosts across edits and blocks what depends on them", () => {
    open();
    chooseFormat(/OpenSSH config/);
    type("batch-add-default-user", "deploy");
    type("batch-add-text", CONFIG);
    fireEvent.click(box("bastion"));
    type("batch-add-text", `${CONFIG}\n# edited`);

    expect(box("bastion").checked).toBe(false);
    expect(box("web").checked).toBe(true);
    expect(box("web").disabled).toBe(false);
    expect(screen.getByTestId("batch-add-preview").textContent).toContain(
      "Jump host 'bastion' is not selected",
    );
    fireEvent.click(box("bastion"));
    expect(screen.getByTestId("batch-add-preview").textContent).not.toContain(
      "is not selected",
    );
  });

  it("sends the links and shows results by alias", async () => {
    createManyMock.mockResolvedValue({
      created: [{ name: "bastion", username: "deploy", host: "10.0.0.1" }],
      skipped: [{ line: 1, reason: "nope" }],
    });
    open();
    chooseFormat(/OpenSSH config/);
    type("batch-add-default-user", "deploy");
    type("batch-add-text", CONFIG);
    type("batch-add-password", "pw");
    submit();

    await waitFor(() => screen.getByTestId("batch-add-results"));
    expect(createManyMock.mock.calls[0]![0]).toStrictEqual({
      lines: [
        {
          line: 1,
          name: "web",
          username: "deploy",
          host: "10.0.0.5",
          port: 22,
          jump: { line: 2 },
        },
        {
          line: 2,
          name: "bastion",
          username: "deploy",
          host: "10.0.0.1",
          port: 2200,
        },
      ],
      authType: "password",
      password: "pw",
      groupIds: [],
      tags: [],
    });
    expect(screen.getByTestId("batch-result-1").textContent?.trim()).toBe("web: nope");
    expect(screen.getByTestId("batch-result-2").textContent?.trim()).toBe(
      "bastion: added bastion",
    );

    type("batch-add-default-user", "other");
    expect(screen.queryByTestId("batch-add-results")).toBeNull();
  });

  it("links a jump host that already exists by its id", async () => {
    createManyMock.mockResolvedValue({ created: [], skipped: [] });
    open([{ id: "s1", name: "bastion", username: "u", host: "gate", port: 22 }]);
    chooseFormat(/OpenSSH config/);
    type("batch-add-text", "Host web\n  User u\n  ProxyJump bastion");
    type("batch-add-password", "pw");
    submit();
    await waitFor(() => expect(createManyMock).toHaveBeenCalled());
    expect(createManyMock.mock.calls[0]![0].lines[0].jump).toStrictEqual({
      serverId: "s1",
    });
  });

  it("counts every host against the limit", () => {
    open();
    chooseFormat(/OpenSSH config/);
    type(
      "batch-add-text",
      `Host ${Array.from({ length: 201 }, (_, i) => `h${i}`).join(" ")}`,
    );
    expect(screen.getByTestId("batch-add-too-many").textContent).toContain(
      "at most 200 hosts",
    );
    expect((screen.getByTestId("batch-add-submit") as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});

describe("BatchAddDialog with lines", () => {
  it("has no tick boxes and sends the same payload as before", async () => {
    createManyMock.mockResolvedValue({
      created: [{ name: "web-1", username: "deploy", host: "10.0.0.5" }],
      skipped: [],
    });
    open();
    type("batch-add-text", "# c\nweb-1,deploy,10.0.0.5,2222");
    expect(screen.queryByRole("checkbox")).toBeNull();
    type("batch-add-password", "pw");
    submit();

    await waitFor(() => screen.getByTestId("batch-add-results"));
    expect(createManyMock.mock.calls[0]![0]).toStrictEqual({
      lines: [
        {
          line: 2,
          name: "web-1",
          username: "deploy",
          host: "10.0.0.5",
          port: 2222,
        },
      ],
      authType: "password",
      password: "pw",
      groupIds: [],
      tags: [],
    });
    expect(screen.getByTestId("batch-result-2").textContent?.trim()).toBe(
      "Line 2: added web-1",
    );

    chooseFormat(/OpenSSH config/);
    expect(screen.queryByTestId("batch-add-results")).toBeNull();
  });
});
