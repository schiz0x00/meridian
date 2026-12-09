import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Fleet extras (T10a): batch-add (3 lines, 1 invalid -> 2 servers),
 * tag filter + clear on Servers, load rings on a card, hide a disk ->
 * "1 hidden" note on the card, Processes top summary + search-all finds
 * a backgrounded `sleep 4242`.
 *
 * Requires the local sshd fixture: `bash scripts/test-sshd.sh start`.
 * Never calls keys.install.
 */

const TEST_MASTER_KEY = randomBytes(32).toString("base64");
const KEY_NAME = "fleet-extras-key";
const SERVER_NAME = "Extras server";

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

async function launch(userData: string): Promise<{
  app: ElectronApplication;
  page: Page;
}> {
  const app = await _electron.launch({
    args: ["."],
    env: {
      ...process.env,
      MERIDIAN_TEST_MODE: "1",
      MERIDIAN_TEST_MASTER_KEY: TEST_MASTER_KEY,
      MERIDIAN_USER_DATA: userData,
    } as Record<string, string>,
  });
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

test("fleet extras: batch add, tag filter, load rings, hidden disk, search all processes", async () => {
  test.setTimeout(420_000);
  const fixtureKey = findFixtureKey();
  expect(existsSync(fixtureKey), `fixture key exists at ${fixtureKey}`).toBe(true);
  const userData = mkdtempSync(join(tmpdir(), "meridian-fleet-extras-e2e-"));
  let app: ElectronApplication | null = null;

  try {
    const { app: launchedApp, page } = await launch(userData);
    app = launchedApp;

    // Lower monitoring interval to 2s.
    await gotoHash(page, "#/settings/monitoring");
    const interval = page.getByTestId("monitoring-interval");
    await interval.waitFor({ state: "visible", timeout: 20_000 });
    await interval.locator("button").first().click();
    await page.getByRole("option", { name: "2s" }).click();
    await expect(interval).toContainText("2s", { timeout: 10_000 });

    // Import fixture key.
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

    // Add the trusted fixture server (key auth + host-key trust).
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
    await page.getByTestId("server-tags").fill("showtag");
    await page.getByTestId("server-test-connection").click();
    await page.getByTestId("hostkey-trust-prompt").waitFor({
      state: "visible",
      timeout: 30_000,
    });
    await page.getByTestId("trust-host-key").click();
    await expect(page.getByTestId("test-result-success")).toBeVisible({
      timeout: 30_000,
    });
    await page.getByTestId("server-save").click();
    await expect(page.getByTestId("server-form")).toHaveCount(0, { timeout: 20_000 });

    const snap = await page.evaluate(() => window.meridian.app.bootstrap());
    const serverId = snap.servers.find((s) => s.name === SERVER_NAME)!.id;
    expect(serverId).toBeTruthy();

    // Wait for the trusted server to come online.
    await expect
      .poll(
        async () => {
          const runtimes = await page.evaluate(() =>
            window.meridian.metrics.snapshot(),
          );
          const r = runtimes.find((x) => x.serverId === serverId);
          return r?.status === "online" && Boolean(r.lastSample?.hostname);
        },
        { timeout: 90_000 },
      )
      .toBe(true);

    // ---- Batch add: 3 lines, 1 invalid -> 2 servers ----
    await gotoHash(page, "#/servers");
    await page.getByTestId("batch-add-button").click();
    await page
      .getByTestId("batch-add-text")
      .fill(
        [
          "Batch one,deploy,127.0.0.1,29991",
          "this-line-is-invalid",
          "Batch two,deploy,127.0.0.1,29992",
        ].join("\n"),
      );
    await page.getByTestId("batch-add-password").fill("batchpw");
    await page.getByTestId("batch-add-tags").fill("fleetextra");
    await expect(page.getByTestId("batch-add-preview")).toContainText("Batch one");
    await page.getByTestId("batch-add-submit").click();
    await expect(page.getByTestId("batch-add-results")).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByTestId("batch-add-results")).toContainText("Batch one");
    await expect(page.getByTestId("batch-add-results")).toContainText("Batch two");

    const afterBatch = await page.evaluate(() => window.meridian.app.bootstrap());
    expect(
      afterBatch.servers.filter((s) => s.name.startsWith("Batch ")).map((s) => s.name),
    ).toEqual(["Batch one", "Batch two"]);
    expect(
      afterBatch.servers
        .filter((s) => s.name.startsWith("Batch "))
        .every((s) => s.tags.includes("fleetextra")),
    ).toBe(true);
    await page.keyboard.press("Escape").catch(() => undefined);
    await page
      .getByRole("button", { name: "Done" })
      .click()
      .catch(() => undefined);

    // ---- Filter by tag on Servers, then clear ----
    await gotoHash(page, "#/servers");
    await page.getByRole("button", { name: "fleetextra", exact: true }).click();
    await expect(page.getByTestId("servers-active-filters")).toBeVisible({
      timeout: 15_000,
    });
    const filteredNames = await page.evaluate(() => window.meridian.app.bootstrap());
    void filteredNames;
    await expect(page.locator("table")).toContainText("Batch one");
    await expect(page.locator("table")).not.toContainText(SERVER_NAME);
    await page.getByTestId("servers-clear-filters").click();
    await expect(page.getByTestId("servers-active-filters")).toHaveCount(0);
    await expect(page.locator("table")).toContainText(SERVER_NAME);

    // ---- Load rings on the trusted server's card ----
    await gotoHash(page, "#/overview");
    const card = page.getByTestId(`server-card-${serverId}`);
    await card.waitFor({ state: "visible", timeout: 30_000 });
    await page.getByTestId(`card-metric-load-${serverId}`).click();
    await expect(page.getByTestId(`card-load-rings-${serverId}`)).toBeVisible({
      timeout: 15_000,
    });
    for (const ring of ["one", "five", "fifteen"]) {
      await expect(
        page.getByTestId(`card-load-ring-value-${ring}-${serverId}`),
      ).toContainText(/%/);
    }

    // ---- Hide a disk on the detail Disks tab -> "1 hidden" on the card ----
    const mounts = await page.evaluate(async (id: string) => {
      const runtimes = await window.meridian.metrics.snapshot();
      return runtimes.find((r) => r.serverId === id)?.lastSample?.disks ?? [];
    }, serverId);
    expect(mounts.length).toBeGreaterThan(0);
    const mountToHide = mounts[0]!.mount;
    await gotoHash(page, `#/servers/${serverId}`);
    await page.getByRole("tab", { name: "Disks" }).click();
    await expect(page.getByTestId("detail-disks-tab")).toBeVisible();
    const hideWrap = page.getByTestId(`disk-visible-${mountToHide}`);
    const hideCheckbox = hideWrap.locator("input[type='checkbox']");
    await hideWrap.waitFor({ state: "visible", timeout: 20_000 });
    if ((await hideCheckbox.count()) > 0 && (await hideCheckbox.isChecked())) {
      await hideWrap.locator("label").click();
    }
    await expect(page.getByTestId("detail-hidden-disks")).toContainText("1 hidden", {
      timeout: 20_000,
    });

    await gotoHash(page, "#/overview");
    await expect(page.getByTestId(`card-hidden-disks-${serverId}`)).toContainText(
      "1 hidden",
      { timeout: 30_000 },
    );
    // Reveal shows the hidden mount.
    await page.getByTestId(`card-hidden-disks-toggle-${serverId}`).click();
    await expect(page.getByTestId(`card-hidden-disks-${serverId}`)).toContainText(
      mountToHide,
    );

    // ---- Processes: top summary + search all finds sleep 4242 ----
    await page.evaluate(async (id: string) => {
      await window.meridian.scripts.run({
        command: "nohup sleep 4242 >/dev/null 2>&1 & echo started",
        serverIds: [id],
      });
    }, serverId);
    await expect
      .poll(
        async () => {
          const found = await page.evaluate(
            async (id: string) => window.meridian.metrics.searchProcesses(id, "4242"),
            serverId,
          );
          return found.length;
        },
        { timeout: 30_000 },
      )
      .toBeGreaterThan(0);

    await gotoHash(page, `#/processes/${serverId}`);
    await expect(page.getByTestId("process-top-summary")).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByTestId("tasks-running")).toBeVisible();
    // Enter all-processes mode with a no-match query first...
    await page.getByTestId("process-search").fill("zz-no-such-process-zz");
    await expect(page.getByTestId("process-search-all")).toBeVisible({
      timeout: 30_000,
    });
    await page.getByTestId("process-search-all").click();
    await expect(page.getByTestId("process-search-banner")).toContainText(
      "zz-no-such-process-zz",
      { timeout: 30_000 },
    );
    await expect(page.getByTestId("process-search-banner")).toContainText("0 found", {
      timeout: 30_000,
    });
    // ...then change the query: the debounced all-processes search re-runs
    // and finds sleep 4242 with no further clicks (latest query wins).
    await page.getByTestId("process-search").fill("4242");
    await expect(page.getByTestId("process-search-banner")).toContainText("4242", {
      timeout: 30_000,
    });
    await expect(
      page.locator(".process-command", { hasText: "4242" }).first(),
    ).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByTestId("process-search-banner")).not.toContainText(
      "zz-no-such-process-zz",
    );
    // Clearing the box returns to the live list.
    await page.getByTestId("process-search").fill("");
    await expect(page.getByTestId("process-search-banner")).toHaveCount(0, {
      timeout: 15_000,
    });
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});
