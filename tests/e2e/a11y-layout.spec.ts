import { test, expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  addLocalServer,
  closeApp,
  currentUser,
  gotoHash,
  launchApp,
  waitForOnline,
} from "./helpers/app";
import { auditPageInBrowser } from "./helpers/audit";
import type { AuditViolation } from "./helpers/audit";

/**
 * Accessibility + responsive layout audit (T11b M1/M4).
 *
 * One launch with the local sshd server added; every route is audited at
 * 960x640, 1200x800 and 1440x900 in both themes. All violations are
 * collected into one report (attached to the test and written to
 * test-results/a11y-report.txt); the test fails if any remain.
 *
 * Also covers: real Tab-focus visibility, focus behaviour of the command
 * palette / modal / Select listbox / a row menu (once per theme),
 * reduced-motion, and empty/error states with no servers (a) and with
 * only an unreachable server (b).
 */

const SIZES = [
  { width: 960, height: 640 },
  { width: 1200, height: 800 },
  { width: 1440, height: 900 },
] as const;

const THEMES = ["dark", "light"] as const;

const SETTINGS_SECTIONS = [
  "appearance",
  "monitoring",
  "terminal",
  "security",
  "notifications",
  "network",
  "assistant",
  "data",
  "logs",
  "about",
] as const;

function routesFor(serverId: string): { name: string; hash: string }[] {
  return [
    { name: "overview", hash: "#/overview" },
    { name: "servers", hash: "#/servers" },
    { name: "server-detail", hash: `#/servers/${serverId}` },
    { name: "alerts", hash: "#/alerts" },
    { name: "terminal", hash: "#/terminal" },
    { name: "files", hash: "#/files" },
    { name: "containers", hash: "#/containers" },
    { name: "processes", hash: "#/processes" },
    { name: "scripts", hash: "#/scripts" },
    { name: "tunnels", hash: "#/tunnels" },
    { name: "discovery", hash: "#/discovery" },
    { name: "assistant", hash: "#/assistant" },
    { name: "keys", hash: "#/keys" },
    { name: "settings", hash: "#/settings" },
    ...SETTINGS_SECTIONS.map((s) => ({
      name: `settings-${s}`,
      hash: `#/settings/${s}`,
    })),
    { name: "logs", hash: "#/logs" },
  ];
}

function summarize(violations: string[]): string {
  const byRule = new Map<string, number>();
  for (const v of violations) {
    const rule = v.split("]")[0]?.replace("[", "") ?? "unknown";
    byRule.set(rule, (byRule.get(rule) ?? 0) + 1);
  }
  const lines = [...byRule.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([rule, n]) => `  ${rule}: ${n}`);
  return [
    `violations: ${violations.length}`,
    "by rule:",
    ...lines,
    "",
    ...violations.slice(0, 400),
    violations.length > 400 ? `... and ${violations.length - 400} more` : "",
  ].join("\n");
}

/**
 * Routes exempt from the content-width rule (T11b R1). Keep this list as
 * short as possible; every entry needs a justification. Currently empty:
 * every audited route has a full-width main content column.
 */
const CONTENT_WIDTH_EXEMPT_ROUTES = new Set<string>([
  // (none)
]);

async function runAudit(
  page: Page,
  ctx: string,
  out: string[],
  routeName?: string,
): Promise<void> {
  const violations: AuditViolation[] = await page.evaluate(auditPageInBrowser, {
    routeName,
    contentWidthExempt: routeName ? CONTENT_WIDTH_EXEMPT_ROUTES.has(routeName) : false,
  });
  for (const v of violations) out.push(`[${v.rule}] ${ctx} :: ${v.message}`);
}

