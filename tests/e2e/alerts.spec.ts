import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Journey: low monitoring interval -> import fixture key -> add server ->
 * alert rule form validation -> create `memory >= 1%` (duration 0, all
 * servers) rule -> active alert appears on the Alerts page, bell badge,
 * sidebar badge and Overview card -> acknowledge -> process signal
 * (TERM our own `sleep` child through the UI) -> disable rule (alert
 * resolves) -> clear resolved (history empty) -> edit + delete a rule.
 *
 * Requires the local sshd fixture: `bash scripts/test-sshd.sh start`.
 * Never calls keys.install. The only process ever signalled is the
 * `sleep 600` child spawned by this test (the fixture sshd is this same
 * machine and user); it is always killed in `finally`.
 */

const TEST_MASTER_KEY = randomBytes(32).toString("base64");
const KEY_NAME = "alerts-fixture-key";
const SERVER_NAME = "Alerts server";
const RULE_NAME = "Alerts memory probe";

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
  // Wide enough for the Overview right rail (Active alerts card).
  await page.setViewportSize({ width: 1520, height: 920 }).catch(() => undefined);
  return { app, page };
}

async function gotoHash(page: Page, hash: string): Promise<void> {
  await page.evaluate((h) => {
    window.location.hash = h;
  }, hash);
}

