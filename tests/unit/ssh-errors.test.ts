import { describe, expect, it } from "vitest";
import { normalizeSshError } from "../../src/main/ssh/errors";
import { MeridianError } from "../../src/shared/ipc";

function ssh2Error(message: string, extra: Record<string, unknown> = {}): Error {
  const err = new Error(message);
  Object.assign(err, extra);
  return err;
}

describe("normalizeSshError", () => {
  it("passes through MeridianError unchanged", () => {
    const original = new MeridianError("CONFLICT", "nope");
    expect(normalizeSshError(original)).toBe(original);
  });

  it("maps authentication failure (ssh2 client-authentication)", () => {
    const err = ssh2Error("All configured authentication methods failed", {
      level: "client-authentication",
    });
    const result = normalizeSshError(err, { host: "h", port: 22 });
    expect(result.code).toBe("AUTH_FAILED");
    expect(result.message).toMatch(/check the username, key and passphrase/i);
  });

  it("maps network socket errors (client-socket + node codes)", () => {
    expect(
      normalizeSshError(
        ssh2Error("connect ECONNREFUSED 127.0.0.1:2222", {
          level: "client-socket",
          code: "ECONNREFUSED",
        }),
      ).code,
    ).toBe("NETWORK");
    expect(
      normalizeSshError(
        ssh2Error("getaddrinfo ENOTFOUND nope.invalid", { code: "ENOTFOUND" }),
      ).code,
    ).toBe("NETWORK");
    expect(
      normalizeSshError(ssh2Error("read ECONNRESET", { code: "ECONNRESET" })).code,
    ).toBe("NETWORK");
    expect(
      normalizeSshError(ssh2Error("socket hang up", { level: "client-socket" })).code,
    ).toBe("NETWORK");
  });

  it("maps timeouts", () => {
    expect(
      normalizeSshError(
        ssh2Error("Timed out while waiting for handshake", { level: "client-timeout" }),
      ).code,
    ).toBe("TIMEOUT");
    expect(
      normalizeSshError(ssh2Error("connect ETIMEDOUT", { code: "ETIMEDOUT" })).code,
    ).toBe("TIMEOUT");
    expect(
      normalizeSshError(ssh2Error("Keepalive timeout", { level: "client-timeout" }))
        .code,
    ).toBe("TIMEOUT");
  });

  it("maps host key verification failure to HOST_KEY_MISMATCH", () => {
    expect(
      normalizeSshError(
        ssh2Error("Host denied (verification failed)", { level: "handshake" }),
      ).code,
    ).toBe("HOST_KEY_MISMATCH");
  });

  it("maps unsupported algorithms/features", () => {
    expect(normalizeSshError(ssh2Error("Unsupported cipher", {})).code).toBe(
      "UNSUPPORTED",
    );
    expect(normalizeSshError(ssh2Error("no matching key exchange", {})).code).toBe(
      "UNSUPPORTED",
    );
  });

  it("maps unknown errors to INTERNAL with actionable message", () => {
    const result = normalizeSshError(new Error("boom"), { host: "h" });
    expect(result.code).toBe("INTERNAL");
    expect(result.message.length).toBeGreaterThan(0);
  });

  it("never includes secret values in messages", () => {
    const result = normalizeSshError(new Error("auth failed with password hunter2"), {
      host: "h",
    });
    // message must not echo secret material from context; context has none.
    expect(result.message).not.toContain("hunter2");
  });

  it("handles string errors and unknown shapes", () => {
    expect(normalizeSshError("ECONNREFUSED").code).toBe("NETWORK");
    expect(normalizeSshError(undefined).code).toBe("INTERNAL");
    expect(normalizeSshError(null).code).toBe("INTERNAL");
    expect(
      normalizeSshError({ message: "Timed out", level: "client-timeout" }).code,
    ).toBe("TIMEOUT");
  });
});