/** Press Tab 12 times from the page start; each stop needs a visible indicator. */
async function tabFocusCheck(page: Page, ctx: string, out: string[]): Promise<void> {
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur?.();
  });
  let previous = "";
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press("Tab");
    await page.waitForTimeout(30);
    const info = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (!el || el === document.body) return null;
      // Switch/Checkbox inputs are visually hidden; the ring is drawn on
      // the following track/box sibling instead.
      let ringEl: HTMLElement = el;
      const sib = el.nextElementSibling as HTMLElement | null;
      if (
        (el.classList.contains("switch__input") ||
          el.classList.contains("checkbox__input")) &&
        sib
      ) {
        ringEl = sib;
      }
      const ringCs = getComputedStyle(ringEl);
      const rect = el.getBoundingClientRect();
      const ringRect = ringEl.getBoundingClientRect();
      return {
        key: `${el.tagName}#${el.id}[data-testid=${el.getAttribute("data-testid") ?? ""}]`,
        outlineWidth: parseFloat(ringCs.outlineWidth),
        outlineStyle: ringCs.outlineStyle,
        boxShadow: ringCs.boxShadow,
        inViewport:
          ringRect.width >= 1 &&
          ringRect.bottom > 0 &&
          ringRect.top < window.innerHeight &&
          ringRect.right > 0 &&
          ringRect.left < window.innerWidth,
        rectW: rect.width,
        ringW: ringRect.width,
      };
    });
    if (!info) continue;
    if (info.key === previous) continue;
    previous = info.key;
    const outlineOk =
      info.outlineWidth > 0 &&
      info.outlineStyle !== "none" &&
      info.outlineStyle !== "hidden";
    const shadowOk = info.boxShadow.trim() !== "none" && info.boxShadow.trim() !== "";
    if (!outlineOk && !shadowOk) {
      out.push(
        `[focus-indicator] ${ctx} :: tab stop ${i + 1} ${info.key} has no visible focus indicator (outline ${info.outlineWidth}px/${info.outlineStyle}, shadow ${info.boxShadow})`,
      );
    }
    if (!info.inViewport && info.ringW >= 2) {
      out.push(
        `[focus-indicator] ${ctx} :: tab stop ${i + 1} ${info.key} is outside the viewport`,
      );
    }
  }
}

async function activeInside(page: Page, selector: string): Promise<boolean> {
  return page.evaluate((sel) => {
    const container = document.querySelector(sel);
    const active = document.activeElement;
    return Boolean(
      container && active && (container === active || container.contains(active)),
    );
  }, selector);
}

async function focusedTestId(page: Page): Promise<string> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    return el?.getAttribute("data-testid") ?? el?.id ?? el?.tagName ?? "";
  });
}

/* ------------------------------------------------------------------ */
/* Main audit                                                          */
/* ------------------------------------------------------------------ */

