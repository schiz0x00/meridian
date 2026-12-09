import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

const PNG_1PX = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=",
  "base64",
);

function currentUser(): string {
  return (
    process.env.MERIDIAN_SSHD_USER ??
    process.env.USER ??
    process.env.LOGNAME ??
    userInfo().username
  );
}
function findFixtureKey(): string {
  const c: string[] = [];
  if (process.env.MERIDIAN_SSHD_KEY) c.push(process.env.MERIDIAN_SSHD_KEY);
  if (process.env.MERIDIAN_SSHD_DIR)
    c.push(join(process.env.MERIDIAN_SSHD_DIR, "client_ed25519"));
  c.push(
    "/tmp/opencode/sshd/client_ed25519",
    join(tmpdir(), "meridian-sshd-fixture", "client_ed25519"),
  );
  for (const p of c) if (existsSync(p)) return p;
  try {
    const legacy = readdirSync("/tmp/opencode")
      .filter((n) => n.startsWith("meridian-sshd."))
      .map((n) => join("/tmp/opencode", n, "client_ed25519"))
      .filter((p) => existsSync(p))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (legacy[0]) return legacy[0]!;
  } catch {
    /* ignore */
  }
  return c[0]!;
}
async function gotoHash(page: Page, hash: string): Promise<void> {
  await page.evaluate((h) => {
    window.location.hash = h;
  }, hash);
}

async function addServer(
  page: Page,
  fixtureKey: string,
  keyName: string,
  serverName: string,
  first: boolean,
): Promise<string> {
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
  if (first) {
    const prompt = page.getByTestId("hostkey-trust-prompt");
    await prompt.waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId("trust-host-key").click();
  }
  await expect(page.getByTestId("test-result-success")).toBeVisible({
    timeout: 30_000,
  });
  await page.getByTestId("server-save").click();
  await expect(page.getByTestId("server-form")).toHaveCount(0, { timeout: 20_000 });
  const snap = await page.evaluate(() => window.meridian.app.bootstrap());
  const id = snap.servers.find((s) => s.name === serverName)?.id;
  expect(id).toBeTruthy();
  return id!;
}

