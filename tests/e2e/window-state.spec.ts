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
    // Resize only once the window is shown: a resize that lands before the
    // first show is overwritten by the creation size when the window maps
    // (seen as an intermittent 1440 under xvfb). A person cannot resize a
    // window that is not on screen yet, so this is the realistic order.
    await expect
      .poll(() =>
        app!.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0]!.isVisible(),
        ),
      )
      .toBe(true);
    await expect
      .poll(async () => {
        await app!.evaluate(({ BrowserWindow }) => {
          BrowserWindow.getAllWindows()[0]!.setSize(1100, 760);
        });
        await new Promise((resolve) => setTimeout(resolve, 400));
        return (await windowSize(app!)).width;
      })
      .toBe(1100);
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
