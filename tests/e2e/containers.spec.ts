import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Journey: import fixture key -> add server with containers enabled ->
 * containers page shows runtime version (or skips cleanly when Docker is
 * not usable through the fixture) -> ensure busybox:1.36 -> run a labelled
 * tick-loop container (network none, no ports/mounts) -> drawer logs +
 * follow, inspect label, stats -> pause/unpause -> stop (confirm) ->
 * start -> remove with force (confirm) -> run-form validation errors ->
 * template create + deploy + remove deployed container -> disabled server
 * shows the disabled state.
 *
 * Safety: only ever creates containers named meridian-e2e-<random> with
 * label meridian.test=1, network none, no ports/mounts. Removes exactly
 * those (UI, then again via API in finally). Never prunes, never touches
 * anything else, never runs compose actions. Never calls keys.install.
 */

const TEST_MASTER_KEY = randomBytes(32).toString("base64");
const KEY_NAME = "containers-fixture-key";
const SERVER_NAME = "Containers server";
const DISABLED_SERVER_NAME = "Containers disabled server";
const IMAGE = "busybox:1.36";
const TICK_COMMAND =
  "sh -c 'i=0; while true; do echo tick-$i; i=$((i+1)); sleep 0.5; done'";
const RAND = randomBytes(4).toString("hex");
const CONTAINER_NAME = `meridian-e2e-${RAND}`;
const TEMPLATE_NAME = `meridian-e2e-${RAND}-tpl`;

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