test("a11y + layout audit: every route x size x theme", async () => {
  test.setTimeout(1_200_000);
  const { app, page, userData } = await launchApp();
  const collected: string[] = [];
  try {
    const serverId = await addLocalServer(page);
    await waitForOnline(page, serverId).catch(() => undefined);
    const routes = routesFor(serverId);

    for (const theme of THEMES) {
      await page.evaluate((t) => window.meridian.settings.update({ theme: t }), theme);
      await expect
        .poll(() => page.evaluate(() => document.documentElement.dataset.theme))
        .toBe(theme);

      for (const size of SIZES) {
        await page.setViewportSize({ width: size.width, height: size.height });
        for (const route of routes) {
          const ctx = `${route.name} ${size.width}x${size.height} ${theme}`;
          await gotoHash(page, route.hash);
          // settle: route mounted, no splash-only frame
          await page.waitForTimeout(350);
          const auditCtx = ctx;
          await runAudit(page, auditCtx, collected, route.name);
          if (size.width === 1440 && theme === "dark") {
            await tabFocusCheck(page, ctx, collected);
          }
          // back to top for the next route's audit stability
          await page.evaluate(() => window.scrollTo(0, 0));
        }
      }

      /* ---- layer focus checks, once per theme (1440x900) ---- */
      await page.setViewportSize({ width: 1440, height: 900 });
      const layerCtx = `layers 1440x900 ${theme}`;

      // Command palette
      await gotoHash(page, "#/overview");
      await page.waitForTimeout(300);
      await page.evaluate(() => {
        (
          document.querySelector('[data-testid="nav-servers"]') as HTMLElement | null
        )?.focus();
      });
      await page.keyboard.press(process.platform === "darwin" ? "Meta+k" : "Control+k");
      const palette = page.getByRole("dialog", { name: "Command palette" });
      await palette
        .waitFor({ state: "visible", timeout: 10_000 })
        .catch(() => undefined);
      if ((await palette.count()) === 0) {
        collected.push(`[layer-focus] ${layerCtx} :: command palette did not open`);
      } else {
        if (!(await activeInside(page, '.palette[role="dialog"]'))) {
          collected.push(
            `[layer-focus] ${layerCtx} :: command palette did not receive focus`,
          );
        }
        await page.keyboard.press("Escape");
        await page.waitForTimeout(300);
        if ((await palette.count()) !== 0) {
          collected.push(
            `[layer-focus] ${layerCtx} :: command palette Escape did not close`,
          );
          await page.keyboard.press("Escape");
        } else if ((await focusedTestId(page)) !== "nav-servers") {
          collected.push(
            `[layer-focus] ${layerCtx} :: command palette focus not restored to opener (got ${await focusedTestId(page)})`,
          );
        }
      }

      // Add-server modal: focus inside, Tab trap, Escape, restore.
      await gotoHash(page, "#/servers");
      await page.waitForTimeout(300);
      const addBtn = page.getByTestId("add-server-button");
      await addBtn.focus();
      await addBtn.click();
      const modal = page.getByRole("dialog").first();
      await modal.waitFor({ state: "visible", timeout: 10_000 }).catch(() => undefined);
      if (
        (await modal.count()) === 0 ||
        !(await modal.isVisible().catch(() => false))
      ) {
        collected.push(`[layer-focus] ${layerCtx} :: add-server modal did not open`);
      } else {
        if (!(await activeInside(page, '[role="dialog"]'))) {
          collected.push(`[layer-focus] ${layerCtx} :: modal did not receive focus`);
        }
        let escaped = false;
        for (let i = 0; i < 10; i++) {
          await page.keyboard.press("Tab");
          await page.waitForTimeout(20);
          if (!(await activeInside(page, '[role="dialog"]'))) {
            escaped = true;
            break;
          }
        }
        if (escaped) {
          collected.push(
            `[layer-focus] ${layerCtx} :: Tab escaped the modal (focus trap)`,
          );
        }
        await page.keyboard.press("Escape");
        await page.waitForTimeout(300);
        if (await page.getByTestId("server-form").count()) {
          collected.push(`[layer-focus] ${layerCtx} :: modal Escape did not close`);
          await page.keyboard.press("Escape");
          await page.waitForTimeout(200);
        }
        if ((await focusedTestId(page)) !== "add-server-button") {
          collected.push(
            `[layer-focus] ${layerCtx} :: modal focus not restored to opener (got ${await focusedTestId(page)})`,
          );
        }
      }

      // Select listbox: focus inside popover, Escape closes, focus back to trigger.
      await gotoHash(page, "#/settings/appearance");
      await page.waitForTimeout(300);
      const trigger = page.locator(".select__trigger").first();
      await trigger.focus();
      const triggerId = await trigger.getAttribute("id");
      await trigger.click();
      await page.waitForTimeout(200);
      const listboxOpen = await page.locator('[role="listbox"]').count();
      if (listboxOpen === 0) {
        collected.push(`[layer-focus] ${layerCtx} :: select listbox did not open`);
      } else {
        const inside = await page.evaluate(() => {
          const pop = document.querySelector(".select__popover");
          const active = document.activeElement;
          return Boolean(pop && active && pop.contains(active));
        });
        if (!inside) {
          collected.push(
            `[layer-focus] ${layerCtx} :: select listbox did not receive focus`,
          );
        }
        await page.keyboard.press("Escape");
        await page.waitForTimeout(200);
        if (await page.locator('[role="listbox"]').count()) {
          collected.push(`[layer-focus] ${layerCtx} :: select Escape did not close`);
          await page.keyboard.press("Escape");
        } else {
          const backId = await page.evaluate(() => document.activeElement?.id ?? "");
          if (triggerId && backId !== triggerId) {
            collected.push(
              `[layer-focus] ${layerCtx} :: select focus not restored to trigger (got ${backId}, want ${triggerId})`,
            );
          }
        }
      }

      // Row menu (process signal menu): focus inside, Escape, restore.
      await gotoHash(page, `#/processes/${serverId}`);
      await page.waitForTimeout(500);
      const rowTrigger = page.locator('[data-testid^="process-actions-"]').first();
      const rowAvailable = await rowTrigger
        .waitFor({ state: "visible", timeout: 15_000 })
        .then(() => true)
        .catch(() => false);
      if (!rowAvailable) {
        collected.push(
          `[layer-focus] ${layerCtx} :: process row menu trigger unavailable`,
        );
      } else {
        await rowTrigger.focus();
        await rowTrigger.click();
        await page.waitForTimeout(250);
        const menuInside = await page.evaluate(() => {
          const menu = document.querySelector('[role="menu"]');
          const active = document.activeElement;
          return Boolean(menu && active && (menu === active || menu.contains(active)));
        });
        if (!menuInside) {
          collected.push(`[layer-focus] ${layerCtx} :: row menu did not receive focus`);
        }
        const triggerTestId = await rowTrigger.getAttribute("data-testid");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(250);
        if (await page.locator('[role="menu"]').count()) {
          collected.push(`[layer-focus] ${layerCtx} :: row menu Escape did not close`);
        } else if (triggerTestId && (await focusedTestId(page)) !== triggerTestId) {
          collected.push(
            `[layer-focus] ${layerCtx} :: row menu focus not restored to trigger (got ${await focusedTestId(page)}, want ${triggerTestId})`,
          );
        }
      }
    }

    /* ---- first server card visible at 1000x700 (T11b R1) ---- */
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.evaluate(() => window.meridian.settings.update({ theme: "dark" }));
    await gotoHash(page, "#/overview");
    const firstCard = page.locator('[data-testid^="server-card-"]').first();
    const cardVisible = await firstCard
      .waitFor({ state: "visible", timeout: 30_000 })
      .then(() => true)
      .catch(() => false);
    if (!cardVisible) {
      collected.push(
        "[first-card] overview 1000x700 dark :: first server card never became visible",
      );
    } else {
      const vis = await page.evaluate(() => {
        const el = document.querySelector('[data-testid^="server-card-"]');
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          top: r.top,
          bottom: r.bottom,
          visiblePx: Math.min(r.bottom, window.innerHeight) - Math.max(r.top, 0),
        };
      });
      if (!vis || vis.visiblePx < 120) {
        collected.push(
          `[first-card] overview 1000x700 dark :: first server card shows ${vis ? Math.round(vis.visiblePx) : 0}px (< 120px), top=${vis ? Math.round(vis.top) : "?"}`,
        );
      }
    }

    /* ---- reduced motion ---- */
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.evaluate(() => window.meridian.settings.update({ theme: "dark" }));
    await page.evaluate(() => window.meridian.settings.update({ reduceMotion: true }));
    await expect
      .poll(() => page.evaluate(() => document.documentElement.dataset.reduceMotion))
      .toBe("true");
    await gotoHash(page, "#/overview");
    await page.waitForTimeout(400);
    const rmViolations: AuditViolation[] = await page.evaluate(auditPageInBrowser, {
      expectReducedMotion: true,
    });
    for (const v of rmViolations.filter((x) => x.rule === "reduced-motion")) {
      collected.push(`[${v.rule}] reduced-motion dark :: ${v.message}`);
    }
    await page.evaluate(() => window.meridian.settings.update({ reduceMotion: false }));

    const report = summarize(collected);
    console.log(`\n=== A11Y REPORT ===\n${report}\n`);
    try {
      await test.info().attach("a11y-report", {
        body: Buffer.from(report, "utf8"),
        contentType: "text/plain",
      });
      if (!existsSync("test-results")) mkdirSync("test-results", { recursive: true });
      writeFileSync(join("test-results", "a11y-report.txt"), report);
    } catch {
      // attaching is best-effort; the expect below still reports
    }
    expect(collected, report).toEqual([]);
  } finally {
    await closeApp(app, userData);
  }
});

