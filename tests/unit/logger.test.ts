import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Logger, redact } from "../../src/main/logger";

let dir: string;
let filePath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "meridian-logger-"));
  filePath = join(dir, "app.log");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("redact", () => {
  it("redacts values for credential-like keys", () => {
    const input = {
      password: "hunter2",
      passphrase: "secret",
      token: "abc",
      apiKey: "key",
      api_key: "key",
      secret: "shh",
      privateKey: "-----BEGIN...",
      private: "x",
      nested: { password: "deep", ok: "visible" },
      list: [{ token: "t", name: "n" }],
    };
    const out = redact(input) as Record<string, unknown>;
    expect(out.password).toBe("[REDACTED]");
    expect(out.passphrase).toBe("[REDACTED]");
    expect(out.token).toBe("[REDACTED]");
    expect(out.apiKey).toBe("[REDACTED]");
    expect(out.api_key).toBe("[REDACTED]");
    expect(out.secret).toBe("[REDACTED]");
    expect(out.privateKey).toBe("[REDACTED]");
    expect(out.private).toBe("[REDACTED]");
    expect((out.nested as Record<string, unknown>).password).toBe("[REDACTED]");
    expect((out.nested as Record<string, unknown>).ok).toBe("visible");
    expect((out.list as Array<Record<string, unknown>>)[0]!.token).toBe("[REDACTED]");
    expect((out.list as Array<Record<string, unknown>>)[0]!.name).toBe("n");
  });

  it("redacts PEM private key blocks in string values", () => {
    const out = redact({
      key: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END...",
    }) as Record<string, unknown>;
    // 'key' itself isn't a redact key, but PRIVATE KEY----- content is redacted
    expect(String(out.key)).toBe("[REDACTED]");
  });

  it("handles circular references", () => {
    const a: Record<string, unknown> = { name: "x" };
    a.self = a;
    const out = redact(a) as Record<string, unknown>;
    expect(out.name).toBe("x");
    expect(out.self).toBe("[CIRCULAR]");
  });

  it("does not mutate input", () => {
    const input = { password: "x" };
    redact(input);
    expect(input.password).toBe("x");
  });
});

describe("Logger", () => {
  it("writes JSON-free text lines to disk with redaction", () => {
    const logger = new Logger({ filePath });
    logger.info("hello", { password: "hunter2", user: "alice" });
    const content = readFileSync(filePath, "utf8");
    expect(content).toContain("hello");
    expect(content).toContain("alice");
    expect(content).not.toContain("hunter2");
    expect(content).toContain("[REDACTED]");
  });

  it("redacts private keys passed in context", () => {
    const logger = new Logger({ filePath });
    logger.info("key loaded", {
      material: "-----BEGIN OPENSSH PRIVATE KEY-----\nxyz\n-----END-----",
    });
    const content = readFileSync(filePath, "utf8");
    expect(content).not.toContain("BEGIN OPENSSH");
    expect(content).toContain("[REDACTED]");
  });

  it("maintains a bounded in-memory ring, newest first", () => {
    const logger = new Logger({ filePath, ringSize: 3 });
    logger.info("one");
    logger.info("two");
    logger.info("three");
    logger.info("four");
    logger.info("five");

    const entries = logger.entries();
    expect(entries.length).toBe(3);
    expect(entries[0]!.message).toBe("five");
    expect(entries[2]!.message).toBe("three");
    // disk still has all lines
    const lines = readFileSync(filePath, "utf8").trim().split("\n");
    expect(lines.length).toBe(5);
  });

  it("entries(limit) caps output", () => {
    const logger = new Logger({ filePath });
    for (let i = 0; i < 10; i++) logger.info(`msg ${i}`);
    expect(logger.entries(2).length).toBe(2);
    expect(logger.entries(2)[0]!.message).toBe("msg 9");
  });

  it("clear empties ring and truncates file", () => {
    const logger = new Logger({ filePath });
    logger.info("one");
    logger.clear();
    expect(logger.entries()).toEqual([]);
    expect(readFileSync(filePath, "utf8")).toBe("");
  });

  it("rotates the log file when it exceeds maxBytes", () => {
    const logger = new Logger({ filePath, maxBytes: 50 });
    for (let i = 0; i < 20; i++)
      logger.info(`some longer message number ${i} padding padding`);
    // a rotated backup exists
    expect(readFileSync(`${filePath}.1`, "utf8").length).toBeGreaterThan(0);
  });

  it("exposes levels", () => {
    const logger = new Logger({ filePath });
    logger.debug("d");
    logger.warn("w");
    logger.error("e");
    const levels = logger.entries().map((e) => e.level);
    expect(levels).toContain("debug");
    expect(levels).toContain("warn");
    expect(levels).toContain("error");
  });
});
