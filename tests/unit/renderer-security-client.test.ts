import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Central LOCKED: handling in api/client.ts, exercised against the real
 * client with a stubbed preload bridge.
 */
const listServersMock = vi.fn();

function installBridge(): void {
  const g = globalThis as unknown as { window?: unknown };
  g.window = {
    meridian: {
      servers: { list: (...a: unknown[]) => listServersMock(...a) },
    },
  };
}

import {
  api,
  isLockedError,
  registerLockedHandler,
} from "../../src/renderer/src/api/client";

beforeEach(() => {
  installBridge();
  listServersMock.mockReset();
  registerLockedHandler(null);
});

describe("central LOCKED: handling", () => {
  it("invokes the registered handler on a LOCKED: rejection", async () => {
    const handler = vi.fn();
    registerLockedHandler(handler);
    listServersMock.mockRejectedValue(new Error("LOCKED: App is locked"));

    await expect(api.listServers()).rejects.toMatchObject({ code: "LOCKED" });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("does not invoke the handler for other errors", async () => {
    const handler = vi.fn();
    registerLockedHandler(handler);
    listServersMock.mockRejectedValue(new Error("NETWORK: unreachable"));

    await expect(api.listServers()).rejects.toMatchObject({ code: "NETWORK" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("still throws the normalized error when no handler is registered", async () => {
    listServersMock.mockRejectedValue(new Error("LOCKED: App is locked"));
    await expect(api.listServers()).rejects.toMatchObject({
      code: "LOCKED",
      message: "App is locked",
    });
  });

  it("a throwing handler does not mask the original LOCKED error", async () => {
    registerLockedHandler(() => {
      throw new Error("handler boom");
    });
    listServersMock.mockRejectedValue(new Error("LOCKED: App is locked"));
    await expect(api.listServers()).rejects.toMatchObject({ code: "LOCKED" });
  });

  it("isLockedError recognizes LOCKED errors only", () => {
    expect(isLockedError(new Error("LOCKED: x"))).toBe(true);
    expect(isLockedError(new Error("NETWORK: x"))).toBe(false);
    expect(isLockedError("LOCKED: x")).toBe(true);
  });
});