test("alerts journey + process signal against local sshd", async () => {
  test.setTimeout(420_000);
  const fixtureKey = findFixtureKey();
  expect(
    existsSync(fixtureKey),
    `fixture key exists at ${fixtureKey} (run bash scripts/test-sshd.sh start)`,
  ).toBe(true);
  const userData = mkdtempSync(join(tmpdir(), "meridian-alerts-e2e-"));
  let app: ElectronApplication | null = null;
  // Our own child process, signalled only by PID through the UI.
  let child: ChildProcess | null = null;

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

    // Wait until the server is online with a sample (memory metric needed).
    await expect
      .poll(
        async () => {
          const runtimes = await page.evaluate(() =>
            window.meridian.metrics.snapshot(),
          );
          const r = runtimes.find((x) => x.serverId === serverId);
          return r?.status === "online" && Boolean(r.lastSample);
        },
        { timeout: 90_000 },
      )
      .toBe(true);

    // ---- Rule form validation: empty name, CPU threshold 150 ----
    await gotoHash(page, "#/alerts");
    await page.getByTestId("new-rule-button").click();
    await page.getByTestId("alert-rule-form").waitFor({ state: "visible" });
    await page.getByTestId("alert-rule-name").fill("");
    await page.getByTestId("alert-rule-submit").click();
    await expect(page.getByTestId("alert-rule-form")).toContainText(
      "Name is required",
      { timeout: 10_000 },
    );
    await page.getByTestId("alert-rule-name").fill("Bad threshold rule");
    await page.getByTestId("alert-rule-threshold").fill("150");
    await page.getByTestId("alert-rule-submit").click();
    await expect(page.getByTestId("alert-rule-form")).toContainText(
      "Threshold must be between 0 and 100",
      { timeout: 10_000 },
    );
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByTestId("alert-rule-form")).toHaveCount(0, {
      timeout: 10_000,
    });

    // ---- Create memory >= 1% rule, duration 0, all servers ----
    await page.getByTestId("new-rule-button").click();
    await page.getByTestId("alert-rule-form").waitFor({ state: "visible" });
    await page.getByTestId("alert-rule-name").fill(RULE_NAME);
    await page.getByTestId("alert-rule-metric").locator("button").first().click();
    await page.getByRole("option", { name: /^Memory$/ }).click();
    await page.getByTestId("alert-rule-operator").locator("button").first().click();
    await page.getByRole("option", { name: /Greater or equal/ }).click();
    await page.getByTestId("alert-rule-threshold").fill("1");
    await page.getByTestId("alert-rule-duration").fill("0");
    await page.getByTestId("alert-rule-submit").click();
    await expect(page.getByTestId("alert-rule-form")).toHaveCount(0, {
      timeout: 20_000,
    });

    // ---- Active alert appears (API poll, then UI surfaces) ----
    await expect
      .poll(
        async () => {
          const alerts = await page.evaluate(() => window.meridian.alerts.list());
          return alerts.some((a) => !a.resolvedAt);
        },
        { timeout: 90_000 },
      )
      .toBe(true);

    const historyPanel = page.getByTestId("alerts-history-panel");
    await expect(historyPanel).toContainText("Memory", { timeout: 30_000 });
    await expect(page.getByTestId(/alert-acknowledge-/).first()).toBeVisible({
      timeout: 30_000,
    });

    // Bell + sidebar badges show a count.
    await expect
      .poll(
        async () => {
          const text = await page.getByTestId("alerts-bell-badge").textContent();
          return Number.parseInt(text ?? "0", 10);
        },
        { timeout: 30_000 },
      )
      .toBeGreaterThanOrEqual(1);
    await expect(page.getByTestId("nav-alerts-badge")).toBeVisible({
      timeout: 30_000,
    });

    // Overview: Active alerts card lists it, server card shows indicator.
    await gotoHash(page, "#/overview");
    await expect(page.getByTestId("overview-alerts-card")).toContainText("Memory", {
      timeout: 30_000,
    });
    await expect(page.getByTestId(`card-alerts-${serverId}`)).toBeVisible({
      timeout: 30_000,
    });

    // ---- Acknowledge the alert ----
    await gotoHash(page, "#/alerts");
    await page
      .getByTestId(/alert-acknowledge-/)
      .first()
      .click();
    await expect
      .poll(
        async () => {
          const alerts = await page.evaluate(() => window.meridian.alerts.list());
          return alerts.some((a) => Boolean(a.acknowledgedAt));
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    await expect(historyPanel).toContainText("Acknowledged", { timeout: 30_000 });

    // ---- Process signal: TERM our own sleep child through the UI ----
    // The metrics collector lists only the top 200 processes by CPU
    // (`ps --sort=-pcpu | head -n 201`), so an idle `sleep 600` may never
    // appear on a busy machine. Spawn `sleep 600` via a shim (inside this
    // test's mkdtemp userData dir, first on PATH) that burns CPU instead:
    // it is still our own child process, found by PID like any other, and
    // SIGTERM terminates it the same way.
    const shimPath = join(userData, "sleep");
    writeFileSync(shimPath, "#!/bin/sh\nwhile :; do :; done\n");
    chmodSync(shimPath, 0o755);
    child = spawn("sleep", ["600"], {
      stdio: "ignore",
      env: {
        ...process.env,
        PATH: `${userData}:${process.env.PATH ?? ""}`,
      },
    });
    const childPid = child.pid!;
    expect(childPid).toBeGreaterThan(1);

    await gotoHash(page, `#/processes/${serverId}`);
    await page.getByTestId("process-search").fill(String(childPid));
    const actionsButton = page.getByTestId(`process-actions-${childPid}`);
    await expect(actionsButton).toBeVisible({ timeout: 90_000 });

    // Layout regression guard: at 1440 / 1200 / 1000 px the actions button
    // of the (filtered, first) row stays inside the viewport and the table
    // does not overflow its card.
    for (const width of [1440, 1200, 1000]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(actionsButton).toBeVisible({ timeout: 15_000 });
      // Poll: the sidebar collapse/media-query layout settles asynchronously
      // after a resize, so assert once the settled layout fits.
      await expect
        .poll(
          async () => {
            const overflow = await page.evaluate(() => {
              const card = document.querySelector(".feature-panel");
              return card
                ? { scrollWidth: card.scrollWidth, clientWidth: card.clientWidth }
                : null;
            });
            return overflow !== null && overflow.scrollWidth <= overflow.clientWidth;
          },
          { timeout: 20_000 },
        )
        .toBe(true);
      const box = await actionsButton.boundingBox();
      expect(box, `actions button box at ${width}px`).not.toBeNull();
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      expect(box!.x).toBeGreaterThanOrEqual(0);
    }
    await page.setViewportSize({ width: 1520, height: 920 });
    await expect(actionsButton).toBeVisible({ timeout: 15_000 });
    await actionsButton.click();
    await page.getByTestId(`process-signal-TERM-${childPid}`).click();
    await expect(page.locator(".modal")).toContainText(String(childPid), {
      timeout: 10_000,
    });
    await page
      .locator(".modal")
      .getByRole("button", { name: "Terminate process" })
      .click();
    await expect
      .poll(() => child!.exitCode !== null || child!.signalCode !== null, {
        timeout: 30_000,
      })
      .toBe(true);

    // ---- Disable the rule -> the alert resolves ----
    await gotoHash(page, "#/alerts");
    await page.getByRole("tab", { name: /Rules/ }).click();
    const rulesPanel = page.getByTestId("alerts-rules-panel");
    await expect(rulesPanel).toContainText(RULE_NAME, { timeout: 30_000 });
    const ruleId = await page.evaluate(async (name) => {
      const rules = await window.meridian.alerts.listRules();
      return rules.find((r) => r.name === name)?.id ?? null;
    }, RULE_NAME);
    expect(ruleId).toBeTruthy();
    // The switch input itself is visually hidden; click its track/label.
    await page.getByTestId(`rule-enabled-${ruleId}`).locator("label").click();
    await expect
      .poll(
        async () => {
          const alerts = await page.evaluate(() => window.meridian.alerts.list());
          return alerts.length > 0 && alerts.every((a) => Boolean(a.resolvedAt));
        },
        { timeout: 90_000 },
      )
      .toBe(true);

    // ---- Clear resolved -> history empty ----
    await page.getByRole("tab", { name: /Active & history/ }).click();
    await expect(historyPanel).toContainText("Resolved", { timeout: 30_000 });
    await page.getByTestId("alerts-clear-resolved").click();
    await page
      .locator(".modal")
      .getByRole("button", { name: "Clear resolved" })
      .click();
    await expect
      .poll(
        async () => {
          const alerts = await page.evaluate(() => window.meridian.alerts.list());
          return alerts.length;
        },
        { timeout: 30_000 },
      )
      .toBe(0);
    await expect(historyPanel).toContainText("No alerts yet", { timeout: 30_000 });

    // ---- Edit the rule ----
    await page.getByRole("tab", { name: /Rules/ }).click();
    await page.getByTestId(`rule-edit-${ruleId}`).click();
    await page.getByTestId("alert-rule-form").waitFor({ state: "visible" });
    await page.getByTestId("alert-rule-name").fill(`${RULE_NAME} edited`);
    await page.getByTestId("alert-rule-submit").click();
    await expect(page.getByTestId("alert-rule-form")).toHaveCount(0, {
      timeout: 20_000,
    });
    await expect(rulesPanel).toContainText(`${RULE_NAME} edited`, {
      timeout: 30_000,
    });

    // ---- Delete the rule ----
    await page.getByTestId(`rule-delete-${ruleId}`).click();
    await page.locator(".modal").getByRole("button", { name: "Delete rule" }).click();
    await expect
      .poll(
        async () => {
          const rules = await page.evaluate(() => window.meridian.alerts.listRules());
          return rules.length;
        },
        { timeout: 30_000 },
      )
      .toBe(0);
    // With no rules left, the suggested-rules action is offered.
    await expect(page.getByTestId("add-suggested-rules")).toBeVisible({
      timeout: 30_000,
    });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});