/* ------------------------------------------------------------------ */
/* M4: empty / error states                                            */
/* ------------------------------------------------------------------ */

async function assertPagesResolve(
  page: Page,
  routes: { name: string; hash: string }[],
  label: string,
  out: string[],
): Promise<void> {
  for (const route of routes) {
    await gotoHash(page, route.hash);
    const deadline = Date.now() + 15_000;
    let state = {
      marker: false,
      data: false,
      textLen: 0,
      busy: false,
      purposeful: false,
    };
    while (Date.now() < deadline) {
      state = await page.evaluate(() => {
        const main = document.querySelector(".app-content");
        if (!main)
          return {
            marker: false,
            data: false,
            textLen: 0,
            busy: false,
            purposeful: false,
          };
        const marker = Boolean(
          main.querySelector(
            '[data-testid$="-empty"],[data-testid$="-error"],[data-testid$="-unavailable"],[data-testid$="-loading"]',
          ),
        );
        const data = Boolean(
          main.querySelector(
            "table, form, ul, ol, canvas, [data-testid*='-table'], [data-testid*='-card']",
          ),
        );
        const textLen = (main.textContent ?? "").trim().length;
        const busy = Boolean(main.querySelector('[aria-busy="true"], .spinner'));
        // Purposeful static state: a sub-heading plus real body copy
        // (e.g. an EmptyState) also counts; page header alone does not.
        const purposeful = Boolean(main.querySelector("h2, h3")) && textLen > 40;
        return { marker, data, textLen, busy, purposeful };
      });
      if (state.marker || state.data || state.purposeful) break;
      await page.waitForTimeout(250);
    }
    const ctx = `${label} ${route.name}`;
    if (!state.marker && !state.data && !state.purposeful) {
      out.push(
        `[state-blank] ${ctx} :: no data or empty/error/unavailable state after 15s (textLen=${state.textLen})`,
      );
    } else if (state.busy && !state.marker && !state.data) {
      // give loading one more chance to resolve, then flag a stuck spinner
      await page.waitForTimeout(2_000);
      const still = await page.evaluate(() => {
        const main = document.querySelector(".app-content");
        return Boolean(
          main?.querySelector('[aria-busy="true"], .spinner') &&
          !main.querySelector(
            '[data-testid$="-empty"],[data-testid$="-error"],[data-testid$="-unavailable"],table,form,ul,canvas',
          ),
        );
      });
      if (still) out.push(`[state-loading] ${ctx} :: loading indicator never resolves`);
    }
  }
}

