import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

const TEST_MASTER_KEY = randomBytes(32).toString("base64");

function launchEnv(userData: string): Record<string, string> {
  return {
    ...process.env,
    MERIDIAN_TEST_MODE: "1",
    MERIDIAN_TEST_MASTER_KEY: TEST_MASTER_KEY,
    MERIDIAN_USER_DATA: userData,
  } as Record<string, string>;
}

async function firstWindow(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow();
  await page.waitForLoadState("domcontentloaded");
  return page;
}

test("smoke: secure window, bootstrap IPC, theme persistence", async () => {
  test.setTimeout(60_000);

  const userData = mkdtempSync(join(tmpdir(), "meridian-e2e-"));
  const env = launchEnv(userData);
  const screenshotPath = join("test-results", "smoke.png");

  let app: ElectronApplication | null = null;
  try {
    // ---- First launch ----
    app = await _electron.launch({ args: ["."], env });
    let page = await firstWindow(app);

    // Title + brand text.
    expect(await page.title()).toContain("Meridian");
    await expect(page.getByText("Meridian", { exact: true })).toBeVisible();
    await expect(page.getByTestId("titlebar")).toBeVisible();
    await expect(page.getByTestId("status-bar")).toBeVisible();

    // Bootstrap IPC returns a real snapshot.
    const snapshot = await page.evaluate(() => window.meridian.app.bootstrap());
    expect(typeof snapshot.version).toBe("string");
    expect(snapshot.version.length).toBeGreaterThan(0);
    expect(typeof snapshot.platform).toBe("string");
    expect(snapshot.platform.length).toBeGreaterThan(0);
    expect(snapshot.isTestMode).toBe(true);
    expect(Array.isArray(snapshot.servers)).toBe(true);
    expect(snapshot.servers.length).toBe(0);
    expect(Array.isArray(snapshot.keys)).toBe(true);
    expect(snapshot.secrets.mode).toBe("test");
    expect(snapshot.secrets.locked).toBe(false);
    expect(snapshot.settings.theme).toBe("dark");

    // test:ping sanity.
    const pong = await page.evaluate(() => window.meridian.test.ping());
    expect(pong.pong).toBe(true);
    expect(typeof pong.now).toBe("number");

    // Theme starts dark.
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("dark");

    // Update settings theme via the bridge.
    await page.evaluate(() => window.meridian.settings.update({ theme: "light" }));

    // documentElement data-theme becomes light (poll).
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");

    const afterUpdate = await page.evaluate(() => window.meridian.app.bootstrap());
    expect(afterUpdate.settings.theme).toBe("light");

    // Window controls: isMaximized works; toggling maximize round-trips.
    const initial = await page.evaluate(() =>
      window.meridian.app.window("isMaximized"),
    );
    expect(typeof initial.maximized).toBe("boolean");

    const toggled = await page.evaluate(() => window.meridian.app.window("maximize"));
    expect(typeof toggled.maximized).toBe("boolean");

    const queried = await page.evaluate(() =>
      window.meridian.app.window("isMaximized"),
    );
    expect(queried.maximized).toBe(toggled.maximized);

    // restore
    await page.evaluate(() => window.meridian.app.window("maximize"));

    // ---- Close + relaunch with same userData ----
    await app.close();
    app = null;

    app = await _electron.launch({ args: ["."], env });
    page = await firstWindow(app);

    // Theme persisted across restart.
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");

    const restarted = await page.evaluate(() => window.meridian.app.bootstrap());
    expect(restarted.settings.theme).toBe("light");

    // Screenshot evidence.
    await page.screenshot({ path: screenshotPath });
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});
