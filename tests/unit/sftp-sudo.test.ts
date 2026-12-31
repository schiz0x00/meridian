import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveAuditFields } from "../../src/main/audit/descriptors";
import { MAX_TEXT_FILE_BYTES, type SftpServiceDeps } from "../../src/main/sftp/service";
import {
  assertSudoPath,
  buildSudoCommand,
  classifySudoResult,
  SUDO_COPY_SCRIPT,
  type SudoAttempt,
  type SudoRunResult,
} from "../../src/main/sftp/sudo";
import { auditActionLabel } from "../../src/renderer/src/lib/security";
import { IPC } from "../../src/shared/ipc";
import { sftpWriteTextSudoSchema } from "../../src/shared/schemas";
import { denied, failure, HOME, makeService } from "./sftp-fake";

const PASSWORD = "SENTINEL-SUDO-PASSWORD-9c1e";
const TARGET = "/etc/app.conf";
const OLD_MTIME = new Date(1_700_000_000 * 1000).toISOString();

/* -------------------------------------------------------------------------- */
/* Command                                                                     */
/* -------------------------------------------------------------------------- */

describe("buildSudoCommand", () => {
  const script = `'${SUDO_COPY_SCRIPT}'`;

  it("builds the two commands", () => {
    expect(SUDO_COPY_SCRIPT).toBe(
      'test -f "$1" && test -r "$1" || exit 71; if test -L "$2"; then exit 72; fi; test -f "$2" || exit 72; cp -- "$1" "$2" </dev/null || exit 73',
    );
    expect(SUDO_COPY_SCRIPT).not.toMatch(/['\\!\n]/);
    expect(buildSudoCommand("passwordless", "/home/a/.t", "/etc/x")).toBe(
      `env LC_ALL=C sudo -n -- sh -c ${script} sh '/home/a/.t' '/etc/x'`,
    );
    expect(buildSudoCommand("password", "/home/a/.t", "/etc/x")).toBe(
      `env LC_ALL=C sudo -k -S -- sh -c ${script} sh '/home/a/.t' '/etc/x'`,
    );
  });

  it.each([
    ["/etc/my app/a b.conf", "'/etc/my app/a b.conf'"],
    ["/etc/it's.conf", "'/etc/it'\\''s.conf'"],
    ["/etc/$(reboot).conf", "'/etc/$(reboot).conf'"],
    ["/etc/a;reboot", "'/etc/a;reboot'"],
    ["/etc/-rf", "'/etc/-rf'"],
  ])("quotes %s", (path, quoted) => {
    expect(buildSudoCommand("passwordless", "/home/a/.t", path)).toBe(
      `env LC_ALL=C sudo -n -- sh -c ${script} sh '/home/a/.t' ${quoted}`,
    );
  });

  it.each(["/etc/a\\b", "/etc/a\nb", "/etc/a\rb", "/etc/a\tb", "/etc/a\u007fb"])(
    "refuses the path %j",
    (path) => {
      expect(() => assertSudoPath(path)).toThrow(
        expect.objectContaining({ code: "UNSUPPORTED" }),
      );
    },
  );
});

/* -------------------------------------------------------------------------- */
/* The script, run by the local sh without sudo                                */
/* -------------------------------------------------------------------------- */

describe.skipIf(process.platform === "win32")("the copy script", () => {
  let dir: string;
  let temp: string;
  let target: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "meridian-sudo-"));
    temp = join(dir, "staged");
    target = join(dir, "target");
    writeFileSync(temp, "new\n", { mode: 0o600 });
    writeFileSync(target, "old\n");
    chmodSync(target, 0o640);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (from: string, to: string): number | null =>
    spawnSync("sh", ["-c", SUDO_COPY_SCRIPT, "sh", from, to]).status;

  it("replaces the content and keeps the mode", () => {
    expect(run(temp, target)).toBe(0);
    expect(readFileSync(target, "utf8")).toBe("new\n");
    expect(statSync(target).mode & 0o7777).toBe(0o640);
  });

  it("leaves the target alone when the staged copy is missing", () => {
    expect(run(join(dir, "missing"), target)).toBe(71);
    expect(readFileSync(target, "utf8")).toBe("old\n");
  });

  it("refuses a symlink, a directory and a missing target", () => {
    const link = join(dir, "link");
    symlinkSync(target, link);
    mkdirSync(join(dir, "folder"));

    expect(run(temp, link)).toBe(72);
    expect(run(temp, join(dir, "folder"))).toBe(72);
    expect(run(temp, join(dir, "absent"))).toBe(72);
    expect(readFileSync(target, "utf8")).toBe("old\n");
    expect(() => statSync(join(dir, "absent"))).toThrow();
  });

  it.each(["a b", "it's", "$(touch pwned)", "a;touch pwned", "-rf"])(
    "passes a file named %s through the quoted command",
    (name) => {
      const odd = join(dir, name);
      writeFileSync(odd, "old\n");
      const command = buildSudoCommand("passwordless", temp, odd).replace(
        "env LC_ALL=C sudo -n -- ",
        "",
      );

      execFileSync("sh", ["-c", command], { cwd: dir });

      expect(readFileSync(odd, "utf8")).toBe("new\n");
      expect(() => statSync(join(dir, "pwned"))).toThrow();
    },
  );
});

