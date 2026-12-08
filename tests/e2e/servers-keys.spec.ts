import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Journey: import fixture key -> add server (127.0.0.1:2222) -> test ->
 * trust host key -> authenticated -> save -> relaunch persistence ->
 * edit -> duplicate -> delete -> generate key -> remove known host.
 * Plus a negative closed-port case.
 *
 * Requires the local sshd fixture: `bash scripts/test-sshd.sh start`.
 * Never calls keys.install (would append to the real ~/.ssh/authorized_keys).
 */

const TEST_MASTER_KEY = randomBytes(32).toString("base64");
const KEY_NAME = "fixture-key";
const SERVER_NAME = "Fixture server";
const RENAMED = "Fixture renamed";
const GENERATED_NAME = "generated-key";

function currentUser(): string {
  return (
    process.env.MERIDIAN_SSHD_USER ??
    process.env.USER ??
    process.env.LOGNAME ??
    userInfo().username
  );
}

/** Copy of the lookup in tests/integration/helpers/sshd.ts findFixtureKey(). */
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
    // fall through to first candidate (will surface a clear error on use)
  }
  return candidates[0]!;
}

function launchEnv(userData: string): Record<string, string> {
  return {
    ...process.env,
    MERIDIAN_TEST_MODE: "1",
    MERIDIAN_TEST_MASTER_KEY: TEST_MASTER_KEY,
    MERIDIAN_USER_DATA: userData,
  } as Record<string, string>;
}

