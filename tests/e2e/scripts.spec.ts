import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/**
 * Journey: import fixture key -> add a good server (trust host key) ->
 * duplicate it via the API as a second good profile and add a third
 * profile on a closed port (127.0.0.1:1) -> create a multi-line snippet
 * with a {{name}} placeholder -> run on the two good servers (placeholder
 * asked, then multi-server confirmation naming 2 servers) -> live output
 * ticks -> failing script (exit 3) -> closed-port connection error ->
 * cancel a sleep run -> re-run failed only -> history survives navigation
 * -> delete batch -> duplicate-name conflict -> delete snippet.
 *
 * Requires the local sshd fixture: `bash scripts/test-sshd.sh start`.
 * Never calls keys.install. Files are created only inside a fresh
 * mkdtemp userData dir under the OS temp dir.
 */

const TEST_MASTER_KEY = randomBytes(32).toString("base64");
const KEY_NAME = "scripts-fixture-key";
const SERVER1 = "Scripts server one";
const SERVER2 = "Scripts server two";
const SERVER3 = "Scripts server closed";
const SNIPPET_NAME = "Greet script";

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

async function editorText(page: Page, testId: string): Promise<string> {
  const value = await page.getByTestId(testId).locator(".cm-content").textContent();
  return (value ?? "").replace(/\s+/g, " ").trim();
}

async function expectEditorText(
  page: Page,
  testId: string,
  expected: string,
): Promise<void> {
  await expect
    .poll(async () => editorText(page, testId), { timeout: 15_000 })
    .toContain(expected);
}

async function discardIfGuarded(page: Page): Promise<void> {
  const discard = page
    .locator(".modal")
    .getByRole("button", { name: "Discard changes" });
  await discard.waitFor({ state: "visible", timeout: 8_000 }).catch(() => undefined);
  if (await discard.isVisible()) await discard.click();
}

async function fillCodeMirror(page: Page, testId: string, text: string): Promise<void> {
  const editor = page.getByTestId(testId).locator(".cm-content");
  await editor.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.insertText(text);
  await expect
    .poll(async () => {
      const value = await editor.textContent();
      return (value ?? "").replace(/\s+/g, " ").trim().length;
    })
    .toBeGreaterThan(0);
}

