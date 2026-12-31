import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog } from "../../src/main/audit/audit-log";
import { AUDIT_DESCRIPTORS, deriveAuditFields } from "../../src/main/audit/descriptors";

const SENTINELS = [
  "SENTINEL-PASSWORD-7f3a",
  "SENTINEL-PASSPHRASE-7f3a",
  "SENTINEL-PRIVATE-KEY-7f3a",
  "SENTINEL-API-KEY-7f3a",
  "SENTINEL-FILE-CONTENT-7f3a",
  "SENTINEL-ENV-VALUE-7f3a",
  "SENTINEL-PASSCODE-7f3a",
  "SENTINEL-BACKUP-PASSPHRASE-7f3a",
];

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "meridian-audit-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A payload stuffed with sentinels in every secret-bearing field. */
function sentinelPayload(): Record<string, unknown> {
  const s = SENTINELS[0];
  return {
    // Safe identifier fields (what descriptors are allowed to use).
    id: "id-1",
    name: "safe-name",
    serverId: "srv-1",
    keyId: "key-1",
    host: "127.0.0.1",
    port: 2222,
    path: "/tmp/safe-path",
    from: "/tmp/from",
    to: "/tmp/to",
    mode: 0o644,
    mac: "aa:bb:cc:dd:ee:ff",
    cidr: "192.168.1.0/24",
    containerId: "cont-1",
    imageId: "img-1",
    reference: "img:1",
    project: "proj-1",
    action: "start",
    algorithm: "ed25519",
    pid: 4242,
    signal: "TERM",
    batchId: "batch-1",
    serverIds: ["srv-1", "srv-2"],
    bindHost: "127.0.0.1",
    snippetId: "snip-1",
    // Ad-hoc command: sentinel sits beyond the sanctioned 80-char preview.
    command: `echo safe ${"x".repeat(100)} ${SENTINELS[6]}`,
    mode_: "merge",
    // Secret-bearing fields: descriptors must never read these.
    password: s,
    passphrase: SENTINELS[1],
    privateKey: SENTINELS[2],
    apiKey: SENTINELS[3],
    apiKeyRef: "prov:1",
    token: SENTINELS[7],
    content: SENTINELS[4],
    env: [`KEY=${SENTINELS[5]}`],
    spec: {
      image: "img:1",
      env: [`KEY=${SENTINELS[5]}`],
      command: SENTINELS[4],
    },
    input: {
      name: "safe-name",
      bindHost: "0.0.0.0",
      password: s,
      passphrase: SENTINELS[1],
      privateKey: SENTINELS[2],
    },
    security: { autoLockMinutes: 5, lockOnMinimize: true, password: s },
    current: SENTINELS[6],
    next: SENTINELS[6],
    passcode: SENTINELS[6],
    // Results that look like failures (for the unlock descriptor).
    ok: false,
    retryAfterMs: 30000,
    hostKey: {
      host: "127.0.0.1",
      port: 2222,
      fingerprint: "SHA256:abc",
      publicKey: SENTINELS[2],
    },
  };
}

describe("audit descriptors", () => {
  it("cover the required channels", () => {
    const channels = new Set(AUDIT_DESCRIPTORS.map((d) => d.channel));
    for (const required of [
      "servers:create",
      "servers:update",
      "servers:delete",
      "keys:generate",
      "keys:import",
      "keys:delete",
      "keys:install",
      "hostKeys:accept",
      "hostKeys:remove",
      "sftp:remove",
      "sftp:rename",
      "sftp:chmod",
      "sftp:writeText",
      "sftp:writeTextSudo",
      "sftp:upload",
      "sftp:download",
      "metrics:signalProcess",
      "containers:action",
      "containers:run",
      "containers:removeImage",
      "containers:pullImage",
      "containers:composeAction",
      "containers:deployTemplate",
      "scripts:run",
      "scripts:cancel",
      "tunnels:create",
      "tunnels:update",
      "tunnels:remove",
      "tunnels:start",
      "wol:wake",
      "discovery:scan",
      "settings:update",
      "backup:exportConfig",
      "backup:importConfig",
      "backup:restoreEncrypted",
      "lock:setPasscode",
      "lock:removePasscode",
      "lock:unlock",
    ]) {
      expect(channels.has(required), required).toBe(true);
    }
  });

  it("never let sentinel secrets reach the log (every descriptor)", () => {
    const payload = sentinelPayload();
    const log = new AuditLog({ filePath: join(dir, "audit.log") });
    for (const descriptor of AUDIT_DESCRIPTORS) {
      // Success path (with a script-batch-shaped result too).
      const okFields = deriveAuditFields(descriptor.channel, payload, {
        result: { name: "safe-snippet", ok: true },
      });
      const failFields = deriveAuditFields(descriptor.channel, payload, {
        result: { ok: false, retryAfterMs: 30000 },
        errorCode: "AUTH_FAILED",
      });
      for (const fields of [okFields, failFields]) {
        if (!fields) continue;
        log.append({
          action: fields.action,
          target: fields.target,
          outcome: "ok",
          detail: fields.detail,
        });
      }
    }
    const text = readFileSync(join(dir, "audit.log"), "utf8");
    for (const sentinel of SENTINELS) {
      expect(text).not.toContain(sentinel);
    }
  });

  it("scripts.run detail is the snippet name or first 80 chars; target is the server count", () => {
    const bySnippet = deriveAuditFields("scripts:run", sentinelPayload(), {
      result: { name: "My Snippet" },
    });
    expect(bySnippet?.target).toBe("2 server(s)");
    expect(bySnippet?.detail).toBe("My Snippet");

    const adHoc = deriveAuditFields(
      "scripts:run",
      { command: "echo hi", serverIds: ["a"] },
      { result: { name: "Ad-hoc command" } },
    );
    expect(adHoc?.detail).toBe("echo hi");
  });

  it("only records unlock failures, and settings only security changes", () => {
    expect(
      deriveAuditFields("lock:unlock", { passcode: "x" }, { result: { ok: true } }),
    ).toBeNull();
    const failed = deriveAuditFields(
      "lock:unlock",
      { passcode: "x" },
      { result: { ok: false, retryAfterMs: 30000 } },
    );
    expect(failed?.action).toBe("lock.unlockFailed");
    expect(failed?.detail).toContain("lockout");

    expect(deriveAuditFields("settings:update", { theme: "light" }, {})).toBeNull();
    const security = deriveAuditFields(
      "settings:update",
      { security: { autoLockMinutes: 5 } },
      {},
    );
    expect(security?.detail).toBe("autoLockMinutes");
  });

  it("flags exposed tunnels and ignores unknown channels", () => {
    const exposed = deriveAuditFields(
      "tunnels:create",
      { name: "t", bindHost: "0.0.0.0" },
      {},
    );
    expect(exposed?.detail).toBe("exposed");
    expect(deriveAuditFields("nope:nope", {}, {})).toBeNull();
  });
});