test("containers workbench journey against local sshd + docker", async () => {
  test.setTimeout(600_000);
  const fixtureKey = findFixtureKey();
  expect(
    existsSync(fixtureKey),
    `fixture key exists at ${fixtureKey} (run bash scripts/test-sshd.sh start)`,
  ).toBe(true);
  const userData = mkdtempSync(join(tmpdir(), "meridian-containers-e2e-"));
  let app: ElectronApplication | null = null;
  let serverId = "";
  const createdNames: string[] = [];
  const createdTemplateNames: string[] = [];

  const cleanup = async (): Promise<void> => {
    if (!app || !serverId) return;
    try {
      const page = app.windows()[0];
      if (!page) return;
      for (const name of createdNames) {
        try {
          const overview = await page.evaluate(
            (sid) => window.meridian.containers.overview(sid),
            serverId,
          );
          const found = overview.containers.find((c) => c.name === name);
          if (found) {
            await page.evaluate(
              ([sid, cid]) =>
                window.meridian.containers.action(sid, cid, "remove", {
                  force: true,
                }),
              [serverId, found.id] as [string, string],
            );
          }
        } catch {
          // best effort cleanup
        }
      }
      for (const tname of createdTemplateNames) {
        try {
          const templates = await page.evaluate(() =>
            window.meridian.containers.listTemplates(),
          );
          const t = templates.find((x) => x.name === tname);
          if (t) {
            await page.evaluate(
              (tid) => window.meridian.containers.deleteTemplate(tid),
              t.id,
            );
          }
        } catch {
          // best effort cleanup
        }
      }
    } catch {
      // app may already be gone
    }
  };

  try {
    const launched = await launch(userData);
    app = launched.app;
    const page = launched.page;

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

    // ---- Add server with containers enabled ----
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

    // Expand Advanced and enable containers.
    const summary = page.locator(".form-section__title").first();
    if (await summary.isVisible()) await summary.click();
    await page.getByTestId("server-containers-enabled").waitFor({
      state: "visible",
      timeout: 10_000,
    });
    const containersSwitch = page
      .getByTestId("server-containers-enabled")
      .locator("input[type='checkbox']");
    if (!(await containersSwitch.isChecked())) {
      await page.getByTestId("server-containers-enabled").locator("label").click();
    }
    await expect(containersSwitch).toBeChecked();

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
    const server = snap.servers.find((s) => s.name === SERVER_NAME)!;
    serverId = server.id;
    expect(serverId).toBeTruthy();
    expect(server.containersEnabled).toBe(true);

    // ---- Containers page: available or skip cleanly ----
    await gotoHash(page, `#/containers/${serverId}`);
    await page.getByTestId("containers-workbench").waitFor({
      state: "visible",
      timeout: 30_000,
    });
    const settled = await page
      .waitForFunction(
        () =>
          Boolean(document.querySelector('[data-testid^="containers-unavailable-"]')) ||
          Boolean(document.querySelector('[data-testid="containers-panel"]')),
        undefined,
        { timeout: 90_000 },
      )
      .then(() => true)
      .catch(() => false);
    const unavailableReason = settled
      ? await page.evaluate(() => {
          const el = document.querySelector('[data-testid^="containers-unavailable-"]');
          return el?.getAttribute("data-testid") ?? null;
        })
      : null;
    if (!settled || unavailableReason) {
      test.skip(
        true,
        `Docker not usable through the fixture (unavailable: ${unavailableReason ?? "timeout"})`,
      );
      return;
    }
    await expect(page.getByTestId("containers-runtime")).toContainText("docker", {
      timeout: 30_000,
    });
    await expect(page.getByTestId("containers-runtime")).toContainText(/version/);

    const rowFor = (name: string) =>
      page
        .getByTestId("containers-table")
        .locator("tbody tr", { hasText: name })
        .first();

    /** Pause/Unpause/Kill/Remove live in the row's "more actions" menu. */
    const openMoreAction = async (action: string, name: string): Promise<void> => {
      await page.getByTestId(`container-more-${name}`).click();
      await page.getByTestId(`container-action-${action}-${name}`).click();
    };

    // ---- Images: ensure busybox:1.36 (pull through UI if missing) ----
    await page.getByRole("tab", { name: "Images" }).click();
    await expect(page.getByTestId("images-tab")).toBeVisible();
    await page.getByTestId("images-table").waitFor({ state: "visible" });
    const hasImage = async (): Promise<boolean> => {
      const text = await page.getByTestId("images-table").textContent();
      return Boolean(text?.includes("busybox") && text?.includes("1.36"));
    };
    if (!(await hasImage())) {
      await page.getByTestId("images-pull-ref").fill(IMAGE);
      await page.getByTestId("images-pull-button").click();
      await expect.poll(hasImage, { timeout: 600_000 }).toBe(true);
    }
    await page.getByRole("tab", { name: "Containers" }).click();
    await expect(page.getByTestId("containers-table")).toBeVisible();

    // ---- Run-form validation (inline errors, nothing created) ----
    await page.getByTestId("run-container-button").click();
    await page.getByTestId("run-form").waitFor({ state: "visible" });
    await page.getByTestId("run-image").fill(IMAGE);
    await page.getByTestId("run-name").fill("bad name!");
    await page.getByTestId("run-ports-0").fill("not-a-port");
    await page.getByTestId("run-submit").click();
    await expect(page.getByTestId("run-ports-0-error")).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByTestId("run-form")).toContainText(/Name must match/);
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("run-form")).toHaveCount(0);

    // ---- Run the tick-loop container ----
    await page.getByTestId("run-container-button").click();
    await page.getByTestId("run-form").waitFor({ state: "visible" });
    await page.getByTestId("run-image").fill(IMAGE);
    await page.getByTestId("run-name").fill(CONTAINER_NAME);
    await page.getByTestId("run-command").fill(TICK_COMMAND);
    await page.getByTestId("run-labels-0").fill("meridian.test=1");
    await page.getByTestId("run-network").fill("none");
    await page.getByTestId("run-submit").click();
    createdNames.push(CONTAINER_NAME);
    await expect(page.getByTestId("run-form")).toHaveCount(0, { timeout: 60_000 });
    await expect
      .poll(async () => (await rowFor(CONTAINER_NAME).textContent()) ?? "", {
        timeout: 60_000,
      })
      .toContain("Running");

    // Row is one line tall, and the new-row highlight fades within ~3 s.
    const rowBox = await rowFor(CONTAINER_NAME).boundingBox();
    expect(rowBox, "container row has a bounding box").toBeTruthy();
    expect(rowBox!.height).toBeLessThan(60);
    await page.waitForTimeout(5000);
    const rowClass = (await rowFor(CONTAINER_NAME).getAttribute("class")) ?? "";
    expect(rowClass).not.toContain("containers-row--highlight");

    // Table fits its card: no horizontal scrolling at default size…
    const tableFits = async (): Promise<boolean> =>
      page.evaluate(() => {
        const wrap = document.querySelector(
          '[data-testid="containers-table"] .data-table-wrap',
        );
        return Boolean(wrap && wrap.scrollWidth <= wrap.clientWidth + 1);
      });
    await expect.poll(tableFits, { timeout: 15_000 }).toBe(true);

    // …at 1200px…
    const browserWindow = await app.browserWindow(page);
    await browserWindow.evaluate((win: unknown) => {
      const w = win as { setSize: (width: number, height: number) => void };
      w.setSize(1200, 800);
    });
    await expect
      .poll(async () => page.evaluate(() => window.innerWidth), {
        timeout: 15_000,
      })
      .toBe(1200);
    await expect.poll(tableFits, { timeout: 15_000 }).toBe(true);

    // …and at 1000×700, with the "more" button inside the viewport.
    await browserWindow.evaluate((win: unknown) => {
      const w = win as { setSize: (width: number, height: number) => void };
      w.setSize(1000, 700);
    });
    await expect
      .poll(async () => page.evaluate(() => window.innerWidth), {
        timeout: 15_000,
      })
      .toBe(1000);
    await expect.poll(tableFits, { timeout: 15_000 }).toBe(true);
    const moreBox = await page
      .getByTestId(`container-more-${CONTAINER_NAME}`)
      .boundingBox();
    expect(moreBox, "more-actions button has a bounding box").toBeTruthy();
    expect(moreBox!.x).toBeGreaterThanOrEqual(0);
    expect(moreBox!.x + moreBox!.width).toBeLessThanOrEqual(1000);
    await page.getByTestId(`container-more-${CONTAINER_NAME}`).click();
    await expect(
      page.getByTestId(`container-action-pause-${CONTAINER_NAME}`),
    ).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press("Escape");

    // ---- Drawer: logs + follow ----
    await rowFor(CONTAINER_NAME).click();
    await page.getByTestId("container-drawer").waitFor({
      state: "visible",
      timeout: 15_000,
    });
    await expect
      .poll(async () => (await page.getByTestId("logs-output").textContent()) ?? "", {
        timeout: 60_000,
      })
      .toContain("tick-");

    await page.getByTestId("logs-follow-toggle").click();
    const countTicks = async (): Promise<number> => {
      const text = (await page.getByTestId("logs-output").textContent()) ?? "";
      return text.split("tick-").length - 1;
    };
    const before = await countTicks();
    await expect.poll(countTicks, { timeout: 60_000 }).toBeGreaterThan(before);
    await page.getByTestId("logs-follow-toggle").click();

    // ---- Inspect shows the label (via CodeMirror search) ----
    await page.getByRole("tab", { name: "Inspect" }).click();
    await expect(page.getByTestId("inspect-view")).toBeVisible({ timeout: 30_000 });
    await page.getByTestId("inspect-search-button").click();
    const searchInput = page.locator(".cm-search input").first();
    await searchInput.waitFor({ state: "visible", timeout: 10_000 });
    await searchInput.click();
    await searchInput.pressSequentially("meridian.test");
    await searchInput.press("Enter");
    await expect(page.getByTestId("drawer-inspect")).toContainText("meridian.test", {
      timeout: 30_000,
    });

    // ---- Stats shows numbers ----
    await page.getByRole("tab", { name: "Stats" }).click();
    await expect(page.getByTestId("stats-cpu")).toContainText(/%/, {
      timeout: 60_000,
    });
    await expect(page.getByTestId("stats-memory")).toContainText(/\//);
    await expect(page.getByTestId("stats-pids")).not.toBeEmpty();

    // Close drawer.
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("container-drawer")).toHaveCount(0, {
      timeout: 15_000,
    });

    // ---- Pause / unpause (via the more-actions menu) ----
    await openMoreAction("pause", CONTAINER_NAME);
    await expect
      .poll(async () => (await rowFor(CONTAINER_NAME).textContent()) ?? "", {
        timeout: 60_000,
      })
      .toContain("Paused");
    await openMoreAction("unpause", CONTAINER_NAME);
    await expect
      .poll(async () => (await rowFor(CONTAINER_NAME).textContent()) ?? "", {
        timeout: 60_000,
      })
      .toContain("Running");

    // ---- Stop (confirm modal) ----
    await page.getByTestId(`container-action-stop-${CONTAINER_NAME}`).click();
    const stopModal = page.locator(".modal");
    await stopModal
      .getByRole("button", { name: "Stop", exact: true })
      .click({ timeout: 15_000 });
    await expect
      .poll(async () => (await rowFor(CONTAINER_NAME).textContent()) ?? "", {
        timeout: 60_000,
      })
      .toContain("Exited");

    // ---- Start again ----
    await page.getByTestId(`container-action-start-${CONTAINER_NAME}`).click();
    await expect
      .poll(async () => (await rowFor(CONTAINER_NAME).textContent()) ?? "", {
        timeout: 60_000,
      })
      .toContain("Running");

    // ---- Remove with force (confirm modal, via the more-actions menu) ----
    await openMoreAction("remove", CONTAINER_NAME);
    await page.getByTestId("container-remove-force").waitFor({
      state: "visible",
      timeout: 15_000,
    });
    await page.getByTestId("container-remove-force").locator("label").click();
    await page.getByTestId("container-remove-confirm").click();
    await expect
      .poll(
        async () =>
          (await page
            .getByTestId("containers-table")
            .locator("tbody tr", { hasText: CONTAINER_NAME })
            .count()) === 0,
        { timeout: 60_000 },
      )
      .toBe(true);
    const idx = createdNames.indexOf(CONTAINER_NAME);
    if (idx >= 0) createdNames.splice(idx, 1);

    // ---- Server detail Containers tab smoke ----
    await gotoHash(page, `#/servers/${serverId}`);
    await page.getByRole("tab", { name: "Containers" }).click({ timeout: 30_000 });
    await expect(page.getByTestId("detail-containers-tab")).toBeVisible({
      timeout: 30_000,
    });
    await gotoHash(page, `#/containers/${serverId}`);
    await expect(page.getByTestId("containers-table")).toBeVisible({
      timeout: 30_000,
    });

    // ---- Template: create, deploy, remove deployed container ----
    createdTemplateNames.push(TEMPLATE_NAME);
    await page.getByRole("tab", { name: "Templates" }).click();

    // Layout: workbench column fills the width and aligns with the picker.
    const layout = await page.evaluate(() => {
      const picker = document.querySelector('[data-testid="containers-server-picker"]');
      const workbench = document.querySelector('[data-testid="containers-workbench"]');
      const p = picker?.getBoundingClientRect();
      const w = workbench?.getBoundingClientRect();
      if (!p || !w) return null;
      return {
        pickerTop: p.top,
        workbenchTop: w.top,
        workbenchWidth: w.width,
        innerWidth: window.innerWidth,
      };
    });
    expect(layout, "picker and workbench are laid out").toBeTruthy();
    expect(layout!.workbenchWidth).toBeGreaterThanOrEqual(layout!.innerWidth * 0.6);
    expect(Math.abs(layout!.workbenchTop - layout!.pickerTop)).toBeLessThanOrEqual(8);

    await page.getByTestId("templates-create-button").click();
    await page.getByTestId("template-form").waitFor({ state: "visible" });
    await page.getByTestId("template-name").fill(TEMPLATE_NAME);
    await page.getByTestId("template-image").fill(IMAGE);
    await page.getByTestId("template-command").fill(TICK_COMMAND);
    await page.getByTestId("template-labels-0").fill("meridian.test=1");
    await page.getByTestId("template-network").fill("none");
    await page.getByTestId(`template-server-${serverId}`).locator("label").click();
    await page.getByTestId("template-submit").click();
    await expect(page.getByTestId("templates-list")).toContainText(TEMPLATE_NAME, {
      timeout: 30_000,
    });

    const templates = await page.evaluate(() =>
      window.meridian.containers.listTemplates(),
    );
    const tpl = templates.find((t) => t.name === TEMPLATE_NAME)!;
    expect(tpl).toBeTruthy();

    await page.getByTestId(`template-deploy-${tpl.id}`).click();
    const deployCheckbox = page
      .getByTestId(`deploy-server-${serverId}`)
      .locator("input[type='checkbox']");
    if (!(await deployCheckbox.isChecked())) {
      await page.getByTestId(`deploy-server-${serverId}`).locator("label").click();
    }
    await page.getByTestId("deploy-confirm").click();
    await expect(page.getByTestId(`deploy-result-${serverId}`)).toContainText(
      /Success/,
      { timeout: 180_000 },
    );
    createdNames.push(TEMPLATE_NAME);
    // Close deploy modal.
    await page.keyboard.press("Escape");

    // Remove the deployed container through the UI.
    await page.getByRole("tab", { name: "Containers" }).click();
    await expect
      .poll(async () => (await rowFor(TEMPLATE_NAME).textContent()) ?? "", {
        timeout: 60_000,
      })
      .toContain("Running");
    await openMoreAction("remove", TEMPLATE_NAME);
    await page.getByTestId("container-remove-force").waitFor({
      state: "visible",
      timeout: 15_000,
    });
    await page.getByTestId("container-remove-force").locator("label").click();
    await page.getByTestId("container-remove-confirm").click();
    await expect
      .poll(
        async () =>
          (await page
            .getByTestId("containers-table")
            .locator("tbody tr", { hasText: TEMPLATE_NAME })
            .count()) === 0,
        { timeout: 60_000 },
      )
      .toBe(true);
    const tidx = createdNames.indexOf(TEMPLATE_NAME);
    if (tidx >= 0) createdNames.splice(tidx, 1);

    // ---- Disabled server shows the disabled state ----
    await gotoHash(page, "#/servers");
    await page.getByTestId("add-server-button").click();
    await page.getByTestId("server-form").waitFor({ state: "visible" });
    await page.getByTestId("server-name").fill(DISABLED_SERVER_NAME);
    await page.getByTestId("server-host").fill("127.0.0.1");
    await page.getByTestId("server-port").fill("2222");
    await page.getByTestId("server-username").fill(currentUser());
    await page.getByTestId("server-auth-type").locator("button").first().click();
    await page.getByRole("option", { name: "Key" }).click();
    await page.getByTestId("server-key-select").locator("button").first().click();
    await page.getByRole("option", { name: new RegExp(KEY_NAME) }).click();
    // Containers stays disabled (default off); do not toggle it on.
    await page.getByTestId("server-save").click();
    await expect(page.getByTestId("server-form")).toHaveCount(0, {
      timeout: 20_000,
    });
    const snap2 = await page.evaluate(() => window.meridian.app.bootstrap());
    const disabledServer = snap2.servers.find((s) => s.name === DISABLED_SERVER_NAME)!;
    expect(disabledServer.containersEnabled).toBe(false);
    await gotoHash(page, `#/containers/${disabledServer.id}`);
    await expect(page.getByTestId("containers-unavailable-disabled")).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByTestId("containers-unavailable-disabled")).toContainText(
      /disabled/,
    );
    await expect(page.getByTestId("containers-edit-server")).toBeVisible();
  } finally {
    await cleanup();
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});