test("states: no servers — every route shows data or an empty/error state", async () => {
  test.setTimeout(900_000);
  const { app, page, userData } = await launchApp("meridian-a11y-empty-");
  const problems: string[] = [];
  try {
    const routes = routesFor("none").filter((r) => r.name !== "server-detail");
    await assertPagesResolve(page, routes, "no-servers", problems);
    expect(problems, problems.join("\n")).toEqual([]);
  } finally {
    await closeApp(app, userData);
  }
});

test("states: only an unreachable server — every route resolves", async () => {
  test.setTimeout(900_000);
  const { app, page, userData } = await launchApp("meridian-a11y-down-");
  const problems: string[] = [];
  try {
    await gotoHash(page, "#/servers");
    await page.getByTestId("add-server-button").click();
    await page.getByTestId("server-form").waitFor({ state: "visible" });
    await page.getByTestId("server-name").fill("Unreachable server");
    await page.getByTestId("server-host").fill("127.0.0.1");
    await page.getByTestId("server-port").fill("1");
    await page.getByTestId("server-username").fill(currentUser());
    await page.getByTestId("server-password").fill("irrelevant");
    await page.getByTestId("server-save").click();
    await expect(page.getByTestId("server-form")).toHaveCount(0, { timeout: 20_000 });
    const snap = await page.evaluate(() => window.meridian.app.bootstrap());
    const serverId = snap.servers.find((s) => s.name === "Unreachable server")!.id;
    await assertPagesResolve(page, routesFor(serverId), "unreachable", problems);
    expect(problems, problems.join("\n")).toEqual([]);
  } finally {
    await closeApp(app, userData);
  }
});

