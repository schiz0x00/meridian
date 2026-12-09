import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { connect, createServer as createNetServer } from "node:net";
import type { Server as NetServer, Socket } from "node:net";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Journey (T10e): Settings → Network proxy profiles against the local sshd
 * through a loopback SOCKS5 server started by this test.
 * create + staged test → server using the proxy (± test + online) → stop
 * proxy and see the specific error → delete-in-use message → Assistant
 * settings section opens the provider manager.
 * Requires `bash scripts/test-sshd.sh start`. Never calls keys.install.
 */

const TEST_MASTER_KEY = randomBytes(32).toString("base64");
const KEY_NAME = "proxies-fixture-key";
const PROXY_NAME = "Loopback SOCKS";
const SERVER_NAME = "Via proxy srv";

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
      .sort();
    if (legacy[0]) return legacy[0];
  } catch {
    // fall through
  }
  return candidates[0]!;
}

/** Minimal no-auth SOCKS5 CONNECT server on loopback. */
function startSocks5(): {
  server: NetServer;
  port: () => number;
  stop(): Promise<void>;
} {
  const sockets = new Set<Socket>();
  const server: NetServer = createNetServer((socket: Socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.once("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    let greeted = false;
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!greeted) {
        if (buffer.length < 2) return;
        const nmethods = buffer[1]!;
        if (buffer.length < 2 + nmethods) return;
        buffer = buffer.subarray(2 + nmethods);
        greeted = true;
        socket.write(Buffer.from([0x05, 0x00]));
        return;
      }
      if (buffer.length < 4) return;
      const atyp = buffer[3]!;
      let host: string;
      let offset = 4;
      if (atyp === 0x01) {
        if (buffer.length < offset + 4 + 2) return;
        host = [...buffer.subarray(offset, offset + 4)].join(".");
        offset += 4;
      } else if (atyp === 0x03) {
        if (buffer.length < offset + 1) return;
        const len = buffer[offset]!;
        if (buffer.length < offset + 1 + len + 2) return;
        host = buffer.toString("utf8", offset + 1, offset + 1 + len);
        offset += 1 + len;
      } else {
        socket.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
        socket.destroy();
        return;
      }
      const port = buffer.readUInt16BE(offset);
      greeted = true; // stay in "request done" state: pipe() forwards payload
      buffer = Buffer.alloc(0);
      socket.removeAllListeners("data");
      socket.pause(); // pipe() resumes once the upstream is connected
      const upstream = connect({ host, port });
      upstream.once("error", () => {
        socket.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
        socket.destroy();
      });
      upstream.once("connect", () => {
        socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
    });
  });
  return {
    server,
    port: () => {
      const address = server.address();
      return typeof address === "object" && address !== null ? address.port : 0;
    },
    stop: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function launch(
  userData: string,
): Promise<{ app: ElectronApplication; page: Page }> {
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
  await page.setViewportSize({ width: 1440, height: 900 }).catch(() => undefined);
  return { app, page };
}

async function gotoHash(page: Page, hash: string): Promise<void> {
  await page.evaluate((h) => {
    window.location.hash = h;
  }, hash);
}

test("proxy profiles journey against local sshd", async () => {
  test.setTimeout(420_000);
  const fixtureKey = findFixtureKey();
  expect(
    existsSync(fixtureKey),
    `fixture key exists at ${fixtureKey} (run bash scripts/test-sshd.sh start)`,
  ).toBe(true);
  const userData = mkdtempSync(join(tmpdir(), "meridian-proxies-e2e-"));
  const socks = startSocks5();
  await new Promise<void>((resolve) => socks.server.listen(0, "127.0.0.1", resolve));
  const socksPort = socks.port();
  expect(socksPort).toBeGreaterThan(0);
  let app: ElectronApplication | null = null;

  const proxyIdByName = async (page: Page): Promise<string> => {
    const list = await page.evaluate(() => window.meridian.proxies.list());
    const found = list.find((p) => p.name === PROXY_NAME);
    expect(found, `proxy ${PROXY_NAME}`).toBeTruthy();
    return found!.id;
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

    // ---- Settings → Network: empty state, create profile ----
    await gotoHash(page, "#/settings/network");
    await expect(page.getByTestId("proxy-add-button")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator(".page__body")).toContainText("SOCKS5 server", {
      timeout: 10_000,
    });
    await page.getByTestId("proxy-add-button").click();
    await page.getByTestId("proxy-form").waitFor({ state: "visible" });
    await page.getByTestId("proxy-name").fill(PROXY_NAME);
    await page.getByTestId("proxy-host").fill("127.0.0.1");
    await page.getByTestId("proxy-port").fill(String(socksPort));
    await page.getByTestId("proxy-save").click();
    await expect(page.getByTestId("proxy-form")).toHaveCount(0, { timeout: 20_000 });
    await expect(page.getByTestId("proxy-list")).toContainText(PROXY_NAME, {
      timeout: 20_000,
    });
    await expect(page.getByTestId("proxy-list")).toContainText(
      `127.0.0.1:${socksPort}`,
    );
    await expect(page.getByTestId("proxy-list")).toContainText("Used by 0 servers");
    const proxyId = await proxyIdByName(page);
    await expect(page.getByTestId(`proxy-used-by-${proxyId}`)).toContainText(
      "Used by 0 servers",
    );

    // ---- Staged test success against the sshd ----
    await page.getByTestId(`proxy-test-${proxyId}`).click();
    await page.getByTestId("proxy-test-dialog").waitFor({ state: "visible" });
    await page.getByTestId("proxy-test-target-host").fill("127.0.0.1");
    await page.getByTestId("proxy-test-target-port").fill("2222");
    await page.getByTestId("proxy-test-run").click();
    await expect(page.getByTestId("proxy-test-result")).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByTestId("proxy-test-result")).toContainText("succeeded");
    await expect(page.getByTestId("proxy-test-stage-tcp")).toContainText("ok");
    await expect(page.getByTestId("proxy-test-stage-greeting")).toContainText("ok");
    await expect(page.getByTestId("proxy-test-stage-connect")).toContainText("ok");
    await page.getByTestId("proxy-test-close").click();
    await expect(page.getByTestId("proxy-test-dialog")).toHaveCount(0, {
      timeout: 10_000,
    });

    // ---- Create a server that uses the proxy; test through it ----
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

    // Advanced: open the section and pick the proxy.
    await page.getByText("Advanced", { exact: true }).click();
    await page.getByTestId("server-proxy-select").waitFor({ state: "visible" });
    await page.getByTestId("server-proxy-select").locator("button").first().click();
    await page.getByRole("option", { name: new RegExp(PROXY_NAME) }).click();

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

    // The server carries proxyId and comes online through the proxy.
    await expect
      .poll(
        async () => {
          const servers = await page.evaluate(() => window.meridian.servers.list());
          return servers.find((s) => s.name === SERVER_NAME)?.proxyId ?? null;
        },
        { timeout: 20_000 },
      )
      .toBe(proxyId);
    await expect
      .poll(
        async () => {
          const snaps = await page.evaluate(() => window.meridian.metrics.snapshot());
          return snaps.find((s) => s.status === "online")?.status ?? null;
        },
        { timeout: 45_000 },
      )
      .toBe("online");
    await expect(page.locator(".page__body")).toContainText(SERVER_NAME);

    // ---- Stop the proxy: a new test shows the specific error ----
    await socks.stop();
    await gotoHash(page, "#/settings/network");
    await page.getByTestId(`proxy-test-${proxyId}`).click();
    await page.getByTestId("proxy-test-dialog").waitFor({ state: "visible" });
    // Defaults to the first server using the proxy (127.0.0.1:2222).
    await page.getByTestId("proxy-test-run").click();
    await expect(page.getByTestId("proxy-test-result")).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByTestId("proxy-test-result")).toContainText(
      "No route to proxy",
    );
    await expect(page.getByTestId("proxy-test-stage-tcp")).toContainText("failed");
    await page.getByTestId("proxy-test-close").click();
    await expect(page.getByTestId("proxy-test-dialog")).toHaveCount(0, {
      timeout: 10_000,
    });

    // ---- Delete while in use: in-use message naming the server ----
    await page.getByTestId(`proxy-delete-${proxyId}`).click();
    await page.getByTestId("proxy-delete-dialog").waitFor({ state: "visible" });
    await page.getByTestId("proxy-delete-confirm").click();
    await expect(page.getByTestId("proxy-delete-in-use")).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByTestId("proxy-delete-in-use")).toContainText(SERVER_NAME);
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByTestId("proxy-delete-dialog")).toHaveCount(0, {
      timeout: 10_000,
    });

    // ---- Assistant settings section opens the provider manager ----
    await gotoHash(page, "#/settings/assistant");
    await expect(page.getByTestId("settings-providers-button")).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByTestId("assistant-privacy-note")).toContainText(
      "Nothing is sent to the provider until you send a message",
    );
    await page.getByTestId("settings-providers-button").click();
    await expect(page.getByTestId("provider-manager")).toBeVisible({ timeout: 20_000 });
    await page.keyboard.press("Escape");
  } finally {
    await socks.stop().catch(() => undefined);
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});
