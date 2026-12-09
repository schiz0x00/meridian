import { test, expect } from "@playwright/test";
import type { ElectronApplication } from "@playwright/test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findFixtureKey, gotoHash, launchAppInDir } from "./helpers/app";

/**
 * T12a journey: with passphrase mode forced (MERIDIAN_FORCE_PASSPHRASE_MODE=1
 * together with MERIDIAN_TEST_MODE=1), first launch shows the create screen;
 * creating the passphrase lets the app run and a fixture key be imported;
 * relaunching the same profile shows the unlock screen with nothing about
 * the key in the DOM; a wrong passphrase errors inline and the right one
 * brings the key back — all without a restart after unlock.
 */

const PASSPHRASE = "correct-horse-passphrase-1";
const WRONG = "wrong-passphrase-9";
const KEY_NAME = "passphrase-fixture-key";

test("create passphrase, store a key, relaunch locked, unlock wrong then right", async () => {
  test.setTimeout(300_000);
  const userData = mkdtempSync(join(tmpdir(), "meridian-secrets-passphrase-e2e-"));
  const env = { MERIDIAN_FORCE_PASSPHRASE_MODE: "1" };
  let app: ElectronApplication | null = null;

  try {
    // ---- First launch: create screen, validation, then the shell. ----
    const first = await launchAppInDir(userData, env);
    app = first.app;
    let page = first.page;

    await page
      .getByTestId("secrets-unlock-screen")
      .waitFor({ state: "visible", timeout: 30_000 });
    await expect(page.getByTestId("secrets-create-warning")).toBeVisible();
    await expect(page.getByTestId("secrets-create-warning")).toContainText(
      /cannot be recovered/i,
    );
    await expect(page.getByTestId("secrets-create-warning")).toContainText(/lost/i);
    await expect(page.getByTestId("secrets-passphrase-input")).toBeFocused();
    await expect(page.getByTestId("sidebar")).toHaveCount(0);
    await expect(page.getByTestId("titlebar")).toHaveCount(0);

    // Too short.
    await page.getByTestId("secrets-passphrase-input").fill("short");
    await page.getByTestId("secrets-confirm-input").fill("short");
    await page.getByTestId("secrets-create-button").click();
    await expect(
      page.getByText("Passphrase must be at least 8 characters."),
    ).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByTestId("secrets-unlock-screen")).toBeVisible();

    // Mismatch.
    await page.getByTestId("secrets-passphrase-input").fill(PASSPHRASE);
    await page.getByTestId("secrets-confirm-input").fill(`${PASSPHRASE}x`);
    await page.getByTestId("secrets-create-button").click();
    await expect(page.getByText(/do not match/i)).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("secrets-unlock-screen")).toBeVisible();

    // Create it; the app continues without a restart.
    await page.getByTestId("secrets-passphrase-input").fill(PASSPHRASE);
    await page.getByTestId("secrets-confirm-input").fill(PASSPHRASE);
    await page.getByTestId("secrets-create-button").click();
    await page.getByTestId("titlebar").waitFor({ state: "visible", timeout: 30_000 });
    await expect(page.getByTestId("secrets-unlock-screen")).toHaveCount(0);

    // Settings > Security names the protection in plain words.
    await gotoHash(page, "#/settings/security");
    await expect(page.getByTestId("security-secrets-mode")).toContainText(
      "Passphrase",
      {
        timeout: 20_000,
      },
    );

    // Import the fixture key so a secret is stored.
    const fixtureKey = findFixtureKey();
    expect(
      existsSync(fixtureKey),
      `fixture key exists at ${fixtureKey} (run bash scripts/test-sshd.sh start)`,
    ).toBe(true);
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
    await expect(page.getByText(KEY_NAME).first()).toBeVisible({ timeout: 20_000 });

    await app.close();
    app = null;

    // ---- Relaunch: unlock screen, nothing about the key in the DOM. ----
    const second = await launchAppInDir(userData, env);
    app = second.app;
    page = second.page;

    await page
      .getByTestId("secrets-unlock-screen")
      .waitFor({ state: "visible", timeout: 30_000 });
    await expect(page.getByTestId("secrets-confirm-input")).toHaveCount(0);
    await expect(page.getByText(KEY_NAME)).toHaveCount(0);
    await expect(page.getByTestId("sidebar")).toHaveCount(0);
    await expect(page.getByTestId("titlebar")).toHaveCount(0);
    await expect(page.getByTestId("secrets-passphrase-input")).toBeFocused();

    // Wrong passphrase: inline error, still on the screen.
    await page.getByTestId("secrets-passphrase-input").fill(WRONG);
    await page.getByTestId("secrets-passphrase-input").press("Enter");
    await expect(page.getByTestId("secrets-error")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("secrets-error")).toContainText(/wrong passphrase/i);
    await expect(page.getByTestId("secrets-unlock-screen")).toBeVisible();

    // Right passphrase: shell returns and the key is visible again.
    await page.getByTestId("secrets-passphrase-input").fill(PASSPHRASE);
    await page.getByTestId("secrets-unlock-button").click();
    await page.getByTestId("titlebar").waitFor({ state: "visible", timeout: 30_000 });
    await expect(page.getByTestId("secrets-unlock-screen")).toHaveCount(0);

    await gotoHash(page, "#/keys");
    await expect(page.getByText(KEY_NAME).first()).toBeVisible({ timeout: 20_000 });

    // Bootstrap confirms the store is unlocked passphrase mode.
    const snap = await page.evaluate(() => window.meridian.app.bootstrap());
    expect(snap.secrets.mode).toBe("passphrase");
    expect(snap.secrets.locked).toBe(false);
    expect(snap.secrets.initialized).toBe(true);
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});