/* ------------------------------------------------------------------ */
/* M3: keyboard shortcuts (E2E slice)                                  */
/* ------------------------------------------------------------------ */

test("shortcuts: ? opens dialog, g s navigates, typing in a field does not", async () => {
  test.setTimeout(300_000);
  const { app, page, userData } = await launchApp("meridian-a11y-keys-");
  try {
    await gotoHash(page, "#/overview");
    await page.waitForTimeout(300);
    await page.keyboard.press("?");
    const dialog = page.getByTestId("shortcuts-dialog");
    await expect(dialog).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    await page.keyboard.press("g");
    await page.keyboard.press("s");
    await expect.poll(() => page.evaluate(() => location.hash)).toBe("#/servers");

    // focus a real text field and type g s — must not navigate away
    const field = page.locator("input[type='text'], input:not([type])").first();
    if ((await field.count()) > 0) {
      await field.first().focus();
      await page.keyboard.type("gs");
      await page.waitForTimeout(300);
      expect(await page.evaluate(() => location.hash)).toBe("#/servers");
    }
  } finally {
    await closeApp(app, userData);
  }
});

test("shortcuts: typing g s inside the terminal does not navigate", async () => {
  test.setTimeout(600_000);
  const { app, page, userData } = await launchApp("meridian-a11y-term-");
  try {
    const serverId = await addLocalServer(page, {
      keyName: "a11y-term-key",
      serverName: "A11y term server",
    });
    await gotoHash(page, `#/terminal/${serverId}`);
    const pane = page
      .locator('[data-testid="term-panes"] [data-testid="terminal-pane"]')
      .first();
    await pane.waitFor({ state: "visible", timeout: 20_000 });
    await expect
      .poll(async () => pane.getAttribute("data-status"), { timeout: 30_000 })
      .toBe("open");
    await pane.locator(".term-pane__host").click();
    await page.keyboard.type("echo gs-ok\n", { delay: 5 });
    await expect
      .poll(
        async () => {
          const rows = pane.locator(".xterm-rows");
          let text = "";
          for (let i = 0; i < (await rows.count()); i++) {
            text += (await rows.nth(i).textContent()) ?? "";
          }
          return text.includes("gs-ok");
        },
        { timeout: 20_000 },
      )
      .toBe(true);
    expect(await page.evaluate(() => location.hash)).toBe(`#/terminal/${serverId}`);
  } finally {
    await closeApp(app, userData);
  }
});