test("files extras: preview, bookmarks, recents after relaunch, cross-server copy", async () => {
  test.setTimeout(300_000);
  const fixtureKey = findFixtureKey();
  expect(existsSync(fixtureKey)).toBe(true);
  const master = randomBytes(32).toString("base64");
  const userData = mkdtempSync(join(tmpdir(), "meridian-files-extras-userdata-"));
  const workDir = mkdtempSync(join(tmpdir(), "meridian-files-extras-work-"));
  const destDir = mkdtempSync(join(tmpdir(), "meridian-files-extras-dest-"));
  mkdirSync(join(workDir, "sub"), { recursive: true });
  writeFileSync(join(workDir, "pic.png"), PNG_1PX);
  writeFileSync(join(workDir, "hello.txt"), "hello preview\nsecond line\n");
  writeFileSync(
    join(workDir, "x.png"),
    "<html><script>window.__xss=1</script><body>hi</body></html>\n",
  );
  const copyBytes = randomBytes(64 * 1024);
  writeFileSync(join(workDir, "copy.bin"), copyBytes);

  const envBase: Record<string, string> = {
    ...(process.env as Record<string, string>),
    MERIDIAN_TEST_MODE: "1",
    MERIDIAN_TEST_MASTER_KEY: master,
    MERIDIAN_USER_DATA: userData,
  };
  const row = (page: Page, p: string) => page.getByTestId(`file-row-${p}`);
  const appRef: { app: ElectronApplication | null } = { app: null };

  const launch = async (): Promise<Page> => {
    appRef.app = await _electron.launch({ args: ["."], env: envBase });
    const app = appRef.app;
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await page.getByTestId("titlebar").waitFor({ state: "visible", timeout: 20_000 });
    return page;
  };
  const navTo = async (page: Page, serverId: string, dir: string): Promise<void> => {
    await gotoHash(page, `#/files/${serverId}`);
    await page
      .getByTestId("files-path-input")
      .waitFor({ state: "visible", timeout: 20_000 });
    await expect(page.getByTestId("files-path-input")).not.toHaveValue("", {
      timeout: 20_000,
    });
    await page.getByTestId("files-path-input").fill(dir);
    await page.keyboard.press("Enter");
  };

  try {
    let page = await launch();
    await gotoHash(page, "#/keys");
    await page.getByTestId("import-key-button").click();
    await page.getByTestId("import-key-form").waitFor({ state: "visible" });
    await page.getByTestId("key-import-name").fill("fixture-key-extras");
    await page.getByTestId("key-import-file").setInputFiles(fixtureKey);
    await expect
      .poll(() => page.getByTestId("key-import-private-key").inputValue())
      .toContain("BEGIN OPENSSH PRIVATE KEY");
    await page.getByTestId("key-import-submit").click();
    await expect(page.getByTestId("import-key-form")).toHaveCount(0, {
      timeout: 20_000,
    });

    const serverId = await addServer(
      page,
      fixtureKey,
      "fixture-key-extras",
      "Extras server one",
      true,
    );
    const server2Id = await addServer(
      page,
      fixtureKey,
      "fixture-key-extras",
      "Extras server two",
      false,
    );
    expect(server2Id).not.toBe(serverId);

    await navTo(page, serverId, workDir);
    await expect(row(page, join(workDir, "pic.png"))).toBeVisible({ timeout: 20_000 });

    // Preview PNG
    await row(page, join(workDir, "pic.png")).click();
    await page.getByTestId("files-preview").click();
    await page
      .getByTestId("preview-image")
      .waitFor({ state: "visible", timeout: 20_000 });
    const natural = await page
      .getByTestId("preview-image")
      .evaluate((el: HTMLImageElement) => el.naturalWidth);
    expect(natural).toBeGreaterThan(0);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("file-preview")).toHaveCount(0);

    // Preview text via Space on focused row
    await row(page, join(workDir, "hello.txt")).click();
    await page.keyboard.press(" ");
    await expect(page.getByTestId("preview-text")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("preview-text")).toContainText("hello preview");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("file-preview")).toHaveCount(0);

    // HTML disguised as x.png is NOT rendered as image/HTML
    await row(page, join(workDir, "x.png")).click();
    await page.getByTestId("files-preview").click();
    await expect(page.getByTestId("preview-text")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId("preview-image")).toHaveCount(0);
    await expect(page.getByTestId("preview-text")).toContainText("<script>");
    const xss = await page.evaluate(
      () => (window as unknown as { __xss?: number }).__xss,
    );
    expect(xss).toBeUndefined();
    await page.keyboard.press("Escape");

    // Bookmark current folder, navigate away, jump back
    await page.getByTestId("files-bookmark-current").click();
    await navTo(page, serverId, join(workDir, "sub"));
    await expect(page.getByTestId("files-path-input")).toHaveValue(
      join(workDir, "sub"),
      { timeout: 20_000 },
    );
    await page.getByTestId("files-places-toggle").click();
    await expect(page.getByTestId("places-panel")).toBeVisible();
    await page.locator('[data-testid^="bookmark-open-"]').first().click();
    await expect(page.getByTestId("files-path-input")).toHaveValue(workDir, {
      timeout: 20_000,
    });

    // Open hello.txt in editor so it lands in Recent, then close and relaunch
    await row(page, join(workDir, "hello.txt")).dblclick();
    await page
      .getByTestId("editor-codemirror")
      .waitFor({ state: "visible", timeout: 20_000 });
    await page
      .locator(".drawer__header")
      .getByRole("button", { name: "Close" })
      .click();
    await expect(page.getByTestId("file-editor")).toHaveCount(0);
    await appRef.app!.close();
    appRef.app = null;

    page = await launch();
    await navTo(page, serverId, workDir);
    await page.getByTestId("files-places-toggle").click();
    await expect(page.getByTestId("places-panel")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByTestId(`recent-${join(workDir, "hello.txt")}`)).toBeVisible({
      timeout: 20_000,
    });
    // Escape closes the Places popover (and returns focus to its button).
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("places-panel")).toHaveCount(0);

    // Cross-server copy to second profile (same sshd) into destDir
    await row(page, join(workDir, "copy.bin")).click();
    await page.getByTestId("files-copy-to-server").click();
    await page
      .getByTestId("copy-dialog")
      .waitFor({ state: "visible", timeout: 20_000 });
    await page.getByTestId("copy-dest-server").locator("button").first().click();
    await page.getByRole("option", { name: /Extras server two/ }).click();
    // r1 race regression: type + Enter immediately, with no waits between
    // choosing the server and typing, so the server-change listing request
    // resolves after the user typed. The typed path must win.
    await page.getByTestId("copy-dest-dir").fill(destDir);
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("copy-dest-dir")).toHaveValue(destDir);
    await expect(page.getByTestId("copy-destination-summary")).toContainText(
      `Extras server two:${join(destDir, "copy.bin")}`,
    );
    await expect(page.getByTestId("copy-submit")).toBeEnabled({ timeout: 20_000 });
    await page.getByTestId("copy-submit").click();
    await expect
      .poll(() => existsSync(join(destDir, "copy.bin")), { timeout: 30_000 })
      .toBe(true);
    await expect
      .poll(() => readFileSync(join(destDir, "copy.bin")).equals(copyBytes), {
        timeout: 30_000,
      })
      .toBe(true);
  } finally {
    if (appRef.app) await appRef.app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
    rmSync(destDir, { recursive: true, force: true });
  }
});