describe("audit log storage", () => {
  it("appends JSON lines with mode 0600 and lists newest first with filters", () => {
    let nowMs = Date.parse("2026-01-01T00:00:00Z");
    const log = new AuditLog({
      filePath: join(dir, "audit.log"),
      now: () => nowMs,
    });
    log.append({ action: "server.create", target: "a", outcome: "ok" });
    nowMs += 1000;
    log.append({
      action: "server.delete",
      target: "b",
      outcome: "error",
      detail: "NOT_FOUND",
    });
    nowMs += 1000;
    log.append({ action: "server.create", target: "c", outcome: "ok" });

    const all = log.list();
    expect(all.map((e) => e.target)).toEqual(["c", "b", "a"]);
    expect(log.list({ action: "server.create" }).map((e) => e.target)).toEqual([
      "c",
      "a",
    ]);
    expect(log.list({ outcome: "error" }).map((e) => e.target)).toEqual(["b"]);
    expect(log.list({ limit: 2 })).toHaveLength(2);
    expect(
      log.list({ before: "2026-01-01T00:00:01.500Z" }).map((e) => e.target),
    ).toEqual(["b", "a"]);
    expect(statSync(join(dir, "audit.log")).mode & 0o777).toBe(0o600);
  });

  it("rotates at the size cap keeping only the configured number of files", () => {
    const log = new AuditLog({
      filePath: join(dir, "audit.log"),
      maxBytes: 400,
      keepFiles: 3,
    });
    for (let i = 0; i < 40; i += 1) {
      log.append({ action: "server.create", target: `t-${i}`, outcome: "ok" });
    }
    const files = readdirSync(dir).filter((f) => f.startsWith("audit.log"));
    expect(files.length).toBeLessThanOrEqual(3);
    expect(files).toContain("audit.log");
    const listed = log.list({ limit: 500 });
    expect(listed.length).toBeGreaterThan(0);
    expect(listed[0]?.target).toBe("t-39");
  });

  it("skips a truncated last line (crash mid-write) on read", () => {
    const log = new AuditLog({ filePath: join(dir, "audit.log") });
    log.append({ action: "server.create", target: "ok-1", outcome: "ok" });
    // Simulate a crash mid-write: partial JSON without trailing newline.
    appendFileSync(join(dir, "audit.log"), '{"t":"2026-01-01","action":"server.cre');
    const listed = log.list();
    expect(listed.map((e) => e.target)).toEqual(["ok-1"]);
  });

  it("clear truncates everything and records itself as the first entry", () => {
    const log = new AuditLog({
      filePath: join(dir, "audit.log"),
      maxBytes: 200,
      keepFiles: 3,
    });
    for (let i = 0; i < 10; i += 1) {
      log.append({ action: "server.create", target: `t-${i}`, outcome: "ok" });
    }
    const cleared = log.clear();
    expect(cleared).toMatchObject({ action: "audit.clear", outcome: "ok" });
    const listed = log.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.action).toBe("audit.clear");
    const files = readdirSync(dir).filter((f) => f.startsWith("audit.log"));
    expect(files).toEqual(["audit.log"]);
  });
});