test("toasts: five raises collapse to three + '+2 more'; stack never covers the primary action", async () => {
  test.setTimeout(600_000);
  const { app, page, userData } = await launchApp("meridian-a11y-toast-");
  try {
    await addLocalServer(page, {
      keyName: "a11y-toast-key",
      serverName: "A11y toast server",
    });
    await gotoHash(page, "#/overview");
    const copyBtn = page.getByRole("button", { name: "Copy SSH command" }).first();
    await copyBtn.waitFor({ state: "visible", timeout: 20_000 });

    const visibleToastCount = async (): Promise<number> =>
      page.evaluate(() => {
        const region = document.querySelector('[data-testid="toasts"]');
        if (!region) return 0;
        return Array.from(region.querySelectorAll(".toast")).filter(
          (n) => !n.closest("[hidden]"),
        ).length;
      });

    // Let setup-flow toasts expire so the region starts empty. Hovering a
    // toast pauses its timer, so park the pointer away from the stack first.
    await page.mouse.move(4, 4);
    await expect.poll(async () => visibleToastCount(), { timeout: 15_000 }).toBe(0);
    // Five raises in quick succession (success or error depending on the
    // headless clipboard; the collapse behaviour is identical).
    for (let i = 0; i < 5; i++) {
      await copyBtn.click();
      await page.waitForTimeout(120);
    }
    const more = page.getByRole("button", { name: "Show 2 more notifications" });
    await expect(more).toBeVisible({ timeout: 10_000 });
    await expect(more).toContainText("+2 more");
    await expect.poll(async () => visibleToastCount(), { timeout: 10_000 }).toBe(3);
    await more.click();
    await expect.poll(async () => visibleToastCount(), { timeout: 10_000 }).toBe(5);
    // Dismiss every toast (including sticky errors from the copy clicks)
    // so the Assistant part starts from an empty region.
    await page.evaluate(() => {
      document
        .querySelectorAll<HTMLButtonElement>(
          '[data-testid="toasts"] button[aria-label^="Dismiss notification"]',
        )
        .forEach((b) => b.click());
    });
    await expect.poll(async () => visibleToastCount(), { timeout: 10_000 }).toBe(0);

    // --- Assistant: an error toast must not cover the Send button ---
    await gotoHash(page, "#/assistant");
    await page.getByTestId("empty-add-provider").click();
    await page.getByTestId("add-provider-button").click();
    await page.getByTestId("provider-form").waitFor({ state: "visible" });
    await page.getByTestId("provider-name").fill("Unreachable provider");
    await page.getByTestId("provider-base-url").fill("http://127.0.0.1:1/v1");
    await page.getByTestId("provider-model").fill("test-model");
    await page.getByTestId("provider-save").click();
    await expect(page.getByTestId("provider-form")).toHaveCount(0, {
      timeout: 20_000,
    });
    await page.getByRole("button", { name: "Close", exact: true }).first().click();
    await page.getByTestId("new-conversation").click();
    await page.getByTestId("composer-input").fill("hello");
    // Disable the provider so the send fails immediately with an error
    // toast (an enabled-but-unreachable provider would stall in client
    // retries instead).
    await page.getByTestId("providers-button").click();
    await page.locator('[data-testid^="provider-edit-"]').first().click();
    await page.getByTestId("provider-form").waitFor({ state: "visible" });
    await page.locator(".provider-enabled-row").click();
    await page.getByTestId("provider-save").click();
    await expect(page.getByTestId("provider-form")).toHaveCount(0, {
      timeout: 20_000,
    });
    await page.getByRole("button", { name: "Close", exact: true }).first().click();
    await page.getByTestId("send-button").click();
    const privacyConfirm = page.getByTestId("privacy-confirm");
    try {
      await privacyConfirm.waitFor({ state: "visible", timeout: 5_000 });
      await privacyConfirm.click();
    } catch {
      // No privacy notice for this provider (already acknowledged).
    }
    // The disabled provider rejects the turn and raises an error toast.
    await expect
      .poll(
        async () =>
          page.evaluate(() => {
            const region = document.querySelector('[data-testid="toasts"]');
            if (!region) return false;
            return Array.from(region.querySelectorAll('.toast[role="alert"]')).some(
              (n) => !n.closest("[hidden]"),
            );
          }),
        { timeout: 30_000, message: "error toast visible" },
      )
      .toBe(true);
    await page.waitForTimeout(400);
    const overlap = await page.evaluate(() => {
      const stack = document.querySelector('[data-testid="toasts"]');
      const primary = document.querySelector("[data-primary-action]");
      if (!stack || !primary) return null;
      const a = stack.getBoundingClientRect();
      const b = primary.getBoundingClientRect();
      const ix = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const iy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      return ix > 0 && iy > 0 ? ix * iy : 0;
    });
    expect(overlap, "toast stack covers [data-primary-action]").toBe(0);
  } finally {
    await closeApp(app, userData);
  }
});
