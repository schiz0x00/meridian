import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Locator, Page } from "@playwright/test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * T10b terminal journeys: sessions survive lock/unlock (rebuilt from
 * `terminal.list` + `terminal.attach` replay, same shell PID before/after),
 * bracketed paste wraps multi-line pastes when the remote app enabled
 * mode 2004, and OSC 9 notifications surface as toasts.
 *
 * Requires: `bash scripts/test-sshd.sh start`. Never calls keys.install.
 */

const TEST_MASTER_KEY = randomBytes(32).toString("base64");
const KEY_NAME = "fixture-key";
const SERVER_NAME = "Fixture server";
const PASSCODE = "t10b-passcode-1";

function currentUser(): string {
  return (
    process.env.MERIDIAN_SSHD_USER ??
    process.env.USER ??
    process.env.LOGNAME ??
    userInfo().username
  );
}

function findFixtureKey(): string {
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

async function launch(
  userData: string,
): Promise<{ app: ElectronApplication; page: Page }> {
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
  return { app, page };
}

async function gotoHash(page: Page, hash: string): Promise<void> {
  await page.evaluate((h) => {
    window.location.hash = h;
  }, hash);
}

async function paneText(pane: Locator): Promise<string> {
  const rows = pane.locator(".xterm-rows");
  const count = await rows.count();
  let text = "";
  for (let i = 0; i < count; i++) {
    text += (await rows.nth(i).textContent()) ?? "";
    text += "\n";
  }
  return text;
}

async function waitForPaneText(
  pane: Locator,
  needle: string,
  timeout = 25_000,
): Promise<void> {
  await expect
    .poll(async () => (await paneText(pane)).includes(needle), {
      timeout,
      message: `expected pane to contain ${JSON.stringify(needle)}`,
    })
    .toBe(true);
}

function panes(page: Page): Locator {
  return page.locator('[data-testid="term-panes"] [data-testid="terminal-pane"]');
}

async function typeCommand(page: Page, pane: Locator, command: string): Promise<void> {
  await pane.locator(".term-pane__host").click();
  await page.keyboard.type(`${command}\n`, { delay: 5 });
}

async function setupServer(page: Page): Promise<string> {
  const fixtureKey = findFixtureKey();
  expect(existsSync(fixtureKey), `fixture key at ${fixtureKey}`).toBe(true);
  await gotoHash(page, "#/keys");
  await page.getByTestId("import-key-button").click();
  await page.getByTestId("import-key-form").waitFor({ state: "visible" });
  await page.getByTestId("key-import-name").fill(KEY_NAME);
  await page.getByTestId("key-import-file").setInputFiles(fixtureKey);
  await expect
    .poll(() => page.getByTestId("key-import-private-key").inputValue())
    .toContain("BEGIN OPENSSH PRIVATE KEY");
  await page.getByTestId("key-import-submit").click();
  await expect(page.getByTestId("import-key-form")).toHaveCount(0, { timeout: 20_000 });

  await gotoHash(page, "#/servers");
  await page.getByTestId("add-server-button").click();
  await page.getByTestId("server-form").waitFor({ state: "visible" });
  await page.getByTestId("server-name").fill(SERVER_NAME);
  await page.getByTestId("server-host").fill("127.0.0.1");
  await page.getByTestId("server-port").fill("2222");
  await page.getByTestId("server-username").fill(currentUser());
  await page.getByTestId("server-auth-type").locator("button").first().click();
  await page.getByRole("option", { name: "Key" }).click();
  await page.getByTestId("server-key-select").locator("button").first().click();
  await page.getByRole("option", { name: new RegExp(KEY_NAME) }).click();
  await page.getByTestId("server-test-connection").click();
  await page
    .getByTestId("hostkey-trust-prompt")
    .waitFor({ state: "visible", timeout: 30_000 });
  await page.getByTestId("trust-host-key").click();
  await expect(page.getByTestId("test-result-success")).toBeVisible({
    timeout: 30_000,
  });
  await page.getByTestId("server-save").click();
  await expect(page.getByTestId("server-form")).toHaveCount(0, { timeout: 20_000 });

  const snap = await page.evaluate(() => window.meridian.app.bootstrap());
  const server = snap.servers.find((s) => s.name === SERVER_NAME);
  expect(server, "fixture server saved").toBeTruthy();
  return server!.id;
}

async function openTerminal(page: Page, serverId: string): Promise<Locator> {
  await gotoHash(page, `#/terminal/${serverId}`);
  const pane = panes(page).first();
  await pane.waitFor({ state: "visible", timeout: 20_000 });
  await expect
    .poll(async () => pane.getAttribute("data-status"), { timeout: 30_000 })
    .toBe("open");
  return pane;
}

async function withServer(
  name: string,
  fn: (ctx: { app: ElectronApplication; page: Page }) => Promise<void>,
): Promise<void> {
  const userData = mkdtempSync(join(tmpdir(), `meridian-t10b-${name}-`));
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(userData);
    app = launched.app;
    await fn(launched);
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
}

async function lastPid(pane: Locator): Promise<string> {
  let pid = "";
  await expect
    .poll(
      async () => {
        const text = await paneText(pane);
        const matches = [...text.matchAll(/pid-(\d+)/g)];
        pid = matches[matches.length - 1]?.[1] ?? "";
        return pid;
      },
      { timeout: 20_000, message: "expected pid-<number> output" },
    )
    .not.toBe("");
  return pid;
}

test("terminal session survives lock/unlock in the same shell", async () => {
  test.setTimeout(300_000);
  await withServer("lock-reattach", async ({ page }) => {
    const serverId = await setupServer(page);
    const pane = await openTerminal(page, serverId);
    await typeCommand(page, pane, "echo pid-$$");
    await waitForPaneText(pane, "pid-");
    const pidBefore = await lastPid(pane);

    await typeCommand(page, pane, "echo before-lock-$((1+1))");
    await waitForPaneText(pane, "before-lock-2");

    // Set a passcode, lock, unlock.
    await gotoHash(page, "#/settings/security");
    await page.getByTestId("security-new-passcode").waitFor({ state: "visible" });
    await page.getByTestId("security-new-passcode").fill(PASSCODE);
    await page.getByTestId("security-confirm-passcode").fill(PASSCODE);
    await page.getByTestId("security-set-passcode-button").click();
    await expect(page.getByTestId("sidebar-lock-now")).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("sidebar-lock-now").click();
    await page
      .getByTestId("lock-screen")
      .waitFor({ state: "visible", timeout: 20_000 });

    await page.getByTestId("lock-passcode-input").fill(PASSCODE);
    await page.getByTestId("lock-unlock-button").click();
    await expect(page.getByTestId("lock-screen")).toHaveCount(0, { timeout: 20_000 });

    // The pane is rebuilt from the backend session, replay included.
    await gotoHash(page, "#/terminal");
    const rebuilt = panes(page).first();
    await rebuilt.waitFor({ state: "visible", timeout: 20_000 });
    await waitForPaneText(rebuilt, "before-lock-2");

    await typeCommand(page, rebuilt, "echo after-$((2+2))");
    await waitForPaneText(rebuilt, "after-4");
    await typeCommand(page, rebuilt, "echo pid-$$");
    await waitForPaneText(rebuilt, "pid-");
    expect(await lastPid(rebuilt)).toBe(pidBefore);
  });
});

test("flood output spanning a lock is not lost after unlock (review round 1)", async () => {
  test.setTimeout(300_000);
  await withServer("lock-flood", async ({ page }) => {
    const serverId = await setupServer(page);
    await openTerminal(page, serverId);

    // Passcode first (locking from Settings keeps the one session).
    await gotoHash(page, "#/settings/security");
    await page.getByTestId("security-new-passcode").waitFor({ state: "visible" });
    await page.getByTestId("security-new-passcode").fill(PASSCODE);
    await page.getByTestId("security-confirm-passcode").fill(PASSCODE);
    await page.getByTestId("security-set-passcode-button").click();
    await expect(page.getByTestId("sidebar-lock-now")).toBeVisible({ timeout: 20_000 });
    await gotoHash(page, "#/terminal");
    const livePane = panes(page).first();
    await livePane.waitFor({ state: "visible", timeout: 20_000 });
    await expect
      .poll(async () => livePane.getAttribute("data-status"), { timeout: 30_000 })
      .toBe("open");

    await typeCommand(
      page,
      livePane,
      "clear; seq 1 60000 | sed 's/$/ flood/' ; echo flood-done-$((40+2))",
    );
    await page.waitForTimeout(150);
    await page.evaluate(() => window.meridian.lock.lockNow());
    await page
      .getByTestId("lock-screen")
      .waitFor({ state: "visible", timeout: 20_000 });
    await page.waitForTimeout(1_500);

    await page.getByTestId("lock-passcode-input").fill(PASSCODE);
    await page.getByTestId("lock-unlock-button").click();
    await expect(page.getByTestId("lock-screen")).toHaveCount(0, { timeout: 20_000 });

    const rebuilt = panes(page).first();
    await rebuilt.waitFor({ state: "visible", timeout: 20_000 });
    await waitForPaneText(rebuilt, "flood-done-42", 20_000);

    // The visible flood lines directly above the marker are contiguous
    // and end at 60000.
    const text = await paneText(rebuilt);
    const floodNums = [...text.matchAll(/(\d+) flood/g)].map((m) => Number(m[1]));
    expect(floodNums.length).toBeGreaterThan(0);
    expect(floodNums[floodNums.length - 1]).toBe(60000);
    for (let i = 1; i < floodNums.length; i++) {
      expect(floodNums[i]).toBe(floodNums[i - 1]! + 1);
    }
  });
});

test("multi-line paste is bracket-wrapped when the remote enabled bracketed paste", async () => {
  test.setTimeout(300_000);
  await withServer("bracketed-paste", async ({ app, page }) => {
    const serverId = await setupServer(page);
    const pane = await openTerminal(page, serverId);

    // Enable bracketed paste AFTER cat starts (the shell toggles mode 2004
    // around external commands): a background printf flips xterm's mode on
    // while cat -v owns stdin, so the wrapped paste becomes visible.
    await typeCommand(page, pane, String.raw`(sleep 1; printf '\e[?2004h') & cat -v`);
    await page.waitForTimeout(1_600);

    await app.evaluate(({ clipboard }) => {
      clipboard.writeText("echo bp-one\necho bp-two\n");
    });
    await pane.locator(".term-pane__host").click();
    await page.keyboard.press("Control+Shift+V");
    await page
      .getByTestId("paste-confirm")
      .waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForTimeout(600);
    await page.getByTestId("paste-confirm").click();

    await waitForPaneText(pane, "^[[200~");
    await waitForPaneText(pane, "bp-one");
    await page.keyboard.press("Control+C");
  });
});

test("OSC 9 from the remote shows a toast", async () => {
  test.setTimeout(300_000);
  await withServer("osc-notify", async ({ page }) => {
    const serverId = await setupServer(page);
    const pane = await openTerminal(page, serverId);
    await typeCommand(page, pane, String.raw`printf '\e]9;build done\a'`);
    await expect(page.getByTestId("toasts")).toContainText("build done", {
      timeout: 20_000,
    });
  });
});
