import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { createServer as createHttpServer } from "node:http";
import type { Server as HttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Journey: add fixture server -> local tunnel to a test HTTP server
 * (start/fetch/bytes/stop) -> port-in-use conflict -> form validation ->
 * 0.0.0.0 exposed badge (never started) -> duplicate + delete ->
 * discovery of the fixture sshd on loopback (already added) -> public
 * CIDR rejected inline -> batch add two servers -> Wake-on-LAN dialog
 * MAC validation (never sends a packet).
 *
 * Requires `bash scripts/test-sshd.sh start`. Scans loopback only.
 * Never calls keys.install.
 */

const TEST_MASTER_KEY = randomBytes(32).toString("base64");
const KEY_NAME = "networking-fixture-key";
const SERVER_NAME = "Net srv";
const HTTP_BODY = "meridian-tunnel-ok";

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
  await page.setViewportSize({ width: 1520, height: 920 }).catch(() => undefined);
  return { app, page };
}

async function gotoHash(page: Page, hash: string): Promise<void> {
  await page.evaluate((h) => {
    window.location.hash = h;
  }, hash);
}

/** Ask the OS for a free 127.0.0.1 port, then release it for the app. */
async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  expect(port).toBeGreaterThan(0);
  return port;
}

async function fetchBody(port: number): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${port}/`, {
    signal: AbortSignal.timeout(10_000),
  });
  return res.text();
}

async function tunnelIdByName(page: Page, name: string): Promise<string> {
  const tunnels = await page.evaluate(() => window.meridian.tunnels.list());
  const found = tunnels.find((t) => t.name === name);
  expect(found, `tunnel ${name}`).toBeTruthy();
  return found!.id;
}

async function selectOption(
  page: Page,
  testId: string,
  optionName: string | RegExp,
): Promise<void> {
  await page.getByTestId(testId).locator("button").first().click();
  await page.getByRole("option", { name: optionName }).first().click();
}

async function createTunnelViaForm(
  page: Page,
  opts: {
    name: string;
    localPort: number;
    remoteHost: string;
    remotePort: number;
    bindHost?: string;
  },
): Promise<string> {
  await gotoHash(page, "#/tunnels");
  await page.getByTestId("new-tunnel-button").click();
  await page.getByTestId("tunnel-form").waitFor({ state: "visible" });
  await page.getByTestId("tunnel-name").fill(opts.name);
  // The only server is preselected — no explicit selection needed.
  await expect(page.getByTestId("tunnel-server-select")).toContainText(SERVER_NAME);
  if (opts.bindHost) await selectOption(page, "tunnel-bind-select", opts.bindHost);
  await page.getByTestId("tunnel-local-port").fill(String(opts.localPort));
  await page.getByTestId("tunnel-remote-host").fill(opts.remoteHost);
  await page.getByTestId("tunnel-remote-port").fill(String(opts.remotePort));
  await page.getByTestId("tunnel-save").click();
  await expect(page.getByTestId("tunnel-form")).toHaveCount(0, { timeout: 20_000 });
  return tunnelIdByName(page, opts.name);
}

async function openTunnelMenu(page: Page, id: string): Promise<void> {
  await page.getByTestId(`tunnel-menu-trigger-${id}`).click();
  await page.getByTestId(`tunnel-menu-list-${id}`).waitFor({ state: "visible" });
}

/** Bounding-box height of the <tr> containing a tunnel's name cell. */
async function tunnelRowHeight(page: Page, id: string): Promise<number> {
  const row = page.getByTestId(`tunnel-row-${id}`).locator("xpath=ancestor::tr[1]");
  const box = await row.boundingBox();
  return box?.height ?? 999;
}

/** True when no tunnels-table header cell clips its text. */
async function tunnelsHeadersFit(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const ths = Array.from(document.querySelectorAll(".tunnels-table thead th"));
    return ths.length > 0 && ths.every((th) => th.scrollWidth <= th.clientWidth + 1);
  });
}

/** True when no body cell's right edge passes the next cell's left edge. */
async function tunnelsCellsDoNotOverlap(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll(".tunnels-table tbody tr"));
    return rows.every((row) => {
      const cells = Array.from(row.querySelectorAll("td"));
      return cells.every((cell, i) => {
        if (i === cells.length - 1) return true;
        const rect = cell.getBoundingClientRect();
        const next = cells[i + 1]!.getBoundingClientRect();
        return rect.right <= next.left + 1;
      });
    });
  });
}

/** True when every visible tunnels-table header cell is at least `min` px wide. */
async function tunnelsHeaderWidthsAtLeast(page: Page, min: number): Promise<boolean> {
  return page.evaluate((minimum) => {
    const ths = Array.from(
      document.querySelectorAll<HTMLElement>(".tunnels-table thead th"),
    );
    return ths.length > 0 && ths.every((th) => th.offsetWidth >= minimum);
  }, min);
}

/** True when the tunnels table wrapper does not overflow horizontally. */
async function tunnelsTableFits(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const wrap = document.querySelector(".tunnels-table");
    return wrap !== null && wrap.scrollWidth <= wrap.clientWidth;
  });
}

async function deleteTunnelViaUi(page: Page, id: string): Promise<void> {
  await openTunnelMenu(page, id);
  await page.getByTestId(`tunnel-delete-${id}`).click();
  await page.locator(".modal").getByRole("button", { name: "Delete tunnel" }).click();
  await expect
    .poll(
      async () => {
        const tunnels = await page.evaluate(() => window.meridian.tunnels.list());
        return tunnels.some((t) => t.id === id);
      },
      { timeout: 20_000 },
    )
    .toBe(false);
}

test("networking journey against local sshd", async () => {
  test.setTimeout(420_000);
  const fixtureKey = findFixtureKey();
  expect(
    existsSync(fixtureKey),
    `fixture key exists at ${fixtureKey} (run bash scripts/test-sshd.sh start)`,
  ).toBe(true);
  const userData = mkdtempSync(join(tmpdir(), "meridian-networking-e2e-"));
  let app: ElectronApplication | null = null;
  let httpServer: HttpServer | null = null;

  // Test HTTP server on an ephemeral loopback port (the tunnel target).
  httpServer = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end(HTTP_BODY);
  });
  await new Promise<void>((resolve) => httpServer!.listen(0, "127.0.0.1", resolve));
  const httpAddress = httpServer.address();
  const httpPort =
    typeof httpAddress === "object" && httpAddress !== null ? httpAddress.port : 0;
  expect(httpPort).toBeGreaterThan(0);

  try {
    const launched = await launch(userData);
    app = launched.app;
    const page = launched.page;

    // ---- Import fixture key + add server, trusting the host key ----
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

    // ---- Tunnel form validation: port 0 + missing destination ----
    await gotoHash(page, "#/tunnels");
    await page.getByTestId("new-tunnel-button").click();
    await page.getByTestId("tunnel-form").waitFor({ state: "visible" });
    // With exactly one server it is preselected (no "Select a server…").
    await expect(page.getByTestId("tunnel-server-select")).toContainText(SERVER_NAME);
    await page.getByTestId("tunnel-name").fill("Invalid tunnel");
    await page.getByTestId("tunnel-local-port").fill("0");
    await page.getByTestId("tunnel-save").click();
    await expect(page.getByTestId("tunnel-form")).toContainText(
      "Local port must be a whole number between 1 and 65535",
      { timeout: 10_000 },
    );
    await expect(page.getByTestId("tunnel-form")).toContainText(
      "Destination host is required",
      { timeout: 10_000 },
    );
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByTestId("tunnel-form")).toHaveCount(0, {
      timeout: 10_000,
    });

    // ---- Create + start a local tunnel to the test HTTP server ----
    const localPort = await freePort();
    const tunnelId = await createTunnelViaForm(page, {
      name: "HTTP tunnel",
      localPort,
      remoteHost: "127.0.0.1",
      remotePort: httpPort,
    });
    await expect(page.getByTestId(`tunnel-row-${tunnelId}`)).toBeVisible({
      timeout: 20_000,
    });
    // Compact rows: under 70px tall and no horizontal table overflow,
    // at the default size and after resizing to 1000x700.
    await expect
      .poll(async () => tunnelRowHeight(page, tunnelId), { timeout: 10_000 })
      .toBeLessThan(70);
    await expect
      .poll(async () => tunnelsTableFits(page), { timeout: 10_000 })
      .toBe(true);
    // No clipped headers and no cell painting over its neighbour.
    await expect
      .poll(async () => tunnelsHeadersFit(page), { timeout: 10_000 })
      .toBe(true);
    await expect
      .poll(async () => tunnelsCellsDoNotOverlap(page), { timeout: 10_000 })
      .toBe(true);
    // The flexible Description column shows the full text, arrow included.
    const description = page.getByTestId(`tunnel-description-${tunnelId}`);
    await expect(description).toHaveText(
      `127.0.0.1:${localPort} → 127.0.0.1:${httpPort}`,
    );
    await expect
      .poll(
        async () => description.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        { timeout: 10_000 },
      )
      .toBe(true);
    await page.setViewportSize({ width: 1000, height: 700 });
    await expect
      .poll(async () => tunnelRowHeight(page, tunnelId), { timeout: 10_000 })
      .toBeLessThan(70);
    await expect
      .poll(async () => tunnelsTableFits(page), { timeout: 10_000 })
      .toBe(true);
    // No sliver columns at 1000x700: every visible header is >= 40px wide,
    // and headers still are not clipped.
    await expect
      .poll(async () => tunnelsHeaderWidthsAtLeast(page, 40), { timeout: 10_000 })
      .toBe(true);
    await expect
      .poll(async () => tunnelsHeadersFit(page), { timeout: 10_000 })
      .toBe(true);
    await page.setViewportSize({ width: 1520, height: 920 });
    await page.getByTestId(`tunnel-start-${tunnelId}`).click();
    await expect
      .poll(
        async () => {
          const tunnels = await page.evaluate(() => window.meridian.tunnels.list());
          return tunnels.find((t) => t.id === tunnelId)?.runtime.state;
        },
        { timeout: 30_000 },
      )
      .toBe("running");

    // Fetching through the tunnel returns the test server's body.
    await expect
      .poll(async () => fetchBody(localPort), { timeout: 15_000 })
      .toBe(HTTP_BODY);

    // The row shows non-zero traffic after the fetch.
    await expect
      .poll(
        async () => {
          const tunnels = await page.evaluate(() => window.meridian.tunnels.list());
          const t = tunnels.find((x) => x.id === tunnelId);
          return (t?.runtime.bytesIn ?? 0) + (t?.runtime.bytesOut ?? 0);
        },
        { timeout: 20_000 },
      )
      .toBeGreaterThan(0);
    await expect
      .poll(async () => page.getByTestId(`tunnel-bytes-${tunnelId}`).textContent(), {
        timeout: 20_000,
      })
      .not.toContain("↓ 0 B");

    // ---- Second tunnel on the same local port -> port-in-use error ----
    const conflictId = await createTunnelViaForm(page, {
      name: "Conflict tunnel",
      localPort,
      remoteHost: "127.0.0.1",
      remotePort: httpPort,
    });
    await page.getByTestId(`tunnel-start-${conflictId}`).click();
    await expect(page.getByTestId(`tunnel-error-${conflictId}`)).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByTestId(`tunnel-error-${conflictId}`)).toContainText(
      "already in use",
    );
    await deleteTunnelViaUi(page, conflictId);

    // ---- Stop the first tunnel -> fetching fails ----
    await page.getByTestId(`tunnel-stop-${tunnelId}`).click();
    await expect
      .poll(
        async () => {
          const tunnels = await page.evaluate(() => window.meridian.tunnels.list());
          return tunnels.find((t) => t.id === tunnelId)?.runtime.state;
        },
        { timeout: 20_000 },
      )
      .toBe("stopped");
    await expect
      .poll(
        async () => {
          try {
            await fetchBody(localPort);
            return "ok";
          } catch {
            return "failed";
          }
        },
        { timeout: 15_000 },
      )
      .toBe("failed");

    // ---- Duplicate (via the more menu), then delete the duplicate ----
    await openTunnelMenu(page, tunnelId);
    await page.getByTestId(`tunnel-duplicate-${tunnelId}`).click();
    const duplicateId = await tunnelIdByName(page, "HTTP tunnel copy");
    await expect(page.getByTestId(`tunnel-row-${duplicateId}`)).toBeVisible({
      timeout: 20_000,
    });
    await deleteTunnelViaUi(page, duplicateId);

    // ---- 0.0.0.0 warning + exposed badge (never started) ----
    const exposedPort = await freePort();
    await gotoHash(page, "#/tunnels");
    await page.getByTestId("new-tunnel-button").click();
    await page.getByTestId("tunnel-form").waitFor({ state: "visible" });
    await page.getByTestId("tunnel-name").fill("Exposed tunnel");
    await expect(page.getByTestId("tunnel-server-select")).toContainText(SERVER_NAME);
    await selectOption(page, "tunnel-bind-select", "0.0.0.0");
    await expect(page.getByTestId("tunnel-bind-warning")).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByTestId("tunnel-bind-warning")).toContainText(
      "reachable from your whole network",
    );
    await page.getByTestId("tunnel-local-port").fill(String(exposedPort));
    await page.getByTestId("tunnel-remote-host").fill("127.0.0.1");
    await page.getByTestId("tunnel-remote-port").fill(String(httpPort));
    await page.getByTestId("tunnel-save").click();
    await expect(page.getByTestId("tunnel-form")).toHaveCount(0, {
      timeout: 20_000,
    });
    const exposedId = await tunnelIdByName(page, "Exposed tunnel");
    await expect(page.getByTestId(`tunnel-exposed-${exposedId}`)).toBeVisible({
      timeout: 20_000,
    });
    await deleteTunnelViaUi(page, exposedId);
    await deleteTunnelViaUi(page, tunnelId);

    // ---- Discovery: public CIDR rejected inline, loopback scan finds sshd ----
    await gotoHash(page, "#/discovery");
    await page.getByTestId("discovery-cidr").waitFor({ state: "visible" });
    await page.getByTestId("discovery-cidr").fill("8.8.8.0/24");
    await expect(page.getByTestId("discovery-cidr")).toHaveAttribute(
      "aria-invalid",
      "true",
      { timeout: 10_000 },
    );
    await expect(page.locator(".page__body")).toContainText("private or loopback", {
      timeout: 10_000,
    });
    // Scan stays disabled while the CIDR is invalid.
    await expect(page.getByTestId("discovery-scan")).toBeDisabled({
      timeout: 10_000,
    });

    await page.getByTestId("discovery-cidr").fill("127.0.0.1/32");
    await page.getByTestId("discovery-port").fill("2222");
    await expect(page.getByTestId("discovery-scan")).toBeEnabled({
      timeout: 10_000,
    });
    await page.getByTestId("discovery-scan").click();
    const resultCell = page.getByTestId("discovery-result-127.0.0.1");
    await expect(resultCell).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(".page__body")).toContainText("SSH-", {
      timeout: 10_000,
    });
    await expect(page.getByTestId("discovery-known-127.0.0.1")).toBeVisible({
      timeout: 10_000,
    });
    await expect(page.getByTestId("discovery-known-127.0.0.1")).toContainText(
      "Already added",
    );

    // ---- Wake-on-LAN dialog: bad MAC validated, never submits a valid wake ----
    await page.getByTestId("wol-open-dialog").click();
    await page.getByTestId("wol-wake-form").waitFor({ state: "visible" });
    await page.getByTestId("wol-mac").fill("not-a-mac");
    await page.getByTestId("wol-wake-submit").click();
    await expect(page.getByTestId("wol-wake-form")).toContainText(
      "Expected a MAC address",
      { timeout: 10_000 },
    );
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByTestId("wol-wake-form")).toHaveCount(0, {
      timeout: 10_000,
    });

    // ---- Batch add: two lines -> two servers on the Servers page ----
    await gotoHash(page, "#/servers");
    await page.getByTestId("batch-add-button").click();
    await page.getByTestId("batch-add-dialog").waitFor({ state: "visible" });
    await page
      .getByTestId("batch-add-text")
      .fill(
        `Batch one,${currentUser()},127.0.0.1,29991\nBatch two,${currentUser()},127.0.0.1,29992`,
      );
    await expect(page.getByTestId("batch-add-preview")).toContainText("Batch one", {
      timeout: 10_000,
    });
    await page.getByTestId("batch-add-auth-type").locator("button").first().click();
    await page.getByRole("option", { name: "Key" }).click();
    await page.getByTestId("batch-add-key-select").locator("button").first().click();
    await page.getByRole("option", { name: new RegExp(KEY_NAME) }).click();
    await page.getByTestId("batch-add-submit").click();
    await expect(page.getByTestId("batch-add-results")).toContainText("Batch one", {
      timeout: 30_000,
    });
    await expect(page.getByTestId("batch-add-results")).toContainText("Batch two", {
      timeout: 10_000,
    });
    await page.getByRole("button", { name: "Done" }).click();
    await expect(page.getByTestId("batch-add-dialog")).toHaveCount(0, {
      timeout: 10_000,
    });

    await expect(page.locator(".page__body")).toContainText("Batch one", {
      timeout: 20_000,
    });
    await expect(page.locator(".page__body")).toContainText("Batch two", {
      timeout: 10_000,
    });

    // Clean up the batch-added servers (fixture server goes with userData).
    await page.evaluate(
      async (names) => {
        const servers = await window.meridian.servers.list();
        for (const s of servers.filter((x) => names.includes(x.name))) {
          await window.meridian.servers.remove(s.id);
        }
      },
      ["Batch one", "Batch two"],
    );
  } finally {
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    }
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});
