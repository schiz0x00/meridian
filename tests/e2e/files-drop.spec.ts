import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { delimiter, join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Drag-and-drop upload (T5c) against the local sshd fixture.
 *
 * Playwright cannot synthesise OS file drags with real paths, so the spec
 * dispatches synthetic `drop` events carrying `File`s and relies on the
 * test-mode preload hook: with `MERIDIAN_TEST_MODE=1`,
 * `MERIDIAN_TEST_DROP_PATHS` (OS-delimiter-separated) stands in for
 * `webUtils.getPathForFile` when the dropped `File` list is synthetic.
 * The hook matches by file name, so each scenario drops a `File` named
 * after the local source it wants. All files live in fresh mkdtemp dirs.
 * Requires `bash scripts/test-sshd.sh start`.
 */

const TEST_MASTER_KEY = randomBytes(32).toString("base64");
const KEY_NAME = "fixture-key-files-drop";
const SERVER_NAME = "Fixture files drop server";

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
  return candidates[0]!;
}

async function gotoHash(page: Page, hash: string): Promise<void> {
  await page.evaluate((h) => {
    window.location.hash = h;
  }, hash);
}

/** Dispatch a synthetic drag event carrying one File (or plain text). */
async function dispatchDrag(
  page: Page,
  selector: string,
  kind: "dragenter" | "dragover" | "drop",
  fileName: string | null,
): Promise<void> {
  await page.evaluate(
    ({ selector: sel, kind: k, fileName: name }) => {
      const el = document.querySelector(sel);
      if (!el) throw new Error(`no element for selector ${sel}`);
      const dt = new DataTransfer();
      if (name !== null) {
        dt.items.add(new File(["synthetic"], name));
      } else {
        dt.setData("text/plain", "plain text drop");
      }
      el.dispatchEvent(
        new DragEvent(k, { bubbles: true, cancelable: true, dataTransfer: dt }),
      );
    },
    { selector, kind, fileName },
  );
}

const LISTING = '[data-testid="files-table-scroll"]';