/* -------------------------------------------------------------------------- */
/* Results                                                                     */
/* -------------------------------------------------------------------------- */

describe("classifySudoResult", () => {
  const paths = { temp: `${HOME}/.meridian-tmp-1`, target: TARGET };
  const classify = (attempt: SudoAttempt, result: SudoRunResult) =>
    classifySudoResult(result, attempt, paths, PASSWORD);

  it("reports success and the need for a password", () => {
    expect(classify("passwordless", { code: 0, stderr: "" }).kind).toBe("saved");
    expect(classify("password", { code: 0, stderr: "" }).kind).toBe("saved");
    for (const stderr of [
      "sudo: a password is required\n",
      "sudo: interactive authentication is required\n",
    ]) {
      expect(classify("passwordless", { code: 1, stderr }).kind).toBe(
        "password-required",
      );
    }
  });

  const rows: [string, SudoAttempt, number | null, string, string, RegExp][] = [
    ["71", "passwordless", 71, "", "INTERNAL", /read as root; file not changed/],
    ["72", "password", 72, "", "CONFLICT", /No longer a regular file/],
    [
      "73",
      "password",
      73,
      "[sudo] password for test: cp: error writing: No space left on device\n",
      "INTERNAL",
      /may be incomplete.*still in the editor.*\(cp: error writing: No space left/,
    ],
    ["127", "passwordless", 127, "", "UNSUPPORTED", /not installed; file not changed/],
    [
      "tty",
      "passwordless",
      1,
      "sudo: sorry, you must have a tty to run sudo\n",
      "UNSUPPORTED",
      /needs a terminal; file not changed/,
    ],
    [
      "wrong password",
      "password",
      1,
      "[sudo] password for test: Sorry, try again.\nsudo: no password was provided\nsudo: 1 incorrect password attempt\n",
      "AUTH_FAILED",
      /did not accept the password; file not changed/,
    ],
    [
      "failed authentication",
      "password",
      1,
      "sudo: Authentication failure\n",
      "AUTH_FAILED",
      /file not changed/,
    ],
    [
      "not in sudoers",
      "password",
      1,
      "test is not in the sudoers file.  This incident will be reported.\n",
      "PERMISSION_DENIED",
      /may not do this with sudo; file not changed/,
    ],
    [
      "not allowed",
      "password",
      1,
      `Sorry, user test is not allowed to execute '/bin/sh -c x sh ${paths.temp} ${TARGET}' as root on web.\n`,
      "PERMISSION_DENIED",
      /may not do this with sudo/,
    ],
    [
      "may not run",
      "passwordless",
      1,
      "Sorry, user test may not run sudo on web.\n",
      "PERMISSION_DENIED",
      /may not do this with sudo/,
    ],
    [
      "another refusal",
      "passwordless",
      1,
      "sudo: unable to resolve host web\nsudo: the account is locked\n",
      "PERMISSION_DENIED",
      /sudo refused; file not changed: \/etc\/app\.conf \(sudo: the account is locked\)/,
    ],
    ["no status", "password", null, "", "NETWORK", /Could not confirm.*reload/],
    ["killed", "password", 137, "", "NETWORK", /Could not confirm.*reload/],
  ];

  it.each(rows)("%s", (_name, attempt, code, stderr, expected, message) => {
    const outcome = classify(attempt, { code, stderr });
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    expect(outcome.error.code).toBe(expected);
    expect(outcome.error.message).toMatch(message);
    expect(outcome.error.message).toContain(TARGET);
  });

  it("reports a timeout without claiming the file is unchanged", () => {
    const outcome = classify("password", { code: null, stderr: "", timedOut: true });
    expect(outcome).toMatchObject({ kind: "failed", error: { code: "TIMEOUT" } });
    expect(JSON.stringify(outcome)).not.toContain("not changed");
  });

  it("never claims an incomplete copy left the file alone", () => {
    const outcome = classify("password", { code: 73, stderr: "" });
    if (outcome.kind !== "failed") throw new Error("expected a failure");
    expect(outcome.error.message).not.toContain("not changed");
  });

  it("is not fooled by the file name", () => {
    const target = "/etc/a password is required";
    const outcome = classifySudoResult(
      { code: 1, stderr: `Sorry, user test is not allowed to execute ${target}\n` },
      "passwordless",
      { temp: paths.temp, target },
    );
    expect(outcome).toMatchObject({ error: { code: "PERMISSION_DENIED" } });
  });

  it("drops server text that repeats the password", () => {
    const outcome = classify("password", {
      code: 1,
      stderr: `sudo: odd ${PASSWORD}\n`,
    });
    expect(JSON.stringify(outcome)).not.toContain(PASSWORD);
  });
});

/* -------------------------------------------------------------------------- */
/* Service                                                                     */
/* -------------------------------------------------------------------------- */

interface Reply {
  code?: number | null;
  stderr?: string;
  /** "hang" never closes; "lost" closes without an exit status. */
  mode?: "hang" | "lost";
}

interface Run {
  command: string;
  stdin: string[];
  ended: boolean;
  stopped: boolean;
}

const NEEDS_PASSWORD: Reply = { code: 1, stderr: "sudo: a password is required\n" };

function setup(
  replies: Reply[] = [{ code: 0 }],
  options: {
    answer?: () => Promise<string[]>;
    broker?: boolean;
    handle?: Record<string, unknown>;
  } = {},
) {
  const runs: Run[] = [];
  const ask = vi.fn(options.answer ?? (() => Promise.resolve([PASSWORD])));
  const execStream = vi.fn((_serverId: string, command: string) => {
    const run: Run = { command, stdin: [], ended: false, stopped: false };
    const reply = replies[runs.length] ?? { code: 0 };
    runs.push(run);
    let onData: (chunk: Buffer, stream: string) => void = () => undefined;
    let onClose: (info: { code: number | null }) => void = () => undefined;
    const finish = (): void => {
      if (reply.mode === "hang") return;
      queueMicrotask(() => {
        if (reply.stderr) onData(Buffer.from(reply.stderr), "stderr");
        if (reply.code === 0) made.fs.nodes.get(TARGET)!.mtime += 5;
        onClose({ code: reply.mode === "lost" ? null : (reply.code ?? 0) });
      });
    };
    return Promise.resolve({
      closed: false,
      onData: (listener: typeof onData) => {
        onData = listener;
      },
      onClose: (listener: typeof onClose) => {
        onClose = listener;
      },
      stop: () => {
        run.stopped = true;
      },
      write: (chunk: string) => {
        run.stdin.push(chunk);
        return true;
      },
      end: () => {
        run.ended = true;
        finish();
      },
      ...options.handle,
    });
  });
  const made = makeService(
    options.broker === false
      ? {}
      : { authPromptBroker: { ask } as unknown as SftpServiceDeps["authPromptBroker"] },
    { execStream },
  );
  made.fs.add(TARGET, { content: Buffer.from("old\n"), uid: 0, gid: 0 });
  const save = (content = "new\n", path = TARGET, expected = OLD_MTIME) =>
    made.service.writeTextSudo("srv-1", path, content, {
      expectedModifiedAt: expected,
    });
  /** Everything that must never hold the password. */
  const exposed = (error?: unknown): string =>
    JSON.stringify([
      runs.map((run) => run.command),
      made.fs.writes,
      made.fs.writes.map((write) => write.content),
      Object.values(made.logger).map((log) => vi.mocked(log).mock.calls),
      error instanceof Error ? [error.message, error] : error,
    ]);
  return { ...made, runs, ask, save, exposed };
}

describe("writeTextSudo", () => {
  it("saves with passwordless sudo, without asking", async () => {
    const { fs, runs, ask, save } = setup();

    const entry = await save();

    expect(entry).toMatchObject({ path: TARGET, uid: 0, mode: 0o644 });
    expect(ask).not.toHaveBeenCalled();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ stdin: [], ended: true });
    expect(runs[0]!.command).toContain("sudo -n -- ");

    expect(fs.writes).toHaveLength(1);
    const staged = fs.writes[0]!;
    expect(staged.path.startsWith(`${HOME}/.meridian-tmp-`)).toBe(true);
    expect(staged.options).toEqual({ mode: 0o600, flag: "wx" });
    expect(staged.content).toBe("new\n");
    expect(runs[0]!.command).toContain(`sh '${staged.path}' '${TARGET}'`);
    expect(fs.temps()).toEqual([]);
  });

  it("asks once and sends the password once, on stdin only", async () => {
    const { fs, runs, ask, save, exposed } = setup([NEEDS_PASSWORD, { code: 0 }]);

    const entry = await save();

    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith({
      serverId: "srv-1",
      serverName: "web-01",
      username: "test",
      host: "10.0.0.5",
      instructions: `Saving ${TARGET} as root.`,
      prompts: [{ text: "sudo password for test", echo: false }],
      interactive: true,
    });
    expect(runs).toHaveLength(2);
    expect(runs[1]!.command).toContain("sudo -k -S -- ");
    expect(runs[0]!.stdin).toEqual([]);
    expect(runs[1]!.stdin).toEqual([`${PASSWORD}\n`]);
    expect(runs[1]!.ended).toBe(true);
    expect(exposed(entry)).not.toContain(PASSWORD);
    expect(fs.temps()).toEqual([]);
  });

  it("does not retry a wrong password", async () => {
    const { fs, runs, ask, save, exposed } = setup([
      NEEDS_PASSWORD,
      { code: 1, stderr: "sudo: 1 incorrect password attempt\n" },
    ]);

    const error = await save().catch((e: unknown) => e);

    expect(error).toMatchObject({ code: "AUTH_FAILED" });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(runs).toHaveLength(2);
    expect(exposed(error)).not.toContain(PASSWORD);
    expect(fs.temps()).toEqual([]);
  });

  it("is cancelled when no password is entered", async () => {
    const { fs, runs, save } = setup([NEEDS_PASSWORD], {
      answer: () => Promise.reject(new Error("cancelled")),
    });

    await expect(save()).rejects.toMatchObject({
      code: "CANCELLED",
      message: `No password was entered; file not changed: ${TARGET}`,
    });
    expect(runs).toHaveLength(1);
    expect(fs.temps()).toEqual([]);
  });

  it.each(["a\nb", "a\rb", "a\0b"])(
    "sends nothing for the answer %j",
    async (answer) => {
      const { runs, save } = setup([NEEDS_PASSWORD], {
        answer: () => Promise.resolve([answer]),
      });

      await expect(save()).rejects.toMatchObject({ code: "VALIDATION" });
      expect(runs).toHaveLength(1);
    },
  );

  it("cannot ask without a prompt broker", async () => {
    const { fs, runs, save } = setup([NEEDS_PASSWORD], { broker: false });

    await expect(save()).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(runs).toHaveLength(1);
    expect(fs.temps()).toEqual([]);
  });

  it("sends nothing when stdin cannot be written", async () => {
    const { runs, save } = setup([NEEDS_PASSWORD], { handle: { write: undefined } });

    await expect(save()).rejects.toMatchObject({ code: "UNSUPPORTED" });
    expect(runs[1]).toMatchObject({ stdin: [], ended: false, stopped: true });
  });

  it("removes the staged copy after a refusal", async () => {
    const { fs, save } = setup([{ code: 1, stderr: "sudo: no\n" }]);

    await expect(save()).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(fs.temps()).toEqual([]);
  });

  it("removes the staged copy when the connection is lost", async () => {
    const { fs, save } = setup([{ mode: "lost" }]);

    await expect(save()).rejects.toMatchObject({ code: "NETWORK" });
    expect(fs.temps()).toEqual([]);
  });

  it.each([
    ["passwordless", [{ mode: "hang" }], 30_000],
    ["password", [NEEDS_PASSWORD, { mode: "hang" }], 60_000],
  ] as [string, Reply[], number][])(
    "stops the %s attempt after its timeout",
    async (_name, replies, timeout) => {
      vi.useFakeTimers();
      try {
        const { fs, runs, save } = setup(replies);
        let settled = false;
        const result = save()
          .catch((e: unknown) => e)
          .finally(() => (settled = true));

        await vi.advanceTimersByTimeAsync(timeout - 1);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);

        expect(await result).toMatchObject({ code: "TIMEOUT" });
        expect(runs.at(-1)!.stopped).toBe(true);
        expect(fs.temps()).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("retries the removal on a fresh channel", async () => {
    const { fs, logger, save } = setup();
    fs.fail = (operation, _path, channel) =>
      operation === "unlink" && channel === 1 ? failure() : null;

    await save();

    expect(fs.unlinks.map((u) => u.channel)).toEqual([1, 2]);
    expect(fs.temps()).toEqual([]);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("warns, and keeps the original error, when the copy cannot be removed", async () => {
    const { fs, logger, save } = setup([{ code: 71 }]);
    fs.fail = (operation) => (operation === "unlink" ? denied() : null);

    await expect(save()).rejects.toMatchObject({ code: "INTERNAL" });
    const [temp] = fs.temps();
    expect(logger.warn).toHaveBeenCalledWith(
      `Could not remove a temporary copy on server srv-1: ${temp}`,
    );
  });

  it("stops when the copy cannot be staged", async () => {
    const { fs, runs, save } = setup();
    fs.fail = (operation) => (operation === "writeFile" ? denied() : null);

    await expect(save()).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(runs).toHaveLength(0);
  });

  it("reports a file changed before the save", async () => {
    const { fs, runs, save } = setup();
    fs.nodes.get(TARGET)!.mtime += 10;

    await expect(save()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(runs).toHaveLength(0);
    expect(fs.writes).toHaveLength(0);
  });

  it("reports a file changed while the prompt was open", async () => {
    let change = (): void => undefined;
    const { fs, runs, save } = setup([NEEDS_PASSWORD], {
      answer: () => {
        change();
        return Promise.resolve([PASSWORD]);
      },
    });
    change = () => {
      fs.nodes.get(TARGET)!.mtime += 10;
    };

    await expect(save()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(runs).toHaveLength(1);
    expect(fs.temps()).toEqual([]);
  });

  it("overwrites the current version without an expected time", async () => {
    const { service, fs, runs } = setup();
    fs.nodes.get(TARGET)!.mtime += 10;

    await service.writeTextSudo("srv-1", TARGET, "new\n");

    expect(runs).toHaveLength(1);
  });

  it("writes to the target of a symlink", async () => {
    const { fs, runs, save } = setup();
    fs.add("/etc/link.conf", { type: "symlink", target: TARGET });

    const entry = await save("new\n", "/etc/link.conf");

    expect(entry.path).toBe(TARGET);
    expect(runs[0]!.command.endsWith(`'${TARGET}'`)).toBe(true);
  });

  it.each(["/etc/a\\b", "/etc/a\nb"])("refuses %j, given or resolved", async (bad) => {
    const { fs, runs, save } = setup();
    fs.add(bad, { content: Buffer.from("old\n") });
    fs.add("/etc/link.conf", { type: "symlink", target: bad });

    await expect(save("new\n", bad)).rejects.toMatchObject({ code: "UNSUPPORTED" });
    await expect(save("new\n", "/etc/link.conf")).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
    expect(runs).toHaveLength(0);
    expect(fs.writes).toHaveLength(0);
  });

  it.each([
    ["missing", "/etc/none", "new\n", "SFTP_NOT_FOUND"],
    ["binary", "/etc/binary", "new\n", "UNSUPPORTED"],
    ["oversized", "/etc/big", "new\n", "QUOTA"],
    ["a directory", "/etc", "new\n", "UNSUPPORTED"],
    ["too much content", TARGET, "x".repeat(MAX_TEXT_FILE_BYTES + 1), "QUOTA"],
  ])("stages nothing when the target is %s", async (_name, path, content, code) => {
    const { fs, runs, save } = setup();
    fs.add("/etc/binary", { content: Buffer.from([1, 0, 2]) });
    fs.add("/etc/big", { content: Buffer.alloc(MAX_TEXT_FILE_BYTES + 1, "x") });

    await expect(save(content, path)).rejects.toMatchObject({ code });
    expect(runs).toHaveLength(0);
    expect(fs.writes).toHaveLength(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Schema and audit                                                            */
/* -------------------------------------------------------------------------- */

describe("sftp:writeTextSudo", () => {
  const payload = {
    serverId: "srv-1",
    path: TARGET,
    content: "SENTINEL-CONTENT",
    expectedModifiedAt: OLD_MTIME,
  };

  it("has the limits of a text save and no create option", () => {
    expect(sftpWriteTextSudoSchema.parse({ ...payload, create: true })).toEqual(
      payload,
    );
    expect(
      sftpWriteTextSudoSchema.safeParse({
        ...payload,
        content: "x".repeat(8_388_609),
      }).success,
    ).toBe(false);
    expect(
      sftpWriteTextSudoSchema.safeParse({ ...payload, path: "relative" }).success,
    ).toBe(false);
  });

  it("is audited with the path only, whether it works or not", () => {
    for (const ok of [true, false]) {
      expect(
        deriveAuditFields(IPC.sftpWriteTextSudo, payload, {
          ok,
          store: { data: { servers: [] } },
        } as unknown as Parameters<typeof deriveAuditFields>[2]),
      ).toMatchObject({ action: "sftp.writeTextSudo", detail: TARGET });
    }
    expect(auditActionLabel("sftp.writeTextSudo")).toBe("File written with sudo");
  });
});