async function launch(userData: string): Promise<{
  app: ElectronApplication;
  page: Page;
}> {
  const app = await _electron.launch({ args: ["."], env: launchEnv(userData) });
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

test("servers and keys journey against local sshd", async () => {
  test.setTimeout(300_000);
  const fixtureKey = findFixtureKey();
  expect(
    existsSync(fixtureKey),
    `fixture key exists at ${fixtureKey} (run bash scripts/test-sshd.sh start)`,
  ).toBe(true);
  const userData = mkdtempSync(join(tmpdir(), "meridian-servers-keys-e2e-"));
  let app: ElectronApplication | null = null;

  try {
    const first = await launch(userData);
    app = first.app;
    let page: Page = first.page;

    // ---- Import fixture private key (via file input -> File.text()) ----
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
    await expect(
      page.locator('[data-testid^="key-card-"]').getByText(KEY_NAME),
    ).toBeVisible();

    // ---- Add server for the fixture sshd ----
    await gotoHash(page, "#/servers");
    await page.getByTestId("add-server-button").click();
    await page.getByTestId("server-form").waitFor({ state: "visible" });
    await page.getByTestId("server-name").fill(SERVER_NAME);
    await page.getByTestId("server-host").fill("127.0.0.1");
    await page.getByTestId("server-port").fill("2222");
    await page.getByTestId("server-username").fill(currentUser());

    // Auth type -> Key
    await page.getByTestId("server-auth-type").locator("button").first().click();
    await page.getByRole("option", { name: "Key" }).click();

    // Key select -> imported fixture key
    await page.getByTestId("server-key-select").locator("button").first().click();
    await page.getByRole("option", { name: new RegExp(KEY_NAME) }).click();

    // ---- Test connection -> trust prompt -> authenticated ----
    await page.getByTestId("server-test-connection").click();
    const trustPrompt = page.getByTestId("hostkey-trust-prompt");
    await trustPrompt.waitFor({ state: "visible", timeout: 30_000 });
    await expect(page.getByTestId("hostkey-fingerprint")).toContainText("SHA256:");
    await page.getByTestId("trust-host-key").click();
    await expect(page.getByTestId("test-result-success")).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByTestId("test-result-success")).toContainText(
      "Authenticated",
    );

    // ---- Save -> row listed ----
    await page.getByTestId("server-save").click();
    await expect(page.getByTestId("server-form")).toHaveCount(0, {
      timeout: 20_000,
    });
    await expect(page.locator("table").getByText(SERVER_NAME)).toBeVisible();

    const before = await page.evaluate(() => window.meridian.app.bootstrap());
    expect(before.servers.length).toBe(1);
    expect(before.keys.some((k) => k.name === KEY_NAME)).toBe(true);
    expect(before.knownHosts.length).toBeGreaterThanOrEqual(1);
    const serverId = before.servers[0]!.id;

    // ---- Close + relaunch with same user-data: persistence ----
    await app.close();
    app = null;
    const second = await launch(userData);
    app = second.app;
    page = second.page;
    await page.getByTestId("titlebar").waitFor({ state: "visible", timeout: 20_000 });

    await gotoHash(page, "#/servers");
    await expect(page.locator("table").getByText(SERVER_NAME)).toBeVisible({
      timeout: 20_000,
    });
    await gotoHash(page, "#/keys");
    await expect(
      page.locator('[data-testid^="key-card-"]').getByText(KEY_NAME),
    ).toBeVisible({ timeout: 20_000 });

    // ---- Edit the name ----
    await gotoHash(page, "#/servers");
    await page.getByTestId(`server-edit-${serverId}`).click();
    await page.getByTestId("server-form").waitFor({ state: "visible" });
    await page.getByTestId("server-name").fill(RENAMED);
    await page.getByTestId("server-save").click();
    await expect(page.getByTestId("server-form")).toHaveCount(0, {
      timeout: 20_000,
    });
    await expect(page.locator("table").getByText(RENAMED)).toBeVisible();

    // ---- Duplicate ----
    await page.getByTestId(`server-duplicate-${serverId}`).click();
    await expect
      .poll(async () => {
        const snap = await page.evaluate(() => window.meridian.app.bootstrap());
        return snap.servers.length;
      })
      .toBe(2);

    // ---- Delete the duplicate ----
    const snap2 = await page.evaluate(() => window.meridian.app.bootstrap());
    const dup = snap2.servers.find((s) => s.id !== serverId);
    expect(dup).toBeTruthy();
    await page.getByTestId(`server-delete-${dup!.id}`).click();
    await page.getByRole("button", { name: "Delete server" }).click();
    await expect
      .poll(async () => {
        const snap = await page.evaluate(() => window.meridian.app.bootstrap());
        return snap.servers.length;
      })
      .toBe(1);

    // ---- Generate an ed25519 key ----
    await gotoHash(page, "#/keys");
    await page.getByTestId("generate-key-button").click();
    await page.getByTestId("generate-key-form").waitFor({ state: "visible" });
    await page.getByTestId("key-generate-name").fill(GENERATED_NAME);
    await page.getByTestId("key-generate-algorithm").locator("button").first().click();
    await page.getByRole("option", { name: "Ed25519" }).click();
    await page.getByTestId("key-generate-submit").click();
    await expect(page.getByTestId("generate-key-form")).toHaveCount(0, {
      timeout: 20_000,
    });
    await expect(
      page.locator('[data-testid^="key-card-"] .key-card__name', {
        hasText: GENERATED_NAME,
      }),
    ).toBeVisible();

    // ---- Remove the known host ----
    await page.getByTestId("remove-known-host-127.0.0.1-2222").click();
    await page.getByRole("button", { name: "Remove known host" }).click();
    await expect(page.getByText("No known hosts")).toBeVisible({
      timeout: 20_000,
    });
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});

test("closed port shows a clear error on Test connection", async () => {
  test.setTimeout(180_000);
  const userData = mkdtempSync(join(tmpdir(), "meridian-closed-port-e2e-"));
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(userData);
    app = launched.app;
    const page = launched.page;

    await gotoHash(page, "#/servers");
    await page.getByTestId("add-server-button").click();
    await page.getByTestId("server-form").waitFor({ state: "visible" });
    await page.getByTestId("server-name").fill("Closed port server");
    await page.getByTestId("server-host").fill("127.0.0.1");
    await page.getByTestId("server-port").fill("1");
    await page.getByTestId("server-username").fill(currentUser());
    await page.getByTestId("server-password").fill("irrelevant");

    await page.getByTestId("server-test-connection").click();
    const errorBox = page.getByTestId("test-result-error");
    await errorBox.waitFor({ state: "visible", timeout: 30_000 });
    await expect(errorBox).toContainText(
      /refused|connect|network|timed out|unreachable/i,
    );
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});

test("empty Add server save shows inline errors, focuses name, and test result scrolls into viewport", async () => {
  test.setTimeout(180_000);
  const userData = mkdtempSync(join(tmpdir(), "meridian-focused-form-e2e-"));
  let app: ElectronApplication | null = null;
  try {
    const launched = await launch(userData);
    app = launched.app;
    const page = launched.page;

    await gotoHash(page, "#/servers");
    await page.getByTestId("add-server-button").click();
    await page.getByTestId("server-form").waitFor({ state: "visible" });

    // Save is enabled on an invalid form; clicking it reveals the errors.
    await page.getByTestId("server-save").click();
    await expect(page.getByText("Name is required", { exact: true })).toBeVisible();
    await expect(page.getByText("Host is required", { exact: true })).toBeVisible();
    await expect(page.getByText("Username is required", { exact: true })).toBeVisible();
    await expect(page.getByTestId("server-name")).toBeFocused();

    // Fill a closed-port server and test: the result must be brought into
    // the viewport (it renders at the bottom of the scrolling modal).
    await page.getByTestId("server-name").fill("Viewport server");
    await page.getByTestId("server-host").fill("127.0.0.1");
    await page.getByTestId("server-port").fill("1");
    await page.getByTestId("server-username").fill(currentUser());
    await page.getByTestId("server-password").fill("irrelevant");

    await page.getByTestId("server-test-connection").click();
    const errorBox = page.getByTestId("test-result-error");
    await errorBox.waitFor({ state: "visible", timeout: 30_000 });
    // Fully inside the modal body's visible scrollport and the window.
    // (page.viewportSize() is null under Electron; use innerHeight.)
    await expect
      .poll(
        async () =>
          page.evaluate(() => {
            const el = document.querySelector('[data-testid="test-result-error"]');
            const body = document.querySelector(".modal__body");
            if (!el || !body) return false;
            const r = el.getBoundingClientRect();
            const b = body.getBoundingClientRect();
            return (
              r.height > 0 &&
              r.top >= b.top &&
              r.bottom <= b.bottom &&
              r.bottom <= window.innerHeight
            );
          }),
        { timeout: 15_000 },
      )
      .toBe(true);
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});