test("scripts journey against local sshd", async () => {
  test.setTimeout(600_000);
  const fixtureKey = findFixtureKey();
  expect(
    existsSync(fixtureKey),
    `fixture key exists at ${fixtureKey} (run bash scripts/test-sshd.sh start)`,
  ).toBe(true);
  const userData = mkdtempSync(join(tmpdir(), "meridian-scripts-e2e-"));
  let app: ElectronApplication | null = null;

  const latestBatch = async (
    page: Page,
  ): Promise<
    | {
        id: string;
        status: string;
        runs: {
          id: string;
          serverId: string;
          status: string;
          exitCode: number | null;
          error?: { message: string };
        }[];
      }
    | undefined
  > => {
    const batches = await page.evaluate(() => window.meridian.scripts.batches());
    return batches[0] as never;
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

    // ---- Add the first good server, trusting the host key ----
    await gotoHash(page, "#/servers");
    await page.getByTestId("add-server-button").click();
    await page.getByTestId("server-form").waitFor({ state: "visible" });
    await page.getByTestId("server-name").fill(SERVER1);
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

    // ---- Second good profile + closed-port profile via the API ----
    const ids = await page.evaluate(
      async (names: { first: string; second: string; third: string }) => {
        const snap = await window.meridian.app.bootstrap();
        const base = snap.servers.find((s) => s.name === names.first);
        if (!base) throw new Error("first server missing");
        const input = {
          name: names.second,
          host: base.host,
          port: base.port,
          username: base.username,
          authType: base.authType,
          keyId: base.keyId,
          groupIds: base.groupIds,
          tags: base.tags,
          notes: "",
          terminalType: base.terminalType,
          sftpDefaultDir: base.sftpDefaultDir,
          metricsEnabled: false,
          containersEnabled: false,
          containerRuntime: base.containerRuntime,
          agentForwarding: false,
          keepaliveSeconds: base.keepaliveSeconds,
          hiddenDisks: [],
        };
        const second = await window.meridian.servers.create(input);
        const third = await window.meridian.servers.create({
          ...input,
          name: names.third,
          port: 1,
        });
        return { first: base.id, second: second.id, third: third.id };
      },
      { first: SERVER1, second: SERVER2, third: SERVER3 },
    );
    expect(ids.second).toBeTruthy();
    expect(ids.third).toBeTruthy();

    // ---- Create the snippet (multi-line, placeholder) ----
    await gotoHash(page, "#/scripts");
    await page.getByTestId("new-snippet-button").click();
    await page.getByTestId("snippet-name").fill(SNIPPET_NAME);
    await page.getByTestId("snippet-description").fill("Greets by name");
    await page.getByTestId("snippet-tags").fill("ops, demo");
    await fillCodeMirror(
      page,
      "snippet-editor",
      "echo start\necho hello {{name}}\necho end",
    );
    await page.getByTestId("snippet-save").click();
    await expect(page.getByTestId("snippet-list")).toContainText(SNIPPET_NAME, {
      timeout: 20_000,
    });
    // Regression: after saving, the editor must still show the saved
    // command and the form must be clean (not empty + dirty).
    await expectEditorText(page, "snippet-editor", "echo hello {{name}}");
    await expectEditorText(page, "snippet-editor", "echo end");
    await expect(page.getByTestId("snippet-dirty")).toHaveCount(0, { timeout: 10_000 });

    // ---- Select the two good servers and run ----
    await page.getByTestId(`target-server-label-${ids.first}`).click();
    await page.getByTestId(`target-server-label-${ids.second}`).click();
    await expect(page.getByTestId("resolved-target-count")).toContainText(
      "2 servers resolved",
    );
    await page.getByTestId("snippet-run").click();

    // Placeholder asked first (values never stored).
    await page
      .getByTestId("placeholder-form")
      .waitFor({ state: "visible", timeout: 15_000 });
    await page.getByTestId("placeholder-input-name").fill("Ada");
    await page.getByTestId("placeholder-submit").click();

    // Multi-server confirmation names the count and shows script lines.
    await page
      .getByTestId("scripts-confirm-modal")
      .waitFor({ state: "visible", timeout: 15_000 });
    await expect(page.getByTestId("scripts-confirm-count")).toContainText("2 servers");
    await expect(page.getByTestId("scripts-confirm-script")).toContainText(
      "echo hello",
    );
    await page.getByTestId("scripts-confirm-run").click();

    // Both runs succeed and show substituted output.
    await expect
      .poll(
        async () => {
          const b = await latestBatch(page);
          return b?.runs.filter((r) => r.status === "succeeded").length ?? 0;
        },
        { timeout: 60_000 },
      )
      .toBe(2);
    const firstBatch = await latestBatch(page);
    expect(firstBatch?.runs).toHaveLength(2);
    await page.getByTestId("batch-view").waitFor({ state: "visible", timeout: 20_000 });
    await expect(page.getByTestId("script-output")).toContainText("hello Ada", {
      timeout: 30_000,
    });
    // Starting a run switched to Results; the progress label has text.
    await expect(page.getByTestId("batch-progress-label")).toContainText(
      "2 of 2 finished",
      {
        timeout: 15_000,
      },
    );
    // At 1000x700 the run list and output are visible without page scroll.
    await page.setViewportSize({ width: 1000, height: 700 });
    await expect(page.getByTestId("run-list")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("script-output")).toBeVisible({ timeout: 15_000 });
    const outputBox = await page.getByTestId("script-output").boundingBox();
    expect(outputBox).not.toBeNull();
    expect(outputBox!.y).toBeGreaterThanOrEqual(0);
    expect(outputBox!.y).toBeLessThan(700);
    await page.setViewportSize({ width: 1520, height: 920 });

    // ---- Live output: ticks appear before the run finishes ----
    await page.getByTestId("back-to-compose").click();
    await page.getByRole("tab", { name: /Quick command/ }).click();
    await fillCodeMirror(
      page,
      "quick-command",
      "for i in 1 2 3 4 5; do echo tick-$i; sleep 0.5; done",
    );
    await page.getByTestId("target-select-none").click();
    await page.getByTestId(`target-server-label-${ids.first}`).click();
    await expect(page.getByTestId("resolved-target-count")).toContainText(
      "1 server resolved",
    );
    await page.getByTestId("quick-run").click();
    // Early tick visible while still running.
    await expect
      .poll(
        async () => {
          const text = (await page.getByTestId("script-output").textContent()) ?? "";
          const b = await latestBatch(page);
          return text.includes("tick-1") && b?.status === "running";
        },
        { timeout: 20_000 },
      )
      .toBe(true);
    await expect
      .poll(async () => (await latestBatch(page))?.runs[0]?.status, { timeout: 30_000 })
      .toBe("succeeded");
    await expect(page.getByTestId("script-output")).toContainText("tick-5", {
      timeout: 20_000,
    });

    // ---- Failing script: exit 3 ----
    await page.getByTestId("back-to-compose").click();
    await fillCodeMirror(page, "quick-command", "echo before-fail\nexit 3");
    await page.getByTestId("quick-run").click();
    await expect
      .poll(async () => (await latestBatch(page))?.runs[0]?.status, { timeout: 30_000 })
      .toBe("failed");
    const failBatch = await latestBatch(page);
    const failRunId = failBatch!.runs[0]!.id;
    await expect(page.getByTestId(`run-exit-${failRunId}`)).toContainText("exit 3");
    await expect(page.getByTestId(`run-row-${failRunId}`)).toHaveAttribute(
      "data-status",
      "failed",
    );

    // ---- Re-run failed only (from that batch) ----
    await page.getByTestId("batch-rerun-failed").click();
    await expect
      .poll(
        async () => {
          const b = await latestBatch(page);
          return b && b.id !== failBatch!.id && b.runs[0]?.status === "failed"
            ? b.id
            : null;
        },
        { timeout: 30_000 },
      )
      .toBeTruthy();

    // ---- Closed-port server: connection error, other succeeds ----
    await page.getByTestId("back-to-compose").click();
    await fillCodeMirror(page, "quick-command", "echo hi");
    await page.getByTestId("target-select-none").click();
    await page.getByTestId(`target-server-label-${ids.first}`).click();
    await page.getByTestId(`target-server-label-${ids.third}`).click();
    await page.getByTestId("quick-run").click();
    await page
      .getByTestId("scripts-confirm-modal")
      .waitFor({ state: "visible", timeout: 15_000 });
    await expect(page.getByTestId("scripts-confirm-count")).toContainText("2 servers");
    await page.getByTestId("scripts-confirm-run").click();
    await expect
      .poll(
        async () => {
          const b = await latestBatch(page);
          if (!b) return false;
          const closed = b.runs.find((r) => r.serverId === ids.third);
          const good = b.runs.find((r) => r.serverId === ids.first);
          return (
            closed?.status === "failed" &&
            Boolean(closed.error?.message) &&
            good?.status === "succeeded"
          );
        },
        { timeout: 60_000 },
      )
      .toBe(true);
    const closedBatch = await latestBatch(page);
    const closedRun = closedBatch!.runs.find((r) => r.serverId === ids.third)!;
    await expect(page.getByTestId(`run-error-${closedRun.id}`)).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByTestId(`run-error-${closedRun.id}`)).not.toBeEmpty();

    // ---- Cancel a sleep run ----
    await page.getByTestId("back-to-compose").click();
    await fillCodeMirror(page, "quick-command", "sleep 600");
    await page.getByTestId("target-select-none").click();
    await page.getByTestId(`target-server-label-${ids.first}`).click();
    await page.getByTestId("quick-run").click();
    await expect
      .poll(async () => (await latestBatch(page))?.runs[0]?.status, { timeout: 30_000 })
      .toBe("running");
    const sleepBatch = await latestBatch(page);
    const sleepRunId = sleepBatch!.runs[0]!.id;
    await page.getByTestId(`run-cancel-${sleepRunId}`).click();
    await expect
      .poll(async () => (await latestBatch(page))?.runs[0]?.status, { timeout: 60_000 })
      .toBe("cancelled");

    // ---- History survives navigation ----
    await gotoHash(page, "#/overview");
    await expect(page.getByTestId("overview-scripts-card")).toContainText("succeeded", {
      timeout: 20_000,
    });
    await gotoHash(page, "#/scripts");
    // The placeholder run is recorded under its (substituted) command's
    // first line; see the backend note about snippet labelling on runs.
    await expect(page.getByTestId("history-list")).toContainText("echo start", {
      timeout: 20_000,
    });
    const historyCount = await page.evaluate(() =>
      window.meridian.scripts.batches().then((b) => b.length),
    );
    expect(historyCount).toBeGreaterThanOrEqual(5);

    // ---- Delete a batch ----
    const toDelete = await latestBatch(page);
    await page.getByTestId(`history-item-${toDelete!.id}`).click();
    await page.getByTestId("batch-delete").click();
    await page.locator(".modal").getByRole("button", { name: "Delete batch" }).click();
    await expect
      .poll(
        async () => {
          const batches = await page.evaluate(() => window.meridian.scripts.batches());
          return batches.some((b) => b.id === toDelete!.id);
        },
        { timeout: 20_000 },
      )
      .toBe(false);

    // ---- Duplicate-name save shows the conflict ----
    await page.getByTestId("new-snippet-button").click();
    await page.getByTestId("snippet-name").fill(SNIPPET_NAME);
    await fillCodeMirror(page, "snippet-editor", "echo duplicate");
    await page.getByTestId("snippet-save").click();
    await expect(page.getByTestId("snippet-conflict")).toContainText("already exists", {
      timeout: 20_000,
    });

    // ---- Editor persistence (regression: empty editor after save) ----
    // Selecting another snippet and coming back must restore each command.
    const originalId = await page.evaluate(async (name: string) => {
      const snippets = await window.meridian.scripts.listSnippets();
      return snippets.find((s) => s.name === name)?.id ?? null;
    }, SNIPPET_NAME);
    expect(originalId).toBeTruthy();
    const secondId = await page.evaluate(async () => {
      const saved = await window.meridian.scripts.saveSnippet({
        name: "Second script",
        command: "echo second\necho more",
        description: "",
        tags: [],
      });
      return saved.id;
    });
    await page.getByTestId(`snippet-item-${secondId}`).click();
    await discardIfGuarded(page);
    await expectEditorText(page, "snippet-editor", "echo second");
    await page.getByTestId(`snippet-item-${originalId}`).click();
    await expectEditorText(page, "snippet-editor", "echo hello {{name}}");
    await expect(page.getByTestId("snippet-dirty")).toHaveCount(0, { timeout: 10_000 });
    // Duplicate keeps the command in the editor under the copy name.
    await page.getByTestId("snippet-duplicate").click();
    await expectEditorText(page, "snippet-editor", "echo hello {{name}}");
    await expect(page.getByTestId("snippet-name")).toHaveValue(`${SNIPPET_NAME} copy`);
    // Navigating away and back, then re-selecting, restores the command clean.
    await gotoHash(page, "#/overview");
    await gotoHash(page, "#/scripts");
    await page.getByTestId(`snippet-item-${originalId}`).click();
    await expectEditorText(page, "snippet-editor", "echo hello {{name}}");
    await expect(page.getByTestId("snippet-dirty")).toHaveCount(0, { timeout: 10_000 });

    // ---- Delete the snippet ----
    const snippetId = await page.evaluate(async (name: string) => {
      const snippets = await window.meridian.scripts.listSnippets();
      return snippets.find((s) => s.name === name)?.id ?? null;
    }, SNIPPET_NAME);
    expect(snippetId).toBeTruthy();
    await page.getByTestId(`snippet-item-${snippetId}`).click();
    // The unsaved duplicate draft triggers the discard guard.
    const discard = page
      .locator(".modal")
      .getByRole("button", { name: "Discard changes" });
    await discard.waitFor({ state: "visible", timeout: 8_000 }).catch(() => undefined);
    if (await discard.isVisible()) await discard.click();
    await page.getByTestId("snippet-delete").click();
    await page
      .locator(".modal")
      .getByRole("button", { name: "Delete snippet" })
      .click();
    await expect
      .poll(
        async () => {
          const snippets = await page.evaluate(() =>
            window.meridian.scripts.listSnippets(),
          );
          return snippets.map((s) => s.name);
        },
        { timeout: 20_000 },
      )
      .toEqual(["Second script"]);
    // Clean up the second snippet created for the persistence checks.
    await page.getByTestId(`snippet-item-${secondId}`).click();
    await page.getByTestId("snippet-delete").click();
    await page
      .locator(".modal")
      .getByRole("button", { name: "Delete snippet" })
      .click();
    await expect
      .poll(
        async () => {
          const snippets = await page.evaluate(() =>
            window.meridian.scripts.listSnippets(),
          );
          return snippets.length;
        },
        { timeout: 20_000 },
      )
      .toBe(0);
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
  }
});
