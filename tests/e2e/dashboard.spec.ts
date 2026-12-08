import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Journey: low monitoring interval -> import fixture key -> add server ->
 * overview card goes online (hostname + CPU) -> monitoring chip on ->
 * detail page (system info, disk, network, processes + search) ->
 * pause/resume -> closed-port server shows error card with Retry ->
 * deleting the first server removes its card.
 *
 * Requires the local sshd fixture: `bash scripts/test-sshd.sh start`.
 * Never calls keys.install.
 */

const TEST_MASTER_KEY = randomBytes(32).toString("base64");
const KEY_NAME = "dashboard-fixture-key";
const SERVER_NAME = "Dashboard server";
const CLOSED_NAME = "Closed port dashboard server";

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

test("live metrics dashboard journey against local sshd", async () => {
  test.setTimeout(300_000);
  const fixtureKey = findFixtureKey();
  expect(
    existsSync(fixtureKey),
    `fixture key exists at ${fixtureKey} (run bash scripts/test-sshd.sh start)`,
  ).toBe(true);
  const userData = mkdtempSync(join(tmpdir(), "meridian-dashboard-e2e-"));
  let app: ElectronApplication | null = null;

  try {
    const launched = await launch(userData);
    app = launched.app;
    const page = launched.page;

    // ---- Lower the monitoring interval to 2s via the settings UI ----
    await gotoHash(page, "#/settings/monitoring");
    const interval = page.getByTestId("monitoring-interval");
    await interval.waitFor({ state: "visible", timeout: 20_000 });
    await interval.locator("button").first().click();
    await page.getByRole("option", { name: "2s" }).click();
    await expect(interval).toContainText("2s", { timeout: 10_000 });

    // ---- Import fixture key ----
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

    // ---- Add the fixture server, trusting the host key ----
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
    await page.getByTestId("hostkey-trust-prompt").waitFor({
      state: "visible",
      timeout: 30_000,
    });
    await page.getByTestId("trust-host-key").click();
    await expect(page.getByTestId("test-result-success")).toBeVisible({
      timeout: 30_000,
    });

    await page.getByTestId("server-save").click();
    await expect(page.getByTestId("server-form")).toHaveCount(0, {
      timeout: 20_000,
    });

    const snap = await page.evaluate(() => window.meridian.app.bootstrap());
    const serverId = snap.servers.find((s) => s.name === SERVER_NAME)!.id;
    expect(serverId).toBeTruthy();

    // ---- Overview card reaches online state with hostname + CPU ----
    await gotoHash(page, "#/overview");
    const card = page.getByTestId(`server-card-${serverId}`);
    await card.waitFor({ state: "visible", timeout: 30_000 });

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

    const hostname = await page.getByTestId(`card-hostname-${serverId}`).textContent();
    expect(hostname?.trim().length).toBeGreaterThan(0);
    await expect(page.getByTestId(`card-cpu-${serverId}`)).toContainText(/%/);
    await expect(card).toContainText(/Nominal|Strained|Critical/);

    // Monitoring chip no longer says off.
    await expect(page.getByTestId("monitoring-chip")).not.toContainText(
      "Monitoring off",
      { timeout: 30_000 },
    );
    await expect(page.getByTestId("monitoring-chip")).toContainText("Monitoring on");

    // Sidebar, titlebar and status bar must agree on monitoring state.
    const expectMonitoringAgreement = async (text: string): Promise<void> => {
      for (const testId of [
        "sidebar-monitoring",
        "monitoring-chip",
        "statusbar-monitoring",
      ]) {
        await expect(page.getByTestId(testId)).toContainText(text, {
          timeout: 30_000,
        });
      }
    };
    await expectMonitoringAgreement("Monitoring on");

    // ---- Detail page: system info, disk, network, processes ----
    await page.getByTestId(`server-card-open-${serverId}`).click();
    const detailHostname = page.getByTestId("detail-hostname");
    await expect
      .poll(async () => (await detailHostname.textContent())?.trim().length ?? 0, {
        timeout: 60_000,
      })
      .toBeGreaterThan(0);
    await expect(page.getByTestId("detail-system-info")).toContainText("Kernel");
    await expect(page.getByTestId("detail-cpu")).toContainText(/%/);

    await page.getByRole("tab", { name: "Disks" }).click();
    await expect(page.getByTestId("detail-disks-tab")).toBeVisible();
    await expect
      .poll(
        async () => page.getByTestId("detail-disks-tab").locator("tbody tr").count(),
        { timeout: 30_000 },
      )
      .toBeGreaterThanOrEqual(1);

    await page.getByRole("tab", { name: "Network" }).click();
    await expect(page.getByTestId("detail-network-tab")).toBeVisible();
    await expect
      .poll(
        async () => page.getByTestId("detail-network-tab").locator("tbody tr").count(),
        { timeout: 30_000 },
      )
      .toBeGreaterThanOrEqual(1);
    await expect(page.getByTestId("protocol-counters")).toContainText(
      "TCP established",
    );

    await page.getByRole("tab", { name: "Processes" }).click();
    const processCommands = page.locator(".process-command");
    await expect
      .poll(async () => processCommands.count(), { timeout: 60_000 })
      .toBeGreaterThan(0);
    const before = await processCommands.count();
    await page.getByTestId("process-search").fill("zzzz-no-such-process");
    await expect.poll(async () => processCommands.count(), { timeout: 15_000 }).toBe(0);
    await page.getByTestId("process-search").fill("");
    await expect
      .poll(async () => processCommands.count(), { timeout: 30_000 })
      .toBeGreaterThan(0);
    expect(await processCommands.count()).toBeGreaterThanOrEqual(1);
    void before;

    // ---- Pause / resume from the overview ----
    await gotoHash(page, "#/overview");
    await page.getByTestId("monitoring-pause").waitFor({
      state: "visible",
      timeout: 30_000,
    });
    await page.getByTestId("monitoring-pause").click();
    await expect(page.getByTestId("monitoring-state-text")).toContainText(
      "Monitoring paused",
      { timeout: 30_000 },
    );
    await expect(page.getByTestId("monitoring-chip")).toContainText(
      "Monitoring paused",
    );
    await expectMonitoringAgreement("Monitoring paused");
    await page.getByTestId("monitoring-resume").click();
    await expect(page.getByTestId("monitoring-state-text")).toContainText(
      "Monitoring on",
      { timeout: 30_000 },
    );
    await expectMonitoringAgreement("Monitoring on");

    // ---- Closed-port server shows an error card with Retry ----
    await gotoHash(page, "#/servers");
    await page.getByTestId("add-server-button").click();
    await page.getByTestId("server-form").waitFor({ state: "visible" });
    await page.getByTestId("server-name").fill(CLOSED_NAME);
    await page.getByTestId("server-host").fill("127.0.0.1");
    await page.getByTestId("server-port").fill("1");
    await page.getByTestId("server-username").fill(currentUser());
    await page.getByTestId("server-password").fill("irrelevant");
    await page.getByTestId("server-save").click();
    await expect(page.getByTestId("server-form")).toHaveCount(0, {
      timeout: 20_000,
    });

    const snap2 = await page.evaluate(() => window.meridian.app.bootstrap());
    const closedId = snap2.servers.find((s) => s.name === CLOSED_NAME)!.id;
    expect(closedId).toBeTruthy();

    await gotoHash(page, "#/overview");
    const errorCard = page.getByTestId(`card-error-${closedId}`);
    await errorCard.waitFor({ state: "visible", timeout: 90_000 });
    await expect(errorCard).toContainText("Error");
    await expect(page.getByTestId(`card-retry-${closedId}`)).toBeVisible();

    // ---- Deleting the first server removes its card ----
    await gotoHash(page, "#/servers");
    await page.getByTestId(`server-delete-${serverId}`).click();
    await page.getByRole("button", { name: "Delete server" }).click();
    await expect
      .poll(
        async () => {
          const s = await page.evaluate(() => window.meridian.app.bootstrap());
          return s.servers.some((x) => x.id === serverId);
        },
        { timeout: 20_000 },
      )
      .toBe(false);

    await gotoHash(page, "#/overview");
    await expect(page.getByTestId(`server-card-${serverId}`)).toHaveCount(0, {
      timeout: 30_000,
    });
    // The second server's card remains.
    await expect(page.getByTestId(`server-card-${closedId}`)).toBeVisible();
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});
