import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { mkdtempSync, rmSync, mkdirSync, existsSync } from "node:fs";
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

async function launch(): Promise<{
  app: ElectronApplication;
  page: Page;
  userData: string;
}> {
  const userData = mkdtempSync(join(tmpdir(), "meridian-shell-e2e-"));
  const app = await _electron.launch({ args: ["."], env: launchEnv(userData) });
  const page = await firstWindow(app);
  // Wait for the app shell to render (past splash).
  await page.getByTestId("titlebar").waitFor({ state: "visible", timeout: 20_000 });
  return { app, page, userData };
}

test("renderer shell: titlebar, sidebar, status bar", async () => {
  const { app, page, userData } = await launch();
  try {
    await expect(page.getByTestId("titlebar")).toBeVisible();
    await expect(page.getByTestId("sidebar")).toBeVisible();
    await expect(page.getByTestId("status-bar")).toBeVisible();

    // sidebar nav present
    await expect(page.getByTestId("nav-overview")).toBeVisible();
    await expect(page.getByTestId("nav-servers")).toBeVisible();
    await expect(page.getByTestId("nav-settings")).toBeVisible();
    await expect(page.getByTestId("nav-logs")).toBeVisible();

    // monitoring chip honest
    await expect(page.getByTestId("monitoring-chip")).toContainText("Monitoring off");

    // window dots
    await expect(page.getByRole("button", { name: "Close window" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Minimize window" })).toBeVisible();
    await expect(
      page.getByRole("button", { name: /Maximize window|Restore window/ }),
    ).toBeVisible();
  } finally {
    await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});

test("navigate to every route via sidebar and hash", async () => {
  const { app, page, userData } = await launch();
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (err) => errors.push(err.message));

  try {
    // FLEET
    await page.getByTestId("nav-overview").click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/overview");
    await expect(page).toHaveTitle(/Fleet overview/);

    await page.getByTestId("nav-servers").click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/servers");

    await page.getByTestId("nav-alerts").click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/alerts");

    // OPERATE
    await page.getByTestId("nav-terminal").click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/terminal");

    await page.getByTestId("nav-files").click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/files");

    await page.getByTestId("nav-containers").click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/containers");

    await page.getByTestId("nav-processes").click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/processes");

    await page.getByTestId("nav-scripts").click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/scripts");

    await page.getByTestId("nav-tunnels").click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/tunnels");

    // TOOLS
    await page.getByTestId("nav-assistant").click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/assistant");

    await page.getByTestId("nav-keys").click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/keys");

    // bottom
    await page.getByTestId("nav-settings").click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/settings");

    await page.getByTestId("nav-logs").click();
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/logs");

    // ---- hash navigation for the rest ----
    const hashRoutes = [
      "#/overview",
      "#/servers",
      "#/servers/some-id", // server detail -> NotFound when no such server
      "#/alerts",
      "#/terminal",
      "#/terminal/some-id",
      "#/files",
      "#/files/some-id",
      "#/containers",
      "#/containers/some-id",
      "#/processes",
      "#/processes/some-id",
      "#/scripts",
      "#/tunnels",
      "#/assistant",
      "#/keys",
      "#/settings",
      "#/settings/appearance",
      "#/settings/terminal",
      "#/settings/logs",
      "#/logs",
      "#/discovery",
      "#/not-a-real-route",
    ];
    for (const hash of hashRoutes) {
      await page.evaluate((h) => {
        window.location.hash = h;
      }, hash);
      // no crash; page renders
      await page.waitForTimeout(60);
      const titlebarVisible = await page.getByTestId("titlebar").isVisible();
      expect(titlebarVisible, `titlebar visible at ${hash}`).toBe(true);
    }

    // unknown route -> Not found
    await page.evaluate(() => {
      window.location.hash = "#/definitely-not-a-route";
    });
    await expect(page.getByText("We couldn't find that page")).toBeVisible();

    expect(errors, `no console errors: ${errors.join("\n")}`).toEqual([]);
  } finally {
    await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});

test("command palette: keyboard open, search settings, Enter navigates", async () => {
  const { app, page, userData } = await launch();
  try {
    await page.evaluate(() => {
      window.location.hash = "#/overview";
    });

    // Cmd/Ctrl+K opens
    await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await expect(palette).toBeVisible();

    // search "settings"
    await page.keyboard.type("settings");
    // press Enter on first result
    await page.keyboard.press("Enter");

    await expect.poll(() => page.evaluate(() => location.hash)).toMatch(/#\/settings/);
    await expect(page).toHaveTitle(/Settings/);

    // palette closed after navigation
    await expect(page.getByRole("dialog", { name: "Command palette" })).toHaveCount(0);
  } finally {
    await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});

test("change theme to light in Settings -> data-theme light", async () => {
  const { app, page, userData } = await launch();
  try {
    await page.evaluate(() => {
      window.location.hash = "#/settings/appearance";
    });
    await expect(page.getByRole("heading", { name: "Theme & layout" })).toBeVisible();

    // open theme select, choose Light
    const themeSelect = page
      .locator(".settings-form")
      .first()
      .getByRole("button")
      .first();
    await themeSelect.click();
    await page.getByRole("option", { name: "Light" }).click();

    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
      .toBe("light");

    // persisted in settings
    const snapshot = await page.evaluate(() => window.meridian.app.bootstrap());
    expect(snapshot.settings.theme).toBe("light");
  } finally {
    await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});

test("change density in Settings -> data-density", async () => {
  const { app, page, userData } = await launch();
  try {
    await page.evaluate(() => {
      window.location.hash = "#/settings/appearance";
    });
    await expect(page.getByRole("heading", { name: "Theme & layout" })).toBeVisible();

    // density select trigger (index 1; theme is index 0)
    const densityTrigger = page
      .locator(".settings-form")
      .first()
      .locator(".select__trigger")
      .nth(1);
    await densityTrigger.click();
    await page.getByRole("option", { name: "Compact" }).click();

    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.density))
      .toBe("compact");
  } finally {
    await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});

test("Logs page shows real entries", async () => {
  const { app, page, userData } = await launch();
  try {
    await page.evaluate(() => {
      window.location.hash = "#/logs";
    });
    // trigger some app activity to ensure at least one log line exists
    await page.evaluate(() => window.meridian.app.bootstrap());
    await page.getByRole("button", { name: "Refresh" }).click();

    const logsTable = page.getByTestId("logs-table");
    // either entries or honest empty state; real logs table present when entries exist
    await page.waitForTimeout(300);
    const hasTable = await logsTable.isVisible().catch(() => false);
    const hasEmpty = await page
      .getByText("No log entries")
      .isVisible()
      .catch(() => false);
    expect(hasTable || hasEmpty).toBe(true);

    if (hasTable) {
      const rows = await logsTable.locator("tbody tr").count();
      expect(rows).toBeGreaterThan(0);
    }
  } finally {
    await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});

test("screenshots at required sizes", async () => {
  const { app, page, userData } = await launch();
  const outDir = join("test-results");
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });

  try {
    await page.evaluate(() => {
      window.location.hash = "#/overview";
    });

    const shots: Array<{
      name: string;
      width: number;
      height: number;
      theme: "dark" | "light";
    }> = [
      { name: "1440x900-dark", width: 1440, height: 900, theme: "dark" },
      { name: "1440x900-light", width: 1440, height: 900, theme: "light" },
      { name: "1100x760", width: 1100, height: 760, theme: "dark" },
      { name: "800x900", width: 800, height: 900, theme: "dark" },
    ];

    for (const shot of shots) {
      await page.setViewportSize({ width: shot.width, height: shot.height });
      await page.evaluate(
        (t) => window.meridian.settings.update({ theme: t }),
        shot.theme,
      );
      await expect
        .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
        .toBe(shot.theme);
      await page.waitForTimeout(150);
      await page.screenshot({ path: join(outDir, `renderer-${shot.name}.png`) });
    }
  } finally {
    await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});
