import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Security UI journey (T8d): first-run guide → set passcode → Lock now →
 * lock screen leaks nothing → wrong passcode → 5 failures show the lockout
 * countdown → relaunch starts locked; second profile: unlock returns to the
 * previous route, auto-lock persists, passcode removal works. Encrypted
 * backup round-trip into a fresh profile (Replace) and the audit tab.
 *
 * Every test uses its own fresh mkdtemp user-data directory; the backup file
 * lives in its own mkdtemp directory. Dialogs are driven by
 * MERIDIAN_TEST_DIALOG_SAVE / MERIDIAN_TEST_DIALOG_OPEN. No keys.install.
 */

const TEST_MASTER_KEY = randomBytes(32).toString("base64");
const SERVER_NAME = "Lock secret server";
const BACKUP_SERVER_NAME = "Backup secret server";
const PASSCODE = "correct-horse-42";
const BACKUP_PASSPHRASE = "backup-passphrase-42";

function currentUser(): string {
  return (
    process.env.MERIDIAN_SSHD_USER ??
    process.env.USER ??
    process.env.LOGNAME ??
    userInfo().username
  );
}

async function launch(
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

async function gotoHash(page: Page, hash: string): Promise<void> {
  await page.evaluate((h) => {
    window.location.hash = h;
  }, hash);
}

async function addPasswordServer(page: Page, name: string): Promise<void> {
  await gotoHash(page, "#/servers");
  await page.getByTestId("add-server-button").click();
  await page.getByTestId("server-form").waitFor({ state: "visible" });
  await page.getByTestId("server-name").fill(name);
  await page.getByTestId("server-host").fill("127.0.0.1");
  await page.getByTestId("server-port").fill("1");
  await page.getByTestId("server-username").fill(currentUser());
  await page.getByTestId("server-password").fill("irrelevant-secret");
  await page.getByTestId("server-save").click();
  await expect(page.getByTestId("server-form")).toHaveCount(0, { timeout: 20_000 });
  await expect(page.locator("table").getByText(name)).toBeVisible({
    timeout: 20_000,
  });
}

async function setPasscode(page: Page, passcode: string): Promise<void> {
  await gotoHash(page, "#/settings/security");
  await page.getByTestId("security-new-passcode").waitFor({ state: "visible" });
  await page.getByTestId("security-new-passcode").fill(passcode);
  await page.getByTestId("security-confirm-passcode").fill(passcode);
  await page.getByTestId("security-set-passcode-button").click();
  await expect(page.getByTestId("sidebar-lock-now")).toBeVisible({
    timeout: 20_000,
  });
}

async function setAutoLock(page: Page, value: string): Promise<void> {
  const select = page.getByTestId("security-autolock-select");
  await select.locator("button").first().click();
  await page.getByRole("option", { name: new RegExp(`After ${value} minute`) }).click();
  await expect
    .poll(
      async () =>
        page
          .evaluate(() => window.meridian.app.bootstrap())
          .then((s) => s.settings.security.autoLockMinutes),
      { timeout: 15_000 },
    )
    .toBe(Number(value));
}

/**
 * Settings two-column layout at >=900px: content top aligns with the nav top
 * (within 40px) and the nav/content boxes never intersect, at scroll top and
 * after scrolling the page to the bottom.
 */
async function expectSettingsLayout(page: Page): Promise<void> {
  const measure = async (): Promise<{ topDiff: number; intersects: boolean }> =>
    page.evaluate(() => {
      const nav = document.querySelector(".settings-nav");
      const content = document.querySelector(".settings-content");
      if (!nav || !content) return { topDiff: 9999, intersects: true };
      const n = nav.getBoundingClientRect();
      const c = content.getBoundingClientRect();
      const intersects =
        n.left < c.right && c.left < n.right && n.top < c.bottom && c.top < n.bottom;
      return { topDiff: Math.abs(c.top - n.top), intersects };
    });

  const atTop = await measure();
  expect(atTop.topDiff).toBeLessThanOrEqual(40);
  expect(atTop.intersects).toBe(false);

  // Scroll the content column to the bottom, then re-measure.
  await page.evaluate(() => {
    const scroller =
      document.querySelector(".app-content") ?? document.scrollingElement;
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
  await expect
    .poll(async () => (await measure()).intersects, { timeout: 10_000 })
    .toBe(false);

  // Back to the top for the next measurement.
  await page.evaluate(() => {
    const scroller =
      document.querySelector(".app-content") ?? document.scrollingElement;
    if (scroller) scroller.scrollTop = 0;
  });
}

test("first-run guide, passcode lock screen leaks nothing, lockout countdown, relaunch locked", async () => {
  test.setTimeout(240_000);
  const userData = mkdtempSync(join(tmpdir(), "meridian-security-lock-e2e-"));
  let app: ElectronApplication | null = null;

  try {
    const first = await launch(userData);
    app = first.app;
    let page = first.page;
    await page.getByTestId("titlebar").waitFor({ state: "visible", timeout: 20_000 });

    // Fresh profile: the first-run guide replaces the empty dashboard.
    await expect(page.getByTestId("first-run-guide")).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByTestId("onboarding-step-key")).toBeVisible();
    await expect(page.getByTestId("onboarding-step-server")).toBeVisible();
    await expect(page.getByTestId("onboarding-step-passcode")).toBeVisible();
    // With zero servers the search/filter toolbar is not rendered and the
    // guide sits above the fleet pulse chart.
    await expect(page.getByTestId("overview-search")).toHaveCount(0);
    const guideBox = await page.getByTestId("first-run-guide").boundingBox();
    const pulseBox = await page.getByTestId("fleet-pulse").boundingBox();
    expect(guideBox).not.toBeNull();
    expect(pulseBox).not.toBeNull();
    expect(guideBox!.y).toBeLessThan(pulseBox!.y);

    await addPasswordServer(page, SERVER_NAME);
    await setPasscode(page, PASSCODE);
    await setAutoLock(page, "5");

    // Lock now: only the lock screen + window frame remain in the DOM.
    await page.getByTestId("sidebar-lock-now").click();
    await page
      .getByTestId("lock-screen")
      .waitFor({ state: "visible", timeout: 20_000 });
    await expect(page.getByText(SERVER_NAME)).toHaveCount(0);
    await expect(page.getByTestId("sidebar")).toHaveCount(0);
    await expect(page.getByTestId("page-title")).toHaveCount(0);
    await expect(page.getByTestId("lock-passcode-input")).toBeFocused();

    // Wrong passcode: clear error, still on the lock screen.
    const input = page.getByTestId("lock-passcode-input");
    await input.fill("wrong-passcode");
    await input.press("Enter");
    await expect(page.getByTestId("lock-error")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("lock-error")).toContainText(/incorrect/i);

    // Four more failures (five total) trigger the lockout countdown.
    for (let attempt = 2; attempt <= 5; attempt += 1) {
      await input.fill(`wrong-passcode-${attempt}`);
      await input.press("Enter");
      if (attempt < 5) {
        await expect(page.getByTestId("lock-error")).toContainText(/incorrect/i, {
          timeout: 15_000,
        });
      }
    }
    await expect(page.getByTestId("lock-countdown")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("lock-countdown")).toContainText(/Try again in/);
    await expect(input).toBeDisabled();
    await expect(page.getByTestId("lock-unlock-button")).toBeDisabled();

    // Relaunch with the same profile: starts on the lock screen.
    await app.close();
    app = null;
    const second = await launch(userData);
    app = second.app;
    page = second.page;
    await page
      .getByTestId("lock-screen")
      .waitFor({ state: "visible", timeout: 30_000 });
    await expect(page.getByText(SERVER_NAME)).toHaveCount(0);
    await expect(page.getByTestId("sidebar")).toHaveCount(0);
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});

test("unlock returns to the previous route with data; auto-lock saved; remove passcode", async () => {
  test.setTimeout(240_000);
  const userData = mkdtempSync(join(tmpdir(), "meridian-security-unlock-e2e-"));
  let app: ElectronApplication | null = null;

  try {
    const launched = await launch(userData);
    app = launched.app;
    const page = launched.page;
    await page.getByTestId("titlebar").waitFor({ state: "visible", timeout: 20_000 });

    await addPasswordServer(page, SERVER_NAME);
    await setPasscode(page, PASSCODE);
    await setAutoLock(page, "5");

    // Be on the Servers route when locking.
    await gotoHash(page, "#/servers");
    await expect(page.locator("table").getByText(SERVER_NAME)).toBeVisible();
    await page.getByTestId("sidebar-lock-now").click();
    await page
      .getByTestId("lock-screen")
      .waitFor({ state: "visible", timeout: 20_000 });

    // One wrong attempt (audited as a failed unlock), then the right one.
    await page.getByTestId("lock-passcode-input").fill("wrong-passcode-once");
    await page.getByTestId("lock-unlock-button").click();
    await expect(page.getByTestId("lock-error")).toBeVisible({ timeout: 15_000 });

    // Correct passcode returns to Servers with data loaded (no restart).
    await page.getByTestId("lock-passcode-input").fill(PASSCODE);
    await page.getByTestId("lock-unlock-button").click();
    await page.getByTestId("sidebar").waitFor({ state: "visible", timeout: 20_000 });
    const hash = await page.evaluate(() => window.location.hash);
    expect(hash).toContain("/servers");
    await expect(page.locator("table").getByText(SERVER_NAME)).toBeVisible({
      timeout: 20_000,
    });

    // Auto-lock setting was saved.
    const snap = await page.evaluate(() => window.meridian.app.bootstrap());
    expect(snap.settings.security.autoLockMinutes).toBe(5);

    // The failed unlock is audited with a humanized detail (raw in title).
    await gotoHash(page, "#/logs");
    await page.getByRole("tab", { name: "Audit" }).click();
    const outcomeFilter = page.getByTestId("audit-outcome-filter");
    await outcomeFilter.locator("button").first().click();
    await page.getByRole("option", { name: "Failed" }).click();
    const detailCell = page
      .locator('[data-testid="audit-row-detail"]', { hasText: "Incorrect passcode" })
      .first();
    await expect(detailCell).toBeVisible({ timeout: 20_000 });
    expect(await detailCell.getAttribute("title")).toContain("AUTH_FAILED");

    // Remove the passcode (current passcode + confirm dialog).
    await gotoHash(page, "#/settings/security");
    await page.getByTestId("security-remove-current-passcode").fill(PASSCODE);
    await page.getByTestId("security-remove-passcode-button").click();
    await page
      .locator(".modal__footer")
      .getByRole("button", { name: "Remove passcode" })
      .click();
    await expect(page.getByTestId("sidebar-lock-now")).toHaveCount(0, {
      timeout: 20_000,
    });
    const lockStatus = await page.evaluate(() => window.meridian.lock.status());
    expect(lockStatus.enabled).toBe(false);
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});

test("encrypted backup round-trip into a fresh profile and audit tab", async () => {
  test.setTimeout(300_000);
  const sourceData = mkdtempSync(join(tmpdir(), "meridian-security-backup-src-"));
  const destData = mkdtempSync(join(tmpdir(), "meridian-security-backup-dst-"));
  const backupDir = mkdtempSync(join(tmpdir(), "meridian-security-backup-file-"));
  const backupPath = join(backupDir, "meridian-backup.mbak");
  let app: ElectronApplication | null = null;

  try {
    // ---- Source profile: generate a key, add a password server, set a
    // passcode (audited), export an encrypted backup. ----
    const source = await launch(sourceData, {
      MERIDIAN_TEST_DIALOG_SAVE: backupPath,
    });
    app = source.app;
    const page = source.page;
    await page.getByTestId("titlebar").waitFor({ state: "visible", timeout: 20_000 });

    await gotoHash(page, "#/keys");
    await page.getByTestId("generate-key-button").click();
    await page.getByTestId("generate-key-form").waitFor({ state: "visible" });
    await page.getByTestId("key-generate-name").fill("backup-test-key");
    await page.getByTestId("key-generate-algorithm").locator("button").first().click();
    await page.getByRole("option", { name: "Ed25519" }).click();
    await page.getByTestId("key-generate-submit").click();
    await expect(page.getByTestId("generate-key-form")).toHaveCount(0, {
      timeout: 20_000,
    });

    await addPasswordServer(page, BACKUP_SERVER_NAME);
    await setPasscode(page, PASSCODE);

    await gotoHash(page, "#/settings/data");
    await page.getByTestId("backup-export-passphrase").waitFor({
      state: "visible",
    });

    // Settings two-column layout at the default size and at 1000x700.
    await expectSettingsLayout(page);
    await page.setViewportSize({ width: 1000, height: 700 });
    await expect
      .poll(async () => page.evaluate(() => window.innerWidth), { timeout: 10_000 })
      .toBeGreaterThanOrEqual(900);
    await expectSettingsLayout(page);
    await page.getByTestId("backup-export-passphrase").fill(BACKUP_PASSPHRASE);
    await page.getByTestId("backup-export-confirm").fill(BACKUP_PASSPHRASE);
    await page.getByTestId("backup-export-button").click();
    await expect(page.getByTestId("backup-export-result")).toBeVisible({
      timeout: 30_000,
    });
    expect(existsSync(backupPath)).toBe(true);
    const backupBytes = readFileSync(backupPath, "utf8");
    expect(backupBytes).not.toContain(BACKUP_SERVER_NAME);

    // ---- Audit tab lists the backup + passcode actions; outcome filter. ----
    await gotoHash(page, "#/logs");
    await page.getByRole("tab", { name: "Audit" }).click();
    const auditTable = page.getByTestId("audit-table");
    await expect(auditTable).toContainText("Encrypted backup exported", {
      timeout: 20_000,
    });
    await expect(auditTable).toContainText("Passcode set");
    const successRows = await page
      .locator('[data-testid="audit-row-action"]', { hasText: "Passcode set" })
      .count();
    expect(successRows).toBeGreaterThanOrEqual(1);

    const outcomeFilter = page.getByTestId("audit-outcome-filter");
    await outcomeFilter.locator("button").first().click();
    await page.getByRole("option", { name: "Failed" }).click();
    await expect(
      page.locator('[data-testid="audit-row-action"]', { hasText: "Passcode set" }),
    ).toHaveCount(0, { timeout: 15_000 });

    await app.close();
    app = null;

    // ---- Fresh destination profile: wrong passphrase, then Replace. ----
    const dest = await launch(destData, {
      MERIDIAN_TEST_DIALOG_OPEN: backupPath,
    });
    app = dest.app;
    const destPage = dest.page;
    await destPage.getByTestId("titlebar").waitFor({
      state: "visible",
      timeout: 20_000,
    });

    await gotoHash(destPage, "#/settings/data");
    await destPage.getByTestId("backup-restore-passphrase").waitFor({
      state: "visible",
    });

    await destPage.getByTestId("backup-restore-passphrase").fill("wrong-passphrase");
    await destPage.getByTestId("backup-inspect-button").click();
    await expect(
      destPage.getByText("Wrong passphrase or damaged backup file"),
    ).toBeVisible({ timeout: 20_000 });
    await expect(destPage.getByTestId("backup-review")).toHaveCount(0);

    await destPage.getByTestId("backup-restore-passphrase").fill(BACKUP_PASSPHRASE);
    await destPage.getByTestId("backup-inspect-button").click();
    await expect(destPage.getByTestId("backup-review")).toBeVisible({
      timeout: 20_000,
    });
    await expect(destPage.getByTestId("backup-count-servers")).toHaveText("1");
    await expect(destPage.getByTestId("backup-count-keys")).toHaveText("1");
    await expect(destPage.getByTestId("backup-review-counts")).toContainText(
      "Stored secrets",
    );

    await destPage.getByTestId("backup-mode-replace").click();
    await expect(destPage.getByTestId("backup-replace-warning")).toContainText(
      "overwrite",
    );
    await destPage.getByTestId("backup-replace-confirm").fill("REPLACE");
    await destPage.getByTestId("backup-restore-button").click();
    await expect(destPage.getByTestId("backup-restore-result")).toBeVisible({
      timeout: 30_000,
    });

    // The server appears on the Servers page without a restart.
    await gotoHash(destPage, "#/servers");
    await expect(destPage.locator("table").getByText(BACKUP_SERVER_NAME)).toBeVisible({
      timeout: 20_000,
    });
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(sourceData, { recursive: true, force: true });
    rmSync(destData, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
  }
});
