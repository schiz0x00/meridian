import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { connect } from "node:net";
import { randomBytes } from "node:crypto";
import { JsonStore } from "../../../src/main/store/store";
import { SecretStore } from "../../../src/main/store/secrets";
import { createDefaultState } from "../../../src/main/store/defaults";
import type { PersistedState } from "../../../src/shared/types";

export const SSHD_HOST = "127.0.0.1";
export const SSHD_PORT = 2222;
export const SSHD_USER = process.env.MERIDIAN_SSHD_USER ?? currentUser();

const REPO_ROOT = join(process.cwd());
const SSHD_SCRIPT = join(REPO_ROOT, "scripts", "test-sshd.sh");

function currentUser(): string {
  return process.env.USER ?? process.env.LOGNAME ?? "makan";
}

/**
 * Locate the fixture client key. The fixture script (scripts/test-sshd.sh)
 * uses a stable dir; keep these candidates in sync with its pick_dir().
 * Previously the helper hard-coded /tmp/opencode/sshd while the script
 * generated keys into a fresh mktemp dir, so integration tests failed
 * ENOENT on any machine without the pre-seeded shared fixture.
 */
export function findFixtureKey(): string {
  const candidates: string[] = [];
  if (process.env.MERIDIAN_SSHD_KEY) candidates.push(process.env.MERIDIAN_SSHD_KEY);
  if (process.env.MERIDIAN_SSHD_DIR)
    candidates.push(join(process.env.MERIDIAN_SSHD_DIR, "client_ed25519"));
  candidates.push("/tmp/opencode/sshd/client_ed25519");
  candidates.push(join(tmpdir(), "meridian-sshd-fixture", "client_ed25519"));
  for (const c of candidates) if (existsSync(c)) return c;
  // Legacy script runs: /tmp/opencode/meridian-sshd.XXXXXX/client_ed25519
  const legacy = scanForFixtureKey("/tmp/opencode");
  if (legacy) return legacy;
  return candidates[0]!;
}

function scanForFixtureKey(parent: string): string | null {
  try {
    const matches = readdirSync(parent)
      .filter((name) => name.startsWith("meridian-sshd."))
      .map((name) => join(parent, name, "client_ed25519"))
      .filter((p) => existsSync(p))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    return matches[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * authorized_keys the fixture sshd actually reads: the invoking user's
 * ~/.ssh/authorized_keys (script no longer sets AuthorizedKeysFile, so
 * key-install's `$HOME/.ssh/authorized_keys` append lands in the same
 * file sshd authenticates against).
 */
export function fixtureAuthorizedKeysPath(): string {
  return join(homedir(), ".ssh", "authorized_keys");
}

/** Ensure the local sshd fixture is running, then TCP-poll until ready. */
export async function ensureSshd(): Promise<void> {
  try {
    execFileSync("bash", [SSHD_SCRIPT, "start"], { stdio: "ignore", timeout: 30_000 });
  } catch (error) {
    throw new Error(
      `test sshd script failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  await tcpPoll(SSHD_HOST, SSHD_PORT, 10_000);
}

export async function tcpPoll(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = deadline - Date.now();
    const ok = await new Promise<boolean>((resolve) => {
      const socket = connect({ host, port });
      const done = (v: boolean) => {
        socket.destroy();
        resolve(v);
      };
      // Bound each attempt: a filtered port must not hang past the deadline.
      socket.setTimeout(Math.max(100, Math.min(1000, remaining)), () => done(false));
      socket.once("connect", () => done(true));
      socket.once("error", () => done(false));
    });
    if (ok) return;
    if (Date.now() > deadline)
      throw new Error(`TCP poll timed out for ${host}:${port}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

export interface TestEnv {
  dir: string;
  store: JsonStore<PersistedState>;
  secrets: SecretStore;
  cleanup(): void;
}

/** Fresh temp userData/store/secrets per test run; SecretStore test mode. */
export function createTestEnv(): TestEnv {
  const dir = mkdtempSync(join(tmpdir(), "meridian-integration-"));
  const masterKey = randomBytes(32).toString("base64");
  const store = new JsonStore<PersistedState>({
    filePath: join(dir, "config.json"),
    defaults: createDefaultState(),
    debounceMs: 0,
  });
  store.load();
  const secrets = new SecretStore({ dir, testMode: true, testMasterKey: masterKey });
  secrets.init();
  return {
    dir,
    store,
    secrets,
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function readFixturePrivateKey(): string {
  return readFileSync(findFixtureKey(), "utf8");
}

export const noopLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};
