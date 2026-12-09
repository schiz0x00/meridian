// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthPromptRequest } from "../../src/shared/types";

const authRespondMock = vi.fn();
const authCancelMock = vi.fn();

vi.mock("../../src/renderer/src/api/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/renderer/src/api/client")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      authRespond: (...a: unknown[]) => authRespondMock(...a),
      authCancel: (...a: unknown[]) => authCancelMock(...a),
    },
  };
});

import { useAuthStore } from "../../src/renderer/src/state/auth";
import type { ComponentType } from "react";

/* The node tsconfig has no jsx flag, so a static import of the .tsx dialog
 * fails typecheck (TS6142) even though vitest transforms it fine. Load it
 * dynamically instead. */
const dialogSpecifier: string =
  "../../src/renderer/src/components/security/AuthPromptDialog";
const dialogModule = (await import(dialogSpecifier)) as {
  AuthPromptDialog: ComponentType;
};
const { AuthPromptDialog } = dialogModule;

function request(overrides: Partial<AuthPromptRequest> = {}): AuthPromptRequest {
  return {
    requestId: "req-1",
    serverId: "s1",
    serverName: "web-prod-01",
    username: "ubuntu",
    host: "203.0.113.10",
    instructions: "Enter the code from your authenticator app.",
    prompts: [{ text: "Verification code:", echo: false }],
    timeoutMs: 120_000,
    expiresAt: Date.now() + 120_000,
    ...overrides,
  };
}

beforeEach(() => {
  useAuthStore.getState().clear();
  authRespondMock.mockReset();
  authCancelMock.mockReset();
  authRespondMock.mockResolvedValue(undefined);
  authCancelMock.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe("AuthPromptDialog", () => {
  it("shows the server prompt masked with a one-time-code hint and countdown", () => {
    useAuthStore.getState().enqueue(request());
    render(createElement(AuthPromptDialog));
    expect(screen.getByText("web-prod-01 is asking")).toBeTruthy();
    expect(
      screen.getByText("Enter the code from your authenticator app."),
    ).toBeTruthy();
    const input = screen.getByTestId("auth-prompt-field-0") as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(input.getAttribute("autocomplete")).toBe("one-time-code");
    expect(document.activeElement).toBe(input);
    expect(screen.getByTestId("auth-prompt-remaining").textContent).toContain(
      "Time remaining:",
    );
    // Label is the prompt text without its trailing colon (and no asterisk).
    expect(screen.getByLabelText("Verification code")).toBe(input);
    expect(screen.queryByText("*")).toBeNull();
  });

  it("echo prompts are plain text fields", () => {
    useAuthStore.getState().enqueue(
      request({
        prompts: [{ text: "Username:", echo: true }],
      }),
    );
    render(createElement(AuthPromptDialog));
    const input = screen.getByTestId("auth-prompt-field-0") as HTMLInputElement;
    expect(input.type).toBe("text");
  });

  it("submitting sends the answers and clears the prompt", async () => {
    useAuthStore.getState().enqueue(request());
    render(createElement(AuthPromptDialog));
    const input = screen.getByTestId("auth-prompt-field-0") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "123456" } });
    fireEvent.click(screen.getByTestId("auth-prompt-submit"));
    await waitFor(() => expect(authRespondMock).toHaveBeenCalledTimes(1));
    expect(authRespondMock).toHaveBeenCalledWith("req-1", ["123456"]);
    await waitFor(() => expect(useAuthStore.getState().queue).toHaveLength(0));
  });

  it("a failed submit shows the error inline and keeps the dialog", async () => {
    authRespondMock.mockRejectedValue(new Error("VALIDATION: answers needed"));
    useAuthStore.getState().enqueue(request());
    render(createElement(AuthPromptDialog));
    fireEvent.change(screen.getByTestId("auth-prompt-field-0"), {
      target: { value: "000000" },
    });
    fireEvent.click(screen.getByTestId("auth-prompt-submit"));
    await waitFor(() =>
      expect(screen.getByTestId("auth-prompt-error").textContent).toContain(
        "answers needed",
      ),
    );
    expect(useAuthStore.getState().queue).toHaveLength(1);
  });

  it("Escape cancels the prompt", async () => {
    useAuthStore.getState().enqueue(request());
    render(createElement(AuthPromptDialog));
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(authCancelMock).toHaveBeenCalledTimes(1));
    expect(authCancelMock).toHaveBeenCalledWith("req-1");
    await waitFor(() => expect(useAuthStore.getState().queue).toHaveLength(0));
  });
});
