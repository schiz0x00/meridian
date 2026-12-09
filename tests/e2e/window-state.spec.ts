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

async function windowSize(app: ElectronApplication): Promise<{
  width: number;
  height: number;
}> {
  return app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!;
    const bounds = win.getBounds();
    return { width: bounds.width, height: bounds.height };
  });
}

test("window size persists across relaunch with the same user-data dir (T10d M1)", async () => {
  test.setTimeout(90_000);
  const userData = mkdtempSync(join(tmpdir(), "meridian-window-state-"));
  const env = launchEnv(userData);

  let app: ElectronApplication | null = null;
  try {
    app = await _electron.launch({ args: ["."], env });
    await firstWindow(app);
    await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0]!;
      win.setSize(1100, 760);
    });
    // Debounced persist (250ms) + store flush on close writes the bounds.
    await expect.poll(async () => (await windowSize(app!)).width).toBe(1100);
    await app.close();
    app = null;

    const relaunched = await _electron.launch({ args: ["."], env });
    app = relaunched;
    await firstWindow(app);
    const size = await windowSize(app);
    expect(size.width).toBe(1100);
    expect(size.height).toBe(760);
  } finally {
    await app?.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});
