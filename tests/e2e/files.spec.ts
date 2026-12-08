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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Files journey against the local sshd fixture: browse a fresh mkdtemp
 * directory (all mutations stay inside it), folder/file create, edit+save,
 * rename (+conflict), chmod, delete (+non-empty two-step), upload/download
 * via test-mode dialogs, transfer panel, and a save conflict.
 * Requires `bash scripts/test-sshd.sh start`. Never calls keys.install.
 */

const TEST_MASTER_KEY = randomBytes(32).toString("base64");
const KEY_NAME = "fixture-key-files";
const SERVER_NAME = "Fixture files server";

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

async function gotoHash(page: Page, hash: string): Promise<void> {
  await page.evaluate((h) => {
    window.location.hash = h;
  }, hash);
}

test("files journey against local sshd", async () => {
  test.setTimeout(300_000);
  const fixtureKey = findFixtureKey();
  expect(existsSync(fixtureKey), `fixture key at ${fixtureKey}`).toBe(true);

  const userData = mkdtempSync(join(tmpdir(), "meridian-files-e2e-userdata-"));
  const workDir = mkdtempSync(join(tmpdir(), "meridian-files-e2e-work-"));

  // Seed the remote directory (the sshd serves the real filesystem).
  writeFileSync(join(workDir, "hello.txt"), "hello from disk\n");
  writeFileSync(join(workDir, "other.txt"), "other\n");
  mkdirSync(join(workDir, "folder1"));
  writeFileSync(join(workDir, "folder1", "inner.txt"), "inner\n");
  mkdirSync(join(workDir, "local-uploads"));
  const uploadSource = join(workDir, "local-uploads", "payload.txt");
  writeFileSync(uploadSource, "upload payload\n");
  mkdirSync(join(workDir, "local-downloads"));
  const downloadDest = join(workDir, "local-downloads", "hello-copy.txt");
  // 3 000-entry folder for the navigation-race and filter-after-scroll steps.
  const bigDir = join(workDir, "big3000");
  mkdirSync(bigDir);
  for (let i = 0; i < 3000; i += 1) {
    writeFileSync(join(bigDir, `file-${String(i).padStart(4, "0")}.txt`), "");
  }
  const raceDir = join(workDir, "race-target");
  mkdirSync(raceDir);
  writeFileSync(join(raceDir, "race-marker.txt"), "race\n");
  // Symlinks: to a directory, to a file, and broken.
  symlinkSync(join(workDir, "folder1"), join(workDir, "link-to-dir"), "dir");
  symlinkSync(join(workDir, "hello.txt"), join(workDir, "link-to-file"), "file");
  symlinkSync(join(workDir, "missing-target"), join(workDir, "broken-link"), "file");

  let app: ElectronApplication | null = null;

  const launchEnv: Record<string, string> = {
    ...(process.env as Record<string, string>),
    MERIDIAN_TEST_MODE: "1",
    MERIDIAN_TEST_MASTER_KEY: TEST_MASTER_KEY,
    MERIDIAN_USER_DATA: userData,
    MERIDIAN_TEST_DIALOG_OPEN: uploadSource,
    MERIDIAN_TEST_DIALOG_SAVE: downloadDest,
  };

  const row = (page: Page, remotePath: string) =>
    page.getByTestId(`file-row-${remotePath}`);

  try {
    app = await _electron.launch({ args: ["."], env: launchEnv });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await page.getByTestId("titlebar").waitFor({ state: "visible", timeout: 20_000 });

    // ---- Import fixture key + add server (same flow as servers-keys) ----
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

    // ---- Files: navigate to the temp work directory ----
    await gotoHash(page, `#/files/${serverId}`);
    await page
      .getByTestId("files-path-input")
      .waitFor({ state: "visible", timeout: 20_000 });
    // Wait for the initial home listing to land before typing a path.
    await expect(page.getByTestId("files-path-input")).not.toHaveValue("", {
      timeout: 20_000,
    });
    await page.getByTestId("files-path-input").fill(workDir);
    await page.keyboard.press("Enter");
    await expect(row(page, join(workDir, "hello.txt"))).toBeVisible({
      timeout: 20_000,
    });
    await expect(row(page, join(workDir, "folder1"))).toBeVisible();

    // ---- Navigation race: slow big folder, then 150 ms later a small one ----
    // The later navigation must win even though the big listing resolves last.
    await page.getByTestId("files-path-input").fill(bigDir);
    await page.keyboard.press("Enter");
    await page.waitForTimeout(150);
    await page.getByTestId("files-path-input").fill(raceDir);
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("files-path-input")).toHaveValue(raceDir, {
      timeout: 30_000,
    });
    await expect(row(page, join(raceDir, "race-marker.txt"))).toBeVisible({
      timeout: 30_000,
    });
    // Give any stale big-folder response a chance to (incorrectly) land.
    await page.waitForTimeout(500);
    await expect(page.getByTestId("files-path-input")).toHaveValue(raceDir);
    await expect(row(page, join(bigDir, "file-0000.txt"))).toHaveCount(0);

    // ---- Filter after scrolling to the bottom of the big folder ----
    await page.getByTestId("files-path-input").fill(bigDir);
    await page.keyboard.press("Enter");
    await expect(row(page, join(bigDir, "file-0000.txt"))).toBeVisible({
      timeout: 30_000,
    });
    await page.evaluate(() => {
      const el = document.querySelector('[data-testid="files-table-scroll"]');
      if (el) el.scrollTop = el.scrollHeight;
    });
    await page.getByTestId("files-filter").fill("2999");
    await expect(row(page, join(bigDir, "file-2999.txt"))).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByTestId("files-status")).toContainText("1 item");
    await page.getByTestId("files-filter").fill("");

    // Back to the work directory for the rest of the journey.
    await page.getByTestId("files-path-input").fill(workDir);
    await page.keyboard.press("Enter");
    await expect(row(page, join(workDir, "hello.txt"))).toBeVisible({
      timeout: 20_000,
    });

    // ---- Create folder via dialog ----
    await page.getByTestId("files-new-folder").click();
    await page.getByTestId("files-name-input").fill("made-by-ui");
    await page.getByTestId("name-dialog-submit").click();
    await expect(row(page, join(workDir, "made-by-ui"))).toBeVisible({
      timeout: 20_000,
    });
    expect(statSync(join(workDir, "made-by-ui")).isDirectory()).toBe(true);

    // ---- Create file, edit in CodeMirror, save, verify on disk ----
    await page.getByTestId("files-new-file").click();
    await page.getByTestId("files-name-input").fill("created.txt");
    await page.getByTestId("name-dialog-submit").click();
    await page
      .getByTestId("editor-codemirror")
      .waitFor({ state: "visible", timeout: 20_000 });
    await page.locator(".cm-content").click();
    await page.keyboard.type("edited content\nline two\n");
    await expect(page.getByTestId("editor-dirty")).toBeVisible();
    await page.keyboard.press("Control+s");
    await expect
      .poll(
        () =>
          existsSync(join(workDir, "created.txt")) &&
          readFileSync(join(workDir, "created.txt"), "utf8"),
        { timeout: 20_000 },
      )
      .toContain("edited content");
    await expect(page.getByTestId("editor-status")).toContainText("Saved");
    await page
      .locator(".drawer__header")
      .getByRole("button", { name: "Close" })
      .click();
    await expect(page.getByTestId("file-editor")).toHaveCount(0);

    // ---- Rename ----
    await row(page, join(workDir, "created.txt")).click();
    await page.getByTestId("files-rename").click();
    await page.getByTestId("files-name-input").fill("renamed.txt");
    await page.getByTestId("name-dialog-submit").click();
    await expect(row(page, join(workDir, "renamed.txt"))).toBeVisible({
      timeout: 20_000,
    });
    expect(existsSync(join(workDir, "renamed.txt"))).toBe(true);
    expect(existsSync(join(workDir, "created.txt"))).toBe(false);

    // ---- Rename conflict shows the backend error inline ----
    await row(page, join(workDir, "renamed.txt")).click();
    await page.getByTestId("files-rename").click();
    await page.getByTestId("files-name-input").fill("other.txt");
    await page.getByTestId("name-dialog-submit").click();
    await expect(page.getByTestId("name-dialog-error")).toContainText(
      "Destination already exists",
      { timeout: 20_000 },
    );
    await page.getByTestId("name-dialog-cancel").click();

    // ---- Chmod through the permissions dialog (octal field) ----
    await row(page, join(workDir, "renamed.txt")).click();
    await page.getByTestId("files-permissions").click();
    await page.getByTestId("permissions-octal").waitFor({ state: "visible" });
    await page.getByTestId("permissions-octal").fill("600");
    await page.getByTestId("permissions-submit").click();
    await expect
      .poll(() => statSync(join(workDir, "renamed.txt")).mode & 0o777, {
        timeout: 20_000,
      })
      .toBe(0o600);

    // ---- Delete a file (confirm names it) ----
    await row(page, join(workDir, "other.txt")).click();
    await page.getByTestId("files-delete").click();
    await page.locator(".modal").getByRole("button", { name: "Delete" }).click();
    await expect
      .poll(() => existsSync(join(workDir, "other.txt")), { timeout: 20_000 })
      .toBe(false);

    // ---- Symlinks (before folder1 is deleted below): dir link navigates,
    // file link opens the editor, broken link is labelled and won't open ----
    await expect(row(page, join(workDir, "broken-link"))).toContainText("Broken link");
    await row(page, join(workDir, "broken-link")).dblclick();
    await page.waitForTimeout(300);
    await expect(page.getByTestId("file-editor")).toHaveCount(0);
    await row(page, join(workDir, "link-to-dir")).dblclick();
    await expect(page.getByTestId("files-path-input")).toHaveValue(
      join(workDir, "link-to-dir"),
      { timeout: 20_000 },
    );
    await expect(row(page, join(workDir, "link-to-dir", "inner.txt"))).toBeVisible({
      timeout: 20_000,
    });
    await page.getByTestId("files-up").click();
    await expect(page.getByTestId("files-path-input")).toHaveValue(workDir, {
      timeout: 20_000,
    });
    await row(page, join(workDir, "link-to-file")).dblclick();
    await page
      .getByTestId("editor-codemirror")
      .waitFor({ state: "visible", timeout: 20_000 });
    await page
      .locator(".drawer__header")
      .getByRole("button", { name: "Close" })
      .click();
    await expect(page.getByTestId("file-editor")).toHaveCount(0);

    // ---- Delete non-empty folder: two-step confirmation ----
    await row(page, join(workDir, "folder1")).click();
    await page.getByTestId("files-delete").click();
    await page.locator(".modal").getByRole("button", { name: "Delete" }).click();
    await page
      .locator(".modal")
      .getByRole("button", { name: "Delete everything inside" })
      .waitFor({ state: "visible", timeout: 20_000 });
    await page
      .locator(".modal")
      .getByRole("button", { name: "Delete everything inside" })
      .click();
    await expect
      .poll(() => existsSync(join(workDir, "folder1")), { timeout: 20_000 })
      .toBe(false);

    // ---- Upload via test dialog ----
    await page.getByTestId("files-upload").click();
    await expect
      .poll(() => existsSync(join(workDir, "payload.txt")), { timeout: 30_000 })
      .toBe(true);
    expect(readFileSync(join(workDir, "payload.txt"), "utf8")).toBe("upload payload\n");
    await expect(
      page.locator('[data-testid="transfers-panel"] [data-state="done"]'),
    ).toHaveCount(1, { timeout: 20_000 });

    // ---- Download via test dialog ----
    await row(page, join(workDir, "hello.txt")).click();
    await page.getByTestId("files-download").click();
    await expect
      .poll(() => existsSync(downloadDest) && readFileSync(downloadDest, "utf8"), {
        timeout: 30_000,
      })
      .toBe("hello from disk\n");
    await expect(
      page.locator('[data-testid="transfers-panel"] [data-state="done"]'),
    ).toHaveCount(2, { timeout: 20_000 });

    // ---- Save conflict: change the file on disk between open and save ----
    await row(page, join(workDir, "hello.txt")).dblclick();
    await page
      .getByTestId("editor-codemirror")
      .waitFor({ state: "visible", timeout: 20_000 });
    await page.locator(".cm-content").click();
    await page.keyboard.type("conflict-edit\n");
    // Cross a one-second mtime boundary, then change the file on disk.
    await page.waitForTimeout(1100);
    writeFileSync(join(workDir, "hello.txt"), "disk changed\n");
    await page.keyboard.press("Control+s");
    await expect(page.getByTestId("editor-conflict")).toBeVisible({ timeout: 20_000 });
    await page.getByTestId("editor-conflict-overwrite").click();
    await expect
      .poll(() => readFileSync(join(workDir, "hello.txt"), "utf8"), { timeout: 20_000 })
      .toContain("conflict-edit");
    await page
      .locator(".drawer__header")
      .getByRole("button", { name: "Close" })
      .click();
    await expect(page.getByTestId("file-editor")).toHaveCount(0);
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});