test("files drag-and-drop upload against local sshd", async () => {
  test.setTimeout(300_000);
  const fixtureKey = findFixtureKey();
  expect(existsSync(fixtureKey), `fixture key at ${fixtureKey}`).toBe(true);

  const userData = mkdtempSync(join(tmpdir(), "meridian-files-drop-userdata-"));
  const workDir = mkdtempSync(join(tmpdir(), "meridian-files-drop-work-"));
  const remoteDir = join(workDir, "remote");
  const localDir = join(workDir, "local");

  // Remote (served by sshd) and local (drop sources) trees.
  mkdirSync(join(remoteDir, "subfolder"), { recursive: true });
  writeFileSync(join(remoteDir, "existing.txt"), "old content\n");
  mkdirSync(localDir, { recursive: true });
  writeFileSync(join(localDir, "dropped.txt"), "dropped payload\n");
  writeFileSync(join(localDir, "into-folder.txt"), "into folder payload\n");
  writeFileSync(join(localDir, "existing.txt"), "new content\n");
  mkdirSync(join(localDir, "dropped-dir"));
  const dropPaths = [
    join(localDir, "dropped.txt"),
    join(localDir, "into-folder.txt"),
    join(localDir, "existing.txt"),
    join(localDir, "dropped-dir"),
  ].join(delimiter);

  let app: ElectronApplication | null = null;
  const launchEnv: Record<string, string> = {
    ...(process.env as Record<string, string>),
    MERIDIAN_TEST_MODE: "1",
    MERIDIAN_TEST_MASTER_KEY: TEST_MASTER_KEY,
    MERIDIAN_USER_DATA: userData,
    MERIDIAN_TEST_DROP_PATHS: dropPaths,
  };

  const rowSelector = (remotePath: string) => `[data-testid="file-row-${remotePath}"]`;
  const row = (page: Page, remotePath: string) =>
    page.getByTestId(`file-row-${remotePath}`);

  try {
    app = await _electron.launch({ args: ["."], env: launchEnv });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await page.getByTestId("titlebar").waitFor({ state: "visible", timeout: 20_000 });

    // ---- Import fixture key + add server (same flow as files.spec) ----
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
    await page.getByTestId("server-key-select").waitFor({ state: "visible" });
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
    const serverId = snap.servers.find((s) => s.name === SERVER_NAME)?.id;
    expect(serverId, "server saved with expected name").toBeTruthy();

    // ---- Files: navigate to the remote temp directory ----
    await gotoHash(page, `#/files/${serverId}`);
    await page
      .getByTestId("files-path-input")
      .waitFor({ state: "visible", timeout: 20_000 });
    await expect(page.getByTestId("files-path-input")).not.toHaveValue("", {
      timeout: 20_000,
    });
    await page.getByTestId("files-path-input").fill(remoteDir);
    await page.keyboard.press("Enter");
    await expect(row(page, join(remoteDir, "existing.txt"))).toBeVisible({
      timeout: 20_000,
    });
    await expect(row(page, join(remoteDir, "subfolder"))).toBeVisible();
    const urlBefore = page.url();

    // ---- Drop overlay while a Files drag is over the window ----
    await dispatchDrag(page, LISTING, "dragenter", "dropped.txt");
    await dispatchDrag(page, LISTING, "dragover", "dropped.txt");
    const overlay = page.getByTestId("files-drop-overlay");
    await expect(overlay).toBeVisible({ timeout: 10_000 });
    await expect(overlay).toContainText("Drop to upload to");
    await expect(overlay).toContainText(remoteDir);

    // ---- Drop onto the listing uploads into the shown folder ----
    await dispatchDrag(page, LISTING, "drop", "dropped.txt");
    await expect(overlay).toHaveCount(0, { timeout: 10_000 });
    await expect
      .poll(
        () =>
          existsSync(join(remoteDir, "dropped.txt")) &&
          readFileSync(join(remoteDir, "dropped.txt"), "utf8"),
        { timeout: 30_000 },
      )
      .toBe("dropped payload\n");
    // The transfer panel opens when uploads are queued.
    await expect(page.getByTestId("transfers-toggle")).toHaveAttribute(
      "aria-expanded",
      "true",
      { timeout: 10_000 },
    );
    await expect(
      page.locator('[data-testid="transfers-panel"] [data-state="done"]'),
    ).toHaveCount(1, { timeout: 20_000 });
    // The window did not navigate away on drop.
    expect(page.url()).toBe(urlBefore);
    await expect(page.getByTestId("files-path-input")).toHaveValue(remoteDir);

    // ---- Drop onto a folder row highlights it and uploads inside ----
    const subfolderPath = join(remoteDir, "subfolder");
    await dispatchDrag(page, rowSelector(subfolderPath), "dragover", "into-folder.txt");
    await expect(overlay).toBeVisible({ timeout: 10_000 });
    await expect(overlay).toContainText(subfolderPath);
    await expect(row(page, subfolderPath)).toHaveClass(/files-table__row--drop-target/);
    await dispatchDrag(page, rowSelector(subfolderPath), "drop", "into-folder.txt");
    await expect
      .poll(
        () =>
          existsSync(join(remoteDir, "subfolder", "into-folder.txt")) &&
          readFileSync(join(remoteDir, "subfolder", "into-folder.txt"), "utf8"),
        { timeout: 30_000 },
      )
      .toBe("into folder payload\n");
    expect(page.url()).toBe(urlBefore);

    // ---- Existing name: confirmation lists it before anything uploads ----
    await dispatchDrag(page, LISTING, "drop", "existing.txt");
    const modal = page.locator(".modal");
    await expect(modal).toBeVisible({ timeout: 10_000 });
    await expect(modal).toContainText("existing.txt");
    await expect(modal).toContainText("will be replaced");
    expect(readFileSync(join(remoteDir, "existing.txt"), "utf8")).toBe("old content\n");
    await modal.getByRole("button", { name: "Cancel" }).click();
    await expect(modal).toHaveCount(0);
    expect(readFileSync(join(remoteDir, "existing.txt"), "utf8")).toBe("old content\n");

    // Confirming replaces the remote file.
    await dispatchDrag(page, LISTING, "drop", "existing.txt");
    await expect(modal).toBeVisible({ timeout: 10_000 });
    await modal.getByRole("button", { name: "Replace and upload" }).click();
    await expect
      .poll(() => readFileSync(join(remoteDir, "existing.txt"), "utf8"), {
        timeout: 30_000,
      })
      .toBe("new content\n");

    // ---- A dropped directory is reported as skipped, not uploaded ----
    await dispatchDrag(page, LISTING, "drop", "dropped-dir");
    const toasts = page.getByTestId("toasts");
    await expect(toasts).toContainText("dropped-dir", { timeout: 10_000 });
    await expect(toasts).toContainText(/folder/i);
    expect(existsSync(join(remoteDir, "dropped-dir"))).toBe(false);
    expect(page.url()).toBe(urlBefore);
    await page
      .getByTestId("toasts")
      .waitFor({ state: "visible" })
      .catch(() => undefined);

    // ---- Dropping text does nothing (no overlay, no navigation) ----
    await dispatchDrag(page, LISTING, "dragover", null);
    await expect(page.getByTestId("files-drop-overlay")).toHaveCount(0);
    await dispatchDrag(page, LISTING, "drop", null);
    await page.waitForTimeout(500);
    await expect(page.getByTestId("files-drop-overlay")).toHaveCount(0);
    await expect(page.locator(".modal")).toHaveCount(0);
    expect(page.url()).toBe(urlBefore);
    await expect(page.getByTestId("files-path-input")).toHaveValue(remoteDir);
    await expect(row(page, join(remoteDir, "existing.txt"))).toBeVisible();
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});
