import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Locator, Page } from "@playwright/test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Terminal interaction journeys (review round 1): menu keyboard support,
 * even splits, broadcast input, sticky Ctrl, Ctrl+Shift+Arrow focus,
 * font-size resize, search feedback, multi-line paste confirmation.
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
  timeout = 20_000,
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

/** Import the fixture key and add the fixture server; returns the server id. */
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

/** Click a toolbar action inline, or via the narrow-pane "more" menu. */
async function clickPaneAction(
  page: Page,
  pane: Locator,
  inlineTestId: string,
  menuTestId: string,
): Promise<void> {
  const inline = pane.getByTestId(inlineTestId);
  if (await inline.isVisible()) {
    await inline.click();
    return;
  }
  await pane.getByTestId("pane-overflow").click();
  await page.getByTestId(menuTestId).click();
}

async function withServer(
  name: string,
  fn: (ctx: { app: ElectronApplication; page: Page }) => Promise<void>,
): Promise<void> {
  const userData = mkdtempSync(join(tmpdir(), `meridian-terminal-${name}-`));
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

test("tab menu keyboard support (Escape/arrows/Enter) and even split", async () => {
  test.setTimeout(300_000);
  await withServer("menu-split", async ({ page }) => {
    const serverId = await setupServer(page);
    await openTerminal(page, serverId);

    await page.getByTestId("new-session-button").click();
    await expect(page.getByTestId("term-tab")).toHaveCount(2, { timeout: 20_000 });

    // Escape closes the tab menu, restores focus to the opener, and does
    // not leave the backdrop blocking the next click.
    await page.getByTestId("term-tab-menu-button").first().click();
    await page.getByTestId("tab-menu").waitFor({ state: "visible" });
    await expect(page.getByTestId("tab-menu-duplicate")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("tab-menu")).toHaveCount(0);
    await expect(page.getByTestId("term-tab-menu-button").first()).toBeFocused();
    await page.getByTestId("term-tab-button").nth(1).click();
    await expect(page.getByTestId("term-tab-button").nth(1)).toHaveAttribute(
      "aria-selected",
      "true",
    );

    // Arrow keys move, Home/End jump, Enter activates (Duplicate).
    await page.getByTestId("term-tab-menu-button").first().click();
    await page.getByTestId("tab-menu-duplicate").waitFor({ state: "visible" });
    await page.keyboard.press("ArrowDown");
    await expect(page.getByTestId("tab-menu-reconnect")).toBeFocused();
    await page.keyboard.press("End");
    await expect(page.getByTestId("tab-menu-close-others")).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(page.getByTestId("tab-menu-close")).toBeFocused();
    await page.keyboard.press("Home");
    await expect(page.getByTestId("tab-menu-duplicate")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("term-tab")).toHaveCount(3, { timeout: 20_000 });
    await expect(page.getByTestId("tab-menu")).toHaveCount(0);

    // Split right starts 50/50: pane widths differ by less than 5%.
    await page.getByTestId("term-tab-button").first().click();
    await panes(page).first().getByTestId("pane-split-right").click();
    await expect(panes(page)).toHaveCount(2, { timeout: 20_000 });
    await expect
      .poll(
        async () => {
          const a = await panes(page).nth(0).boundingBox();
          const b = await panes(page).nth(1).boundingBox();
          if (!a || !b) return false;
          const avg = (a.width + b.width) / 2;
          return Math.abs(a.width - b.width) / avg < 0.05;
        },
        { timeout: 15_000, message: "split panes should be ~equal width" },
      )
      .toBe(true);
    const boxA = await panes(page).nth(0).boundingBox();
    const boxB = await panes(page).nth(1).boundingBox();
    expect(boxA && boxB).toBeTruthy();
    expect(
      Math.abs(boxA!.width - boxB!.width) / ((boxA!.width + boxB!.width) / 2),
    ).toBeLessThan(0.05);
  });
});

test("sticky Ctrl interrupts sleep; broadcast; focus nav; font size", async () => {
  test.setTimeout(300_000);
  await withServer("interactions", async ({ page }) => {
    const serverId = await setupServer(page);
    const pane = await openTerminal(page, serverId);

    // ---- Sticky Ctrl: sleep 300, tap Ctrl then c ----
    await typeCommand(page, pane, "sleep 300");
    await page.waitForTimeout(400);
    await page.getByTestId("quickkey-ctrl").click();
    await expect(page.getByTestId("quickkey-ctrl")).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await pane.locator(".term-pane__host").click();
    await page.keyboard.press("c");
    await expect(page.getByTestId("quickkey-ctrl")).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    await typeCommand(page, pane, "echo int-$((2*4))");
    await waitForPaneText(pane, "int-8");

    // ---- Split, then Ctrl+Shift+ArrowRight moves focus to the new pane ----
    await pane.getByTestId("pane-split-right").click();
    await expect(panes(page)).toHaveCount(2, { timeout: 20_000 });
    const pane0 = panes(page).nth(0);
    const pane1 = panes(page).nth(1);
    await expect
      .poll(async () => pane1.getAttribute("data-status"), { timeout: 30_000 })
      .toBe("open");
    await pane0.locator(".term-pane__host").click();
    await page.keyboard.press("Control+Shift+ArrowRight");
    await page.keyboard.type("echo nav-$((1+9))\n", { delay: 5 });
    await waitForPaneText(pane1, "nav-10");
    expect(await paneText(pane0)).not.toContain("nav-10");

    // ---- Broadcast on: typing reaches both panes ----
    await clickPaneAction(page, pane0, "pane-broadcast", "pane-menu-broadcast");
    await expect(page.locator(".term-tab__badge")).toBeVisible();
    await typeCommand(page, pane0, "echo bc-$((3*3))");
    await waitForPaneText(pane0, "bc-9");
    await waitForPaneText(pane1, "bc-9");

    // ---- Broadcast off: typing reaches only the focused pane ----
    await clickPaneAction(page, pane0, "pane-broadcast", "pane-menu-broadcast");
    await expect(page.locator(".term-tab__badge")).toHaveCount(0);
    await typeCommand(page, pane1, "echo off-$((4*4))");
    await waitForPaneText(pane1, "off-16");
    expect(await paneText(pane0)).not.toContain("off-16");

    // ---- Font size increase changes reported cols×rows ----
    const statusBefore = await pane0.getByTestId("pane-status").innerText();
    await clickPaneAction(page, pane0, "pane-font-increase", "pane-menu-font-increase");
    await expect
      .poll(async () => pane0.getByTestId("pane-status").innerText(), {
        timeout: 15_000,
      })
      .not.toBe(statusBefore);
  });
});

test("search feedback and multi-line paste confirmation", async () => {
  test.setTimeout(300_000);
  await withServer("search-paste", async ({ app, page }) => {
    const serverId = await setupServer(page);
    const pane = await openTerminal(page, serverId);

    await typeCommand(page, pane, "for i in 1 2 3; do echo findme-$i; done");
    await waitForPaneText(pane, "findme-3");

    // Search shows "N of 4" (3 output lines + the echoed command line)
    // while typing, and "No results" for misses.
    await pane.getByTestId("pane-search").click();
    const input = pane.getByTestId("pane-search-input");
    await input.waitFor({ state: "visible" });
    await input.fill("findme");
    await expect
      .poll(async () => pane.locator(".term-pane__search-info").innerText(), {
        timeout: 15_000,
      })
      .toMatch(/of 4/);
    await input.fill("zzznope999");
    await expect
      .poll(async () => pane.locator(".term-pane__search-info").innerText(), {
        timeout: 15_000,
      })
      .toBe("No results");
    await page.keyboard.press("Escape");
    await expect(input).toHaveCount(0);

    // Multi-line paste asks for confirmation; confirming sends both lines.
    // The fixture shell has bracketed paste on, so the lines land in the
    // edit buffer as one paste (T10b) and run on Enter.
    await app.evaluate(({ clipboard }) => {
      clipboard.writeText("echo paste1-$((1+2))\necho paste2-$((3+4))\n");
    });
    await pane.locator(".term-pane__host").click();
    await page.keyboard.press("Control+Shift+V");
    await page
      .getByTestId("paste-confirm")
      .waitFor({ state: "visible", timeout: 15_000 });
    // Let the modal enter animation finish so the button is stable to click.
    await page.waitForTimeout(600);
    await page.getByTestId("paste-confirm").click();
    await page.keyboard.press("Enter");
    await waitForPaneText(pane, "paste1-3");
    await waitForPaneText(pane, "paste2-7");
  });
});
