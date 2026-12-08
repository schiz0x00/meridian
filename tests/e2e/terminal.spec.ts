import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Locator, Page } from "@playwright/test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Terminal journey against the local sshd fixture: add a key + server
 * through the UI (trust the host key), open a session, run commands
 * including a 3 MB output burst (fails without flow-control acks),
 * a second tab, a split, page navigation persistence, exit + reconnect,
 * and a live theme change from Settings.
 *
 * Requires: `bash scripts/test-sshd.sh start`. Never calls keys.install.
 */

const TEST_MASTER_KEY = randomBytes(32).toString("base64");
const KEY_NAME = "fixture-key";
const SERVER_NAME = "Fixture server";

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

/** Visible text of the DOM renderer's rows for one pane locator. */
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
  page: Page,
  pane: Locator,
  needle: string,
  timeout: number,
): Promise<void> {
  await expect
    .poll(
      async () => {
        const text = await paneText(pane);
        return text.includes(needle);
      },
      { timeout, message: `expected pane to contain ${JSON.stringify(needle)}` },
    )
    .toBe(true);
  void page;
}

function panes(page: Page): Locator {
  return page.locator('[data-testid="term-panes"] [data-testid="terminal-pane"]');
}

async function typeCommand(page: Page, pane: Locator, command: string): Promise<void> {
  await pane.locator(".term-pane__host").click();
  await page.keyboard.type(`${command}\n`, { delay: 5 });
}

test("terminal workspace against local sshd", async () => {
  test.setTimeout(600_000);
  const fixtureKey = findFixtureKey();
  expect(
    existsSync(fixtureKey),
    `fixture key exists at ${fixtureKey} (run bash scripts/test-sshd.sh start)`,
  ).toBe(true);
  const userData = mkdtempSync(join(tmpdir(), "meridian-terminal-e2e-"));
  let app: ElectronApplication | null = null;

  try {
    const launched = await launch(userData);
    app = launched.app;
    const page = launched.page;

    // ---- Import fixture key ----
    await gotoHash(page, "#/keys");
    await page.getByTestId("import-key-button").click();
    await page.getByTestId("import-key-form").waitFor({ state: "visible" });
    await page.getByTestId("key-import-name").fill(KEY_NAME);
    await page.getByTestId("key-import-file").setInputFiles(fixtureKey);
    await expect
      .poll(() => page.getByTestId("key-import-private-key").inputValue())
      .toContain("BEGIN OPENSSH PRIVATE KEY");
    await page.getByTestId("key-import-submit").click();
    await expect(page.getByTestId("import-key-form")).toHaveCount(0, {
      timeout: 20_000,
    });

    // ---- Add server + trust host key + save ----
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
    const trustPrompt = page.getByTestId("hostkey-trust-prompt");
    await trustPrompt.waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId("trust-host-key").click();
    await expect(page.getByTestId("test-result-success")).toBeVisible({
      timeout: 30_000,
    });
    await page.getByTestId("server-save").click();
    await expect(page.getByTestId("server-form")).toHaveCount(0, { timeout: 20_000 });

    const snap = await page.evaluate(() => window.meridian.app.bootstrap());
    const server = snap.servers.find((s) => s.name === SERVER_NAME);
    expect(server, "fixture server saved").toBeTruthy();
    const serverId = server!.id;

    // ---- Open a session via the terminal route for that server ----
    await gotoHash(page, `#/terminal/${serverId}`);
    const firstPane = panes(page).first();
    await firstPane.waitFor({ state: "visible", timeout: 20_000 });
    await expect
      .poll(async () => firstPane.getAttribute("data-status"), { timeout: 30_000 })
      .toBe("open");
    await expect(panes(page)).toHaveCount(1);
    await page.getByTestId("term-tab").first().waitFor({ state: "visible" });

    // ---- Basic round trip ----
    await typeCommand(page, firstPane, "echo $((6*7))-ok");
    await waitForPaneText(page, firstPane, "42-ok", 20_000);

    // ---- 60k lines of output ----
    await typeCommand(page, firstPane, "seq 1 60000; echo done-$((1+1))");
    await waitForPaneText(page, firstPane, "done-2", 60_000);

    // ---- 3 MB burst: stalls without acks ----
    await typeCommand(
      page,
      firstPane,
      "head -c 3000000 /dev/zero | base64 -w 120; echo big-$((2+2))",
    );
    await waitForPaneText(page, firstPane, "big-4", 60_000);

    // ---- Second tab is independent ----
    await page.getByTestId("new-session-button").click();
    await expect(page.getByTestId("term-tab")).toHaveCount(2, { timeout: 20_000 });
    const secondPane = panes(page).first();
    await expect
      .poll(async () => secondPane.getAttribute("data-status"), { timeout: 30_000 })
      .toBe("open");
    await typeCommand(page, secondPane, "echo tab2-$((3+3))");
    await waitForPaneText(page, secondPane, "tab2-6", 20_000);
    // Switch back to tab 1 and confirm it did not receive tab2 output.
    await page.getByTestId("term-tab-button").first().click();
    const firstTabText = await paneText(panes(page).first());
    expect(firstTabText).not.toContain("tab2-6");
    await page.getByTestId("term-tab-button").nth(1).click();

    // ---- Split the active pane ----
    await panes(page).first().getByTestId("pane-split-right").click();
    await expect(panes(page)).toHaveCount(2, { timeout: 20_000 });
    await expect(page.getByTestId("term-split")).toHaveCount(1);
    const splitPane = panes(page).nth(1);
    await expect
      .poll(async () => splitPane.getAttribute("data-status"), { timeout: 30_000 })
      .toBe("open");

    // ---- Navigate away and back: output survives ----
    await gotoHash(page, "#/servers");
    await page
      .getByTestId("add-server-button")
      .waitFor({ state: "visible", timeout: 20_000 });
    await gotoHash(page, "#/terminal");
    await expect(panes(page)).toHaveCount(2, { timeout: 20_000 });
    await waitForPaneText(page, panes(page).first(), "tab2-6", 20_000);

    // ---- exit -> ended banner -> Reconnect ----
    const exitPane = panes(page).nth(1);
    await typeCommand(page, exitPane, "exit");
    const banner = exitPane.getByTestId("pane-ended-banner");
    await banner.waitFor({ state: "visible", timeout: 20_000 });
    await expect(banner).toContainText(/Session ended/);
    await exitPane.getByTestId("pane-reconnect").click();
    await expect
      .poll(async () => exitPane.getAttribute("data-status"), { timeout: 30_000 })
      .toBe("open");
    await expect(banner).toHaveCount(0);
    // Old scrollback is still above the separator after reconnect.
    await typeCommand(page, exitPane, "echo back-$((5+5))");
    await waitForPaneText(page, exitPane, "back-10", 20_000);

    // ---- Theme change in Settings applies to the terminal ----
    const bgBefore = await panes(page)
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    await gotoHash(page, "#/settings/terminal");
    await page.getByTestId("settings-terminal-theme").waitFor({ state: "visible" });
    await page.getByTestId("settings-terminal-theme").locator("button").first().click();
    await page.getByRole("option", { name: /GitHub Light/ }).click();
    await gotoHash(page, "#/terminal");
    await panes(page).first().waitFor({ state: "visible", timeout: 20_000 });
    await expect
      .poll(
        async () =>
          panes(page)
            .first()
            .evaluate((el) => getComputedStyle(el).backgroundColor),
        { timeout: 20_000 },
      )
      .not.toBe(bgBefore);
    const bgAfter = await panes(page)
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(bgAfter).toBe("rgb(255, 255, 255)"); // GitHub Light background
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});
