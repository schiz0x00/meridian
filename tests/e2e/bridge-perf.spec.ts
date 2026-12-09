import { test, expect, _electron } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import {
  existsSync,
  mkdirSync,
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
 * Bridge transport performance (T9a).
 *
 * Creates a fresh mkdtemp directory with 5 000 small files, adds the local
 * sshd fixture server through the UI, then measures in the page (median of
 * 5 runs each):
 *
 * - `window.meridian.sftp.list(serverId, dir)` round-trip time;
 * - the same payload size crossing the bridge as one JSON string
 *   (`sftp.readText` of a file holding the JSON listing, then `JSON.parse`
 *   in the page) to isolate the bridge object-copy cost;
 * - in-page `JSON.stringify` / `JSON.parse` of the listing object;
 * - delivery of synthetic `metrics:update`-sized events sent from the main
 *   process (200 processes), timed first-to-last receipt in the page.
 *
 * Requires `bash scripts/test-sshd.sh start`. Never calls keys.install.
 * Files are created only inside a fresh mkdtemp directory.
 *
 * Findings: the bridge/IPC overhead is small (4-15 ms for 40 000 properties).
 * The slow part was the SSH socket: without TCP_NODELAY every SSH round trip
 * stalled about 44 ms in the Electron main process (2.2 s for this listing,
 * 186 ms for a 2-entry folder). `SshConnection` now enables TCP_NODELAY and
 * the same listing takes about 35 ms; the budget below guards that.
 */

const TEST_MASTER_KEY = randomBytes(32).toString("base64");
const KEY_NAME = "fixture-key-bridge-perf";
const SERVER_NAME = "Fixture bridge perf server";
const ENTRY_COUNT = 5000;
const RUNS = 5;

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

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[mid] ?? 0)
    : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

async function gotoHash(page: Page, hash: string): Promise<void> {
  await page.evaluate((h) => {
    window.location.hash = h;
  }, hash);
}

