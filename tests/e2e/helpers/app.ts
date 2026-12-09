import { _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { expect } from "@playwright/test";

const TEST_MASTER_KEY = randomBytes(32).toString("base64");

export function currentUser(): string {
  return (
    process.env.MERIDIAN_SSHD_USER ??
    process.env.USER ??
    process.env.LOGNAME ??
    userInfo().username
  );
}

export function findFixtureKey(): string {
  const candidates: string[] = [];
  if (process.env.MERIDIAN_SSHD_KEY) candidates.push(process.env.MERIDIAN_SSHD_KEY);
  if (process.env.MERIDIAN_SSHD_DIR)
    candidates.push(join(process.env.MERIDIAN_SSHD_DIR, "client_ed25519"));
  candidates.push("/tmp/opencode/sshd/client_ed25519");
  candidates.push(join(tmpdir(), "meridian-sshd-fixture", "client_ed25519"));
  for (const c of candidates) if (existsSync(c)) return c;
  try {
    const legacy = readdirSync("/tmp/opencode")
      .filter((name) => name.startsWith("meridian-sshd."))
      .map((name) => join("/tmp/opencode", name, "client_ed25519"))
      .filter((p) => existsSync(p))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (legacy[0]) return legacy[0];
  } catch {
    // fall through
  }
  return candidates[0]!;
}

export async function launchApp(prefix = "meridian-a11y-e2e-"): Promise<{
  app: ElectronApplication;
  page: Page;
  userData: string;
}> {
  const userData = mkdtempSync(join(tmpdir(), prefix));
  const app = await _electron.launch({
    args: ["."],
    env: {
      ...process.env,
      MERIDIAN_TEST_MODE: "1",
      MERIDIAN_TEST_MASTER_KEY: TEST_MASTER_KEY,
      MERIDIAN_USER_DATA: userData,
    } as Record<string, string>,
  });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  await page.getByTestId("titlebar").waitFor({ state: "visible", timeout: 20_000 });
  return { app, page, userData };
}

/**
 * T12a: launch (or relaunch) in an existing user-data dir with extra env.
 * Unlike launchApp it does not wait for the shell titlebar, because a
 * passphrase-locked profile shows the unlock screen instead.
 */
export async function launchAppInDir(
  userData: string,
  extraEnv: Record<string, string> = {},
): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await _electron.launch({
    args: ["."],
    env: {
      ...process.env,
      MERIDIAN_TEST_MODE: "1",
      MERIDIAN_TEST_MASTER_KEY: TEST_MASTER_KEY,
      MERIDIAN_USER_DATA: userData,
      ...extraEnv,
    } as Record<string, string>,
  });
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  return { app, page };
}

export async function closeApp(
  app: ElectronApplication,
  userData: string,
): Promise<void> {
  await app.close().catch(() => undefined);
  rmSync(userData, { recursive: true, force: true });
}

export async function gotoHash(page: Page, hash: string): Promise<void> {
  await page.evaluate((h) => {
    window.location.hash = h;
  }, hash);
}

/** Import the fixture key and add the local sshd server through the UI. */
export async function addLocalServer(
  page: Page,
  opts: { keyName?: string; serverName?: string } = {},
): Promise<string> {
  const keyName = opts.keyName ?? "a11y-fixture-key";
  const serverName = opts.serverName ?? "A11y server";
  const fixtureKey = findFixtureKey();
  expect(
    existsSync(fixtureKey),
    `fixture key exists at ${fixtureKey} (run bash scripts/test-sshd.sh start)`,
  ).toBe(true);

  await gotoHash(page, "#/keys");
  await page.getByTestId("import-key-button").click();
  await page.getByTestId("import-key-form").waitFor({ state: "visible" });
  await page.getByTestId("key-import-name").fill(keyName);
  await page.getByTestId("key-import-file").setInputFiles(fixtureKey);
  await expect
    .poll(() => page.getByTestId("key-import-private-key").inputValue())
    .toContain("BEGIN OPENSSH PRIVATE KEY");
  await page.getByTestId("key-import-submit").click();
  await expect(page.getByTestId("import-key-form")).toHaveCount(0, { timeout: 20_000 });

  await gotoHash(page, "#/servers");
  await page.getByTestId("add-server-button").click();
  await page.getByTestId("server-form").waitFor({ state: "visible" });
  await page.getByTestId("server-name").fill(serverName);
  await page.getByTestId("server-host").fill("127.0.0.1");
  await page.getByTestId("server-port").fill("2222");
  await page.getByTestId("server-username").fill(currentUser());
  await page.getByTestId("server-auth-type").locator("button").first().click();
  await page.getByRole("option", { name: "Key" }).click();
  await page.getByTestId("server-key-select").locator("button").first().click();
  await page.getByRole("option", { name: new RegExp(keyName) }).click();
  await page.getByTestId("server-test-connection").click();
  const trustPrompt = page.getByTestId("hostkey-trust-prompt");
  const prompted = await trustPrompt
    .waitFor({ state: "visible", timeout: 30_000 })
    .then(() => true)
    .catch(() => false);
  if (prompted) await page.getByTestId("trust-host-key").click();
  await expect(page.getByTestId("test-result-success")).toBeVisible({
    timeout: 30_000,
  });
  await page.getByTestId("server-save").click();
  await expect(page.getByTestId("server-form")).toHaveCount(0, { timeout: 20_000 });

  const snap = await page.evaluate(() => window.meridian.app.bootstrap());
  const server = snap.servers.find((s) => s.name === serverName);
  expect(server, `server ${serverName} created`).toBeTruthy();
  return server!.id;
}

/** Poll until the metrics snapshot reports the server online (best effort). */
export async function waitForOnline(page: Page, serverId: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const runtimes = await page.evaluate(() => window.meridian.metrics.snapshot());
        const r = runtimes.find((x) => x.serverId === serverId);
        return r?.status === "online";
      },
      { timeout: 60_000 },
    )
    .toBe(true);
}