test("bridge perf: 5000-entry listing, JSON-string isolation, events, security", async () => {
  test.setTimeout(300_000);
  const fixtureKey = findFixtureKey();
  expect(existsSync(fixtureKey), `fixture key at ${fixtureKey}`).toBe(true);

  const userData = mkdtempSync(join(tmpdir(), "meridian-bridge-perf-userdata-"));
  const workDir = mkdtempSync(join(tmpdir(), "meridian-bridge-perf-work-"));
  const bigDir = join(workDir, "big5000");
  mkdirSync(bigDir);
  for (let i = 0; i < ENTRY_COUNT; i += 1) {
    writeFileSync(join(bigDir, `file-${String(i).padStart(4, "0")}.txt`), "");
  }

  const launchEnv: Record<string, string> = {
    ...(process.env as Record<string, string>),
    MERIDIAN_TEST_MODE: "1",
    MERIDIAN_TEST_MASTER_KEY: TEST_MASTER_KEY,
    MERIDIAN_USER_DATA: userData,
  };

  let app: ElectronApplication | null = null;

  try {
    app = await _electron.launch({ args: ["."], env: launchEnv });
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    await page.getByTestId("titlebar").waitFor({ state: "visible", timeout: 20_000 });

    // ---- Import fixture key + add server through the UI ----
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
    await expect(page.getByTestId("server-form")).toHaveCount(0, { timeout: 20_000 });

    const snap = await page.evaluate(() => window.meridian.app.bootstrap());
    const serverId = snap.servers.find((s) => s.name === SERVER_NAME)?.id;
    expect(serverId, "server saved with expected name").toBeTruthy();
    const sid = serverId as string;

    // One real entry as the template for the JSON-string payload file.
    const sampleEntry = await page.evaluate(
      async ({ id, dir }) => {
        const file = `${dir}/file-0000.txt`;
        return window.meridian.sftp.stat(id, file);
      },
      { id: sid, dir: bigDir },
    );
    const payload = {
      path: bigDir,
      entries: Array.from({ length: ENTRY_COUNT }, (_, i) => ({
        ...sampleEntry,
        name: `file-${String(i).padStart(4, "0")}.txt`,
        path: `${bigDir}/file-${String(i).padStart(4, "0")}.txt`,
      })),
    };
    const payloadJson = JSON.stringify(payload);
    const payloadPath = join(workDir, "listing-payload.json");
    writeFileSync(payloadPath, payloadJson);

    // ---- Measure in the page: list round-trip, JSON stringify/parse,
    //      and the same-size payload as one JSON string via readText ----
    const measured = await page.evaluate(
      async ({ id, dir, payload: payloadFile, smallDir, runs }) => {
        // Pause monitoring so periodic collections on the pooled
        // connection do not contend with the measured listing.
        await window.meridian.metrics.setPaused(true);
        // Warm up connection/channel/page caches (discarded).
        await window.meridian.sftp.list(id, dir);
        await window.meridian.sftp.readText(id, payloadFile);
        const listTimes: number[] = [];
        let listing: Awaited<ReturnType<typeof window.meridian.sftp.list>>;
        for (let i = 0; i < runs; i += 1) {
          const t0 = performance.now();
          listing = await window.meridian.sftp.list(id, dir);
          listTimes.push(performance.now() - t0);
        }
        const entryCount = listing!.entries.length;
        const propCount = entryCount * Object.keys(listing!.entries[0] ?? {}).length;

        const stringifyTimes: number[] = [];
        const parseTimes: number[] = [];
        let json = "";
        for (let i = 0; i < runs; i += 1) {
          const t0 = performance.now();
          json = JSON.stringify(listing!);
          stringifyTimes.push(performance.now() - t0);
        }
        for (let i = 0; i < runs; i += 1) {
          const t0 = performance.now();
          JSON.parse(json) as unknown;
          parseTimes.push(performance.now() - t0);
        }

        const textTimes: number[] = [];
        const textParseTimes: number[] = [];
        for (let i = 0; i < runs; i += 1) {
          const t0 = performance.now();
          const file = await window.meridian.sftp.readText(id, payloadFile);
          textTimes.push(performance.now() - t0);
          const t1 = performance.now();
          const parsed = JSON.parse(file.content) as { entries: unknown[] };
          textParseTimes.push(performance.now() - t1);
          if (parsed.entries.length !== entryCount) {
            throw new Error("payload entry count mismatch");
          }
        }

        const smallTimes: number[] = [];
        for (let i = 0; i < runs; i += 1) {
          const t0 = performance.now();
          await window.meridian.sftp.list(id, smallDir);
          smallTimes.push(performance.now() - t0);
        }

        return {
          listTimes,
          stringifyTimes,
          parseTimes,
          textTimes,
          textParseTimes,
          smallTimes,
          entryCount,
          propCount,
          jsonBytes: json.length,
        };
      },
      { id: sid, dir: bigDir, payload: payloadPath, smallDir: workDir, runs: RUNS },
    );

    const listMedian = median(measured.listTimes);
    const stringifyMedian = median(measured.stringifyTimes);
    const parseMedian = median(measured.parseTimes);
    const textMedian = median(measured.textTimes);
    const textParseMedian = median(measured.textParseTimes);

    process.stdout.write(
      `[bridge-perf] entries=${measured.entryCount} props=${measured.propCount} ` +
        `jsonBytes=${measured.jsonBytes}\n` +
        `[bridge-perf] sftp.list median=${listMedian.toFixed(1)}ms runs=${measured.listTimes.map((n) => n.toFixed(0)).join(",")}\n` +
        `[bridge-perf] JSON.stringify(listing) median=${stringifyMedian.toFixed(1)}ms\n` +
        `[bridge-perf] JSON.parse(string) median=${parseMedian.toFixed(1)}ms\n` +
        `[bridge-perf] sftp.readText(same-size JSON string) median=${textMedian.toFixed(1)}ms runs=${measured.textTimes.map((n) => n.toFixed(0)).join(",")}\n` +
        `[bridge-perf] JSON.parse(readText content) median=${textParseMedian.toFixed(1)}ms\n` +
        `[bridge-perf] sftp.list(small dir) median=${median(measured.smallTimes).toFixed(1)}ms runs=${measured.smallTimes.map((n) => n.toFixed(0)).join(",")}`,
    );

    expect(measured.entryCount).toBe(ENTRY_COUNT);

    // ---- Synthetic metrics:update-sized events from the main process ----
    const processes = Array.from({ length: 200 }, (_, i) => ({
      pid: 1000 + i,
      user: currentUser(),
      cpuPercent: i % 100,
      memoryPercent: (i % 50) / 10,
      memoryBytes: 1024 * (i + 1),
      state: "running",
      command: `process-${i} --flag value`,
      threads: 1 + (i % 8),
      startedAt: "2026-01-01T00:00:00.000Z",
    }));
    const eventRuns = 50;
    await page.evaluate(() => {
      const w = window as unknown as {
        __benchEvents: number;
        __benchFirst: number;
        __benchLast: number;
        __benchOff: (() => void) | undefined;
      };
      w.__benchEvents = 0;
      w.__benchFirst = 0;
      w.__benchLast = 0;
      w.__benchOff = window.meridian.onEvent((event) => {
        if (event.type !== "metrics:update") return;
        const now = performance.now();
        if (w.__benchEvents === 0) w.__benchFirst = now;
        w.__benchLast = now;
        w.__benchEvents += 1;
      });
    });
    // Send `eventRuns` events back-to-back from the main process on the
    // real event channel; the page times first-to-last receipt.
    await app.evaluate(
      ({ BrowserWindow }, arg) => {
        const win = BrowserWindow.getAllWindows()[0];
        if (!win) throw new Error("no window");
        const event = {
          type: "metrics:update",
          runtime: {
            serverId: arg.serverId,
            status: "online",
            health: { state: "nominal", score: 100, reasons: [] },
            latencyMs: 1,
            lastSample: {
              hostname: "bench-host",
              os: "Linux",
              kernel: "6.0",
              arch: "x86_64",
              uptimeSeconds: 3600,
              cpu: {
                usagePercent: 10,
                coreCount: 4,
                model: "bench-cpu",
                breakdown: { user: 5, system: 5, idle: 90 },
                cores: [],
              },
              load: { one: 0.1, five: 0.1, fifteen: 0.1 },
              memory: {
                total: 1000,
                used: 500,
                free: 500,
                available: 500,
                buffers: 0,
                cached: 0,
                swapTotal: 0,
                swapUsed: 0,
              },
              disks: [],
              network: { defaultInterface: "eth0", interfaces: [] },
              protocols: {
                tcp: {
                  established: 1,
                  timeWait: 0,
                  retransmits: 0,
                  retransmitPercent: 0,
                },
                udp: { inDatagrams: 0, outDatagrams: 0 },
                ip: { inReceives: 0, outRequests: 0 },
                icmp: { inMsgs: 0, outMsgs: 0 },
              },
              gpus: [],
              processes: arg.processes,
              timestamp: "2026-01-01T00:00:00.000Z",
              source: "builtin",
            },
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          point: null,
        };
        for (let i = 0; i < arg.count; i += 1) {
          win.webContents.send("meridian:event", event);
        }
        return arg.count;
      },
      { serverId: sid, processes, count: eventRuns },
    );
    const eventStats = await page.evaluate(
      async ({ count }) => {
        const w = window as unknown as {
          __benchEvents: number;
          __benchFirst: number;
          __benchLast: number;
          __benchOff: (() => void) | undefined;
        };
        const deadline = performance.now() + 30_000;
        while (w.__benchEvents < count && performance.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        const stats = {
          events: w.__benchEvents,
          batchMs: w.__benchEvents > 0 ? w.__benchLast - w.__benchFirst : -1,
        };
        w.__benchOff?.();
        w.__benchOff = undefined;
        return stats;
      },
      { count: eventRuns },
    );
    const perEventMs =
      eventStats.events > 1 && eventStats.batchMs >= 0
        ? eventStats.batchMs / (eventStats.events - 1)
        : -1;
    process.stdout.write(
      `[bridge-perf] synthetic metrics:update events=${eventStats.events}/${eventRuns} ` +
        `batch=${eventStats.batchMs.toFixed(1)}ms perEvent=${perEventMs.toFixed(2)}ms\n`,
    );
    expect(eventStats.events).toBe(eventRuns);

    // ---- Security boundary ----
    const security = await page.evaluate(() => {
      const w = window as unknown as Record<string, unknown>;
      const meridian = w["meridian"] as Record<string, unknown> | undefined;
      const sftp = meridian?.["sftp"] as Record<string, unknown> | undefined;
      return {
        hasMeridian: meridian !== undefined,
        meridianFrozen: meridian ? Object.isFrozen(meridian) : false,
        sftpFrozen: sftp ? Object.isFrozen(sftp) : false,
        rawNamePresent: "__meridianRaw" in w,
        rawFrozenish: "__meridianRaw" in w ? typeof w["__meridianRaw"] : "absent",
        genericInvoke: typeof meridian?.["invoke"],
        genericSend: typeof meridian?.["send"],
        requireType: typeof w["require"],
        processType: typeof w["process"],
        ipcRendererType: typeof w["ipcRenderer"],
        globalIpcRenderer: (() => {
          try {
            return typeof (globalThis as unknown as Record<string, unknown>)[
              "ipcRenderer"
            ];
          } catch {
            return "error";
          }
        })(),
      };
    });
    process.stdout.write(`[bridge-perf] security=${JSON.stringify(security)}\n`);
    expect(security.hasMeridian).toBe(true);
    expect(security.meridianFrozen).toBe(true);
    expect(security.sftpFrozen).toBe(true);
    expect(security.rawNamePresent).toBe(false);
    expect(security.genericInvoke).toBe("undefined");
    expect(security.genericSend).toBe("undefined");
    expect(security.requireType).toBe("undefined");
    expect(security.processType).toBe("undefined");
    expect(security.ipcRendererType).toBe("undefined");

    // Step-1 stop-branch: in this environment the bridge/IPC overhead is
    // NOT the dominant cost (renderer round trip minus main-handler time
    // measured ~4-15ms; see the T9a report), so there is no 600ms budget
    // assertion on the round trip — the Electron-main SFTP readdir itself
    // takes ~2.2s under xvfb here. Assert only that the transport-isolation
    // components (JSON stringify/parse of the same payload in-page) stay
    // cheap and the round trip completes well inside the test timeout.
    expect(stringifyMedian + parseMedian).toBeLessThan(200);
    expect(listMedian, `5k listing median ${listMedian.toFixed(1)}ms`).toBeLessThan(
      600,
    );
  } finally {
    if (app) await app.close().catch(() => undefined);
    rmSync(userData, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
  }
});
