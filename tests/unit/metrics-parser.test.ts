import { describe, expect, it } from "vitest";
import {
  COLLECTOR_COMMAND,
  PROCESS_SEARCH_COMMAND,
  STEADY_STATE_COLLECTOR_COMMAND,
} from "../../src/main/metrics/collector";
import {
  buildSample,
  filterProcesses,
  parseCollectorOutput,
  parsePsOutput,
  validateCollectorOutput,
  type RawSnapshot,
} from "../../src/main/metrics/parser";
import type { MetricSample } from "../../src/shared/types";

const T0 = 1_700_000_000_000;

function collectorText(options: {
  stat: string;
  stat2: string;
  diskSectorsRead: number;
  diskSectorsWritten: number;
  diskReads: number;
  diskWrites: number;
  diskIoMs: number;
  rxBytes: number;
  txBytes: number;
}): string {
  return [
    "@@hostname",
    "web-01",
    "@@osrelease",
    'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"',
    'NAME="Debian GNU/Linux"',
    "ID=debian",
    "@@uname",
    "Linux",
    "6.1.0-18-amd64",
    "x86_64",
    "@@uptime",
    "123456.78 234567.89",
    "@@stat1",
    ...options.stat.split("\n"),
    "@@stat2",
    ...options.stat2.split("\n"),
    "@@cpuinfo",
    "processor\t: 0",
    "model name\t: Intel(R) Core(TM) i7-8565U CPU @ 1.80GHz",
    "cpu cores\t: 4",
    "processor\t: 1",
    "model name\t: Intel(R) Core(TM) i7-8565U CPU @ 1.80GHz",
    "@@loadavg",
    "0.52 0.40 0.30 2/123 4567",
    "@@meminfo",
    "MemTotal:       16384000 kB",
    "MemFree:         4096000 kB",
    "MemAvailable:    8192000 kB",
    "Buffers:         1024000 kB",
    "Cached:          2048000 kB",
    "SwapTotal:       2097152 kB",
    "SwapFree:        1048576 kB",
    "@@df",
    "Filesystem     1K-blocks    Used Available Use% Mounted on",
    "/dev/sda1       100000000 40000000  60000000  40% /",
    "tmpfs             8192000         0   8192000   0% /dev/shm",
    "proc                  0         0         0    - /proc",
    "overlay        100000000 40000000  60000000  40% /var/lib/docker",
    "/dev/sdb1       200000000  50000000 150000000  25% /data",
    "@@mounts",
    "/dev/sda1 / ext4 rw,relatime 0 0",
    "tmpfs /dev/shm tmpfs rw,nosuid 0 0",
    "proc /proc proc rw,nosuid 0 0",
    "overlay /var/lib/docker overlay rw 0 0",
    "/dev/sdb1 /data xfs rw 0 0",
    "@@diskstats",
    `   8       0 sda ${options.diskReads} 0 ${options.diskSectorsRead} 10 ${options.diskWrites} 0 ${options.diskSectorsWritten} 20 0 ${options.diskIoMs} 0`,
    "@@netdev",
    "Inter-|   Receive                                                |  Transmit",
    " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
    `  eth0: ${options.rxBytes} 1000 1 0 0 0 0 0 ${options.txBytes} 2000 2 0 0 0 0 0`,
    "    lo: 5000 50 0 0 0 0 0 0 5000 50 0 0 0 0 0 0",
    "@@route",
    "default via 10.0.0.1 dev eth0 proto dhcp metric 100",
    "10.0.0.0/24 dev eth0 proto kernel scope link src 10.0.0.2 metric 100",
    "@@addrs",
    `2: eth0    inet 10.0.0.2/24 brd 10.0.0.255 scope global eth0\\`,
    "@@netflags",
    "eth0 0x1003 up",
    "lo 0x8 unknown",
    "@@snmp",
    "Ip: Forwarding DefaultTTL InReceives InHdrErrors InAddrErrors ForwDatagrams InUnknownProtos InDiscards InDelivers OutRequests OutDiscards InNoRoutes ReasmTimeout ReasmReqds ReasmOKs ReasmFails FragOKs FragFails FragCreates",
    "Ip: 2 64 9000 0 0 0 0 0 8000 7000 0 0 0 0 0 0 0 0 0",
    "Icmp: InMsgs InErrors InCsumErrors InDestUnreachs InTimeExcds ParmProbs InSrcQuenchs InRedirects InEchos InEchoReps InTimestamps InTimestampReps InAddrMasks InAddrMaskReps OutMsgs OutErrors OutDestUnreachs OutTimeExcds OutParmProbs OutSrcQuenchs OutRedirects OutEchos OutEchoReps OutTimestamps OutTimestampReps OutAddrMasks OutAddrMaskReps",
    "Icmp: 10 0 0 0 0 0 0 0 0 0 0 0 0 0 9 0 0 0 0 0 0 0 0 0 0 0 0 0",
    "Tcp: RtoAlgorithm RtoMin RtoMax MaxConn ActiveOpens PassiveOpens AttemptFails EstabResets CurrEstab InSegs OutSegs RetransSegs InErrs OutRsts InCsumErrors",
    "Tcp: 1 200 120000 -1 100 50 0 1 7 5000 6000 60 0 0 0",
    "Udp: InDatagrams NoPorts InErrors OutDatagrams RcvbufErrors SndbufErrors InCsumErrors IgnoredMulti",
    "Udp: 300 0 0 400 0 0 0 0",
    "@@netstat",
    "TcpExt: SyncookiesSent 0",
    "@@thermal",
    "45000",
    "47000",
    "@@nvidia",
    "@@processes",
    "    PID    PPID USER     %CPU %MEM    RSS STAT     ELAPSED NLWP COMMAND         COMMAND",
    "   1234    1000 root     12.5  1.5  20480 Rs     02-03:04:05   17 node            /usr/bin/node server.js --flag x",
    "   2345       1 alice     0.5  0.5  10240 S          05:30    1 bash            -bash",
    "@@end",
  ].join("\n");
}

const STAT_A_1 = [
  "cpu  100 0 100 800 0 0 0 0 0 0",
  "cpu0 100 0 100 800 0 0 0 0 0 0",
  "cpu1 100 0 100 800 0 0 0 0 0 0",
].join("\n");
const STAT_A_2 = [
  "cpu  150 0 150 900 0 0 0 0 0 0",
  "cpu0 150 0 150 900 0 0 0 0 0 0",
  "cpu1 150 0 150 900 0 0 0 0 0 0",
].join("\n");
const STAT_B = [
  "cpu  250 0 250 1700 0 0 0 0 0 0",
  "cpu0 250 0 250 1700 0 0 0 0 0 0",
  "cpu1 250 0 250 1700 0 0 0 0 0 0",
].join("\n");

function rawA(): RawSnapshot {
  return parseCollectorOutput(
    collectorText({
      stat: STAT_A_1,
      stat2: STAT_A_2,
      diskSectorsRead: 8000,
      diskSectorsWritten: 16000,
      diskReads: 100,
      diskWrites: 100,
      diskIoMs: 5000,
      rxBytes: 1_000_000,
      txBytes: 2_000_000,
    }),
    T0,
  );
}

function rawB(): RawSnapshot {
  return parseCollectorOutput(
    collectorText({
      stat: STAT_B,
      stat2: STAT_B,
      diskSectorsRead: 18000,
      diskSectorsWritten: 36000,
      diskReads: 150,
      diskWrites: 200,
      diskIoMs: 6000,
      rxBytes: 2_000_000,
      txBytes: 4_000_000,
    }),
    T0 + 5000,
  );
}

function expectAllFinite(value: unknown): void {
  if (typeof value === "number") {
    expect(Number.isFinite(value)).toBe(true);
  } else if (Array.isArray(value)) {
    value.forEach(expectAllFinite);
  } else if (typeof value === "object" && value !== null) {
    Object.values(value).forEach(expectAllFinite);
  }
}

describe("parseCollectorOutput + buildSample", () => {
  it("parses a full snapshot (first sample uses in-script stat delta)", () => {
    const sample: MetricSample = buildSample(rawA());
    expect(sample.hostname).toBe("web-01");
    expect(sample.os).toContain("Debian");
    expect(sample.kernel).toBe("6.1.0-18-amd64");
    expect(sample.arch).toBe("x86_64");
    expect(sample.uptimeSeconds).toBeCloseTo(123456.78);
    expect(sample.cpu.coreCount).toBe(2);
    expect(sample.cpu.model).toContain("Intel");
    expect(sample.cpu.usagePercent).toBeCloseTo(50);
    expect(sample.cpu.breakdown.user).toBeCloseTo(25);
    expect(sample.cpu.breakdown.system).toBeCloseTo(25);
    expect(sample.cpu.breakdown.idle).toBeCloseTo(50);
    expect(sample.cpu.cores).toEqual([expect.closeTo(50), expect.closeTo(50)]);
    expect(sample.cpu.temperatureC).toBeCloseTo(46);
    expect(sample.load).toEqual({ one: 0.52, five: 0.4, fifteen: 0.3 });
    // used = total - available, all in bytes.
    expect(sample.memory.total).toBe(16384000 * 1024);
    expect(sample.memory.available).toBe(8192000 * 1024);
    expect(sample.memory.used).toBe((16384000 - 8192000) * 1024);
    expect(sample.memory.swapUsed).toBe((2097152 - 1048576) * 1024);
    expect(sample.network.defaultInterface).toBe("eth0");
    const eth0 = sample.network.interfaces.find((i) => i.name === "eth0");
    expect(eth0?.addresses).toContain("10.0.0.2/24");
    expect(eth0?.up).toBe(true);
    expect(sample.network.interfaces.find((i) => i.name === "lo")?.up).toBe(false);
    expect(sample.protocols.tcp.established).toBe(7);
    expect(sample.protocols.tcp.retransmits).toBe(60);
    expect(sample.protocols.tcp.retransmitPercent).toBeCloseTo(1);
    expect(sample.protocols.udp.inDatagrams).toBe(300);
    expect(sample.protocols.ip.inReceives).toBe(9000);
    expect(sample.protocols.icmp.outMsgs).toBe(9);
    expect(sample.processes).toHaveLength(2);
    expect(sample.processes[0]?.pid).toBe(1234);
    expect(sample.processes[0]?.threads).toBe(17);
    expect(sample.processes[1]?.threads).toBe(1);
    expect(sample.processes[0]?.command).toContain("server.js");
    expect(sample.processes[0]?.memoryBytes).toBe(20480 * 1024);
    expect(sample.processes[0]?.startedAt).toBe(
      new Date(T0 - (2 * 86400 + 3 * 3600 + 4 * 60 + 5) * 1000).toISOString(),
    );
    // First sample: disk/net rates are zero.
    expect(sample.disks.every((d) => d.readBytesPerSecond === 0)).toBe(true);
    const eth = sample.network.interfaces.find((i) => i.name === "eth0");
    expect(eth?.rxBytesPerSecond).toBe(0);
    expectAllFinite(sample);
  });

  it("filters pseudo-filesystems from disks", () => {
    const sample = buildSample(rawA());
    const mounts = sample.disks.map((d) => d.mount).sort();
    expect(mounts).toEqual(["/", "/data"]);
    expect(sample.disks.find((d) => d.mount === "/")?.filesystem).toBe("ext4");
    expect(sample.disks.find((d) => d.mount === "/data")?.filesystem).toBe("xfs");
    expect(sample.disks.find((d) => d.mount === "/")?.total).toBe(100000000 * 1024);
  });

  it("computes rates from deltas against the previous snapshot", () => {
    const sample = buildSample(rawB(), rawA());
    // CPU: delta user100/system100/idle800 over 1000 jiffies.
    expect(sample.cpu.usagePercent).toBeCloseTo(20);
    expect(sample.cpu.breakdown.user).toBeCloseTo(10);
    expect(sample.cpu.breakdown.idle).toBeCloseTo(80);
    const root = sample.disks.find((d) => d.mount === "/");
    // (18000-8000)*512 / 5s ; (36000-16000)*512 / 5s
    expect(root?.readBytesPerSecond).toBeCloseTo(1_024_000);
    expect(root?.writeBytesPerSecond).toBeCloseTo(2_048_000);
    expect(root?.readIops).toBeCloseTo(10);
    expect(root?.writeIops).toBeCloseTo(20);
    const eth0 = sample.network.interfaces.find((i) => i.name === "eth0");
    expect(eth0?.rxBytesPerSecond).toBeCloseTo(200_000);
    expect(eth0?.txBytesPerSecond).toBeCloseTo(400_000);
    expectAllFinite(sample);
  });

  it("treats backwards counters (reboot/wrap) as zero rates, never negative", () => {
    const reset = parseCollectorOutput(
      collectorText({
        stat: STAT_A_1,
        stat2: STAT_A_1,
        diskSectorsRead: 10,
        diskSectorsWritten: 10,
        diskReads: 1,
        diskWrites: 1,
        diskIoMs: 1,
        rxBytes: 10,
        txBytes: 10,
      }),
      T0 + 5000,
    );
    const sample = buildSample(reset, rawB());
    const root = sample.disks.find((d) => d.mount === "/");
    expect(root?.readBytesPerSecond).toBe(0);
    expect(root?.writeBytesPerSecond).toBe(0);
    expect(root?.readIops).toBe(0);
    const eth0 = sample.network.interfaces.find((i) => i.name === "eth0");
    expect(eth0?.rxBytesPerSecond).toBe(0);
    expect(eth0?.txBytesPerSecond).toBe(0);
    expectAllFinite(sample);
  });

  it("missing sections and garbage input produce safe defaults without throwing", () => {
    for (const input of [
      "",
      "garbage\nnot sections at all\n@@broken",
      "@@hostname\nonly-host",
    ]) {
      const sample = buildSample(parseCollectorOutput(input, T0));
      expect(sample.cpu.usagePercent).toBe(0);
      expect(sample.cpu.coreCount).toBeGreaterThanOrEqual(1);
      expect(sample.memory.total).toBe(0);
      expect(sample.disks).toEqual([]);
      expectAllFinite(sample);
    }
    const onlyHost = buildSample(parseCollectorOutput("@@hostname\nonly-host", T0));
    expect(onlyHost.hostname).toBe("only-host");
  });

  it("validateCollectorOutput requires @@end + parseable stat and meminfo", () => {
    const valid = collectorText({
      stat: STAT_A_1,
      stat2: STAT_A_2,
      diskSectorsRead: 8000,
      diskSectorsWritten: 16000,
      diskReads: 100,
      diskWrites: 100,
      diskIoMs: 5000,
      rxBytes: 1_000_000,
      txBytes: 2_000_000,
    });
    expect(validateCollectorOutput(valid)).toEqual({ ok: true });
    expect(validateCollectorOutput(valid, parseCollectorOutput(valid, T0))).toEqual({
      ok: true,
    });

    // Empty output.
    const empty = validateCollectorOutput("");
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.reason).toContain("no output");

    // Truncated: everything except the @@end terminator.
    const truncated = validateCollectorOutput(valid.replace("\n@@end", ""));
    expect(truncated.ok).toBe(false);
    if (!truncated.ok) expect(truncated.reason).toContain("@@end");

    // Non-Linux host: terminator but no /proc/stat.
    const noStat = validateCollectorOutput(
      ["@@hostname", "mac", "@@meminfo", "MemTotal: 1000 kB", "@@end"].join("\n"),
    );
    expect(noStat.ok).toBe(false);
    if (!noStat.ok) expect(noStat.reason).toContain("/proc/stat");

    // Terminator + stat but no meminfo.
    const noMem = validateCollectorOutput(["@@stat1", STAT_A_1, "@@end"].join("\n"));
    expect(noMem.ok).toBe(false);
    if (!noMem.ok) expect(noMem.reason).toContain("/proc/meminfo");
  });

  it("collector commands: first-sample vs steady-state shape", () => {
    // No LC_ALL= prefix in front of sh -c (breaks csh/fish login shells);
    // the script exports it internally.
    expect(COLLECTOR_COMMAND.startsWith("sh -c '")).toBe(true);
    expect(STEADY_STATE_COLLECTOR_COMMAND.startsWith("sh -c '")).toBe(true);
    expect(COLLECTOR_COMMAND).toContain("export LC_ALL=C");
    // First sample: double stat read with the 200 ms sleep.
    expect(COLLECTOR_COMMAND).toContain("sleep 0.2");
    expect(COLLECTOR_COMMAND).toContain("stat2");
    // Steady state: single stat read, no sleep.
    expect(STEADY_STATE_COLLECTOR_COMMAND).not.toContain("sleep");
    expect(STEADY_STATE_COLLECTOR_COMMAND).not.toContain("stat2");
    expect(STEADY_STATE_COLLECTOR_COMMAND).toContain("stat1");
    // Weight reductions.
    for (const command of [COLLECTOR_COMMAND, STEADY_STATE_COLLECTOR_COMMAND]) {
      expect(command).toContain("mountinfo");
      expect(command).toContain("nlwp");
      expect(command).toContain("cut -c1-600");
      // cpuinfo emits only the first model line (awk exits after printing).
      expect(command).toContain("/proc/cpuinfo");
      expect(command).not.toContain("cat /proc/cpuinfo");
    }
  });

  it("caps process command at 400 chars and reads threads without NLWP too", () => {
    const longArgs = `prog ${"x".repeat(500)}`;
    const text = [
      "@@processes",
      "    PID    PPID USER     %CPU %MEM    RSS STAT     ELAPSED NLWP COMMAND         COMMAND",
      `   42       1 root      1.0  0.1   1024 R          00:10    3 prog            ${longArgs}`,
      "@@end",
    ].join("\n");
    const sample = buildSample(parseCollectorOutput(text, T0));
    expect(sample.processes[0]?.command.length).toBe(400);
    expect(sample.processes[0]?.threads).toBe(3);

    const legacy = [
      "@@processes",
      "    PID    PPID USER     %CPU %MEM    RSS STAT     ELAPSED COMMAND         COMMAND",
      "   43       1 root      1.0  0.1   1024 R          00:10 prog            /bin/prog --x",
      "@@end",
    ].join("\n");
    const legacySample = buildSample(parseCollectorOutput(legacy, T0));
    expect(legacySample.processes[0]?.command).toBe("/bin/prog --x");
    expect(legacySample.processes[0]?.threads).toBe(0);
  });

  it("maps /dev/root and /dev/mapper mounts to diskstats rows via mountinfo major:minor", () => {
    const mountText = (sectorsRead: number, sectorsWritten: number): string =>
      [
        "@@hostname",
        "db-01",
        "@@stat1",
        STAT_A_1,
        "@@stat2",
        STAT_A_2,
        "@@meminfo",
        "MemTotal:       16384000 kB",
        "MemAvailable:    8192000 kB",
        "MemFree:         4096000 kB",
        "@@df",
        "Filesystem     1K-blocks    Used Available Use% Mounted on",
        "/dev/root         100000000 40000000  60000000  40% /",
        "/dev/mapper/vg-data 200000000  50000000 150000000  25% /data",
        "@@mounts",
        "/dev/root / ext4 rw 0 0",
        "/dev/mapper/vg-data /data xfs rw 0 0",
        "@@mountinfo",
        "36 25 259:6 / / rw,relatime - ext4 /dev/nvme0n1p6 rw",
        "40 25 253:0 / /data rw,relatime shared:1 - xfs /dev/mapper/vg-data rw",
        "@@diskstats",
        // name-based mapping would find no "root"/"vg-data" row at all.
        ` 259       6 nvme0n1p6 100 0 ${sectorsRead} 10 100 0 ${sectorsWritten} 20 0 5000 0`,
        ` 253       0 dm-0 200 0 ${sectorsRead * 2} 10 200 0 ${sectorsWritten * 2} 20 0 5000 0`,
        "@@end",
      ].join("\n");
    const first = parseCollectorOutput(mountText(8000, 16000), T0);
    const second = parseCollectorOutput(mountText(18000, 36000), T0 + 5000);
    expect(first.filesystems.find((f) => f.mount === "/")?.majorMinor).toBe("259:6");
    expect(first.filesystems.find((f) => f.mount === "/data")?.majorMinor).toBe(
      "253:0",
    );

    const sample = buildSample(second, first);
    const root = sample.disks.find((d) => d.mount === "/");
    const data = sample.disks.find((d) => d.mount === "/data");
    expect(root?.device).toBe("/dev/root");
    // (18000-8000)*512/5s via nvme0n1p6 major:minor row.
    expect(root?.readBytesPerSecond).toBeCloseTo(1_024_000);
    expect(root?.writeBytesPerSecond).toBeCloseTo(2_048_000);
    // dm-0 row has double the sector deltas.
    expect(data?.readBytesPerSecond).toBeCloseTo(2_048_000);
    expect(data?.writeBytesPerSecond).toBeCloseTo(4_096_000);
  });

  it("parses /proc/net/route fallback for the default interface", () => {
    const text = [
      "@@route",
      "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT",
      "eth1\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\t0\t0\t0",
    ].join("\n");
    const sample = buildSample(parseCollectorOutput(text, T0));
    expect(sample.network.defaultInterface).toBe("eth1");
  });
});

describe("process search (T9b)", () => {
  const psText = [
    "    PID    PPID USER     %CPU %MEM    RSS STAT     ELAPSED NLWP COMMAND         COMMAND",
    "   1234       1 alice     55.0  1.0  20480 S      01:23:45   17 node            /usr/bin/node server.js --port 9000",
    "   2345       1 bob        0.0  0.1   1024 S          05:00    1 sleep           sleep 61234.98765",
    "   3456    1234 alice      0.0  0.2   2048 S          02:00    3 python3         python3 worker.py",
    "   4567       1 carol     55.0  0.1   1024 R          00:10    1 busy            busy-loop",
    "",
  ].join("\n");

  it("parses a full ps listing without the top-200 cap", () => {
    const all = parsePsOutput(psText, T0);
    expect(all).toHaveLength(4);
    expect(all.find((p) => p.pid === 2345)?.command).toContain("61234.98765");
  });

  it("numeric query matches PID exactly or as a command substring", () => {
    const all = parsePsOutput(psText, T0);
    expect(filterProcesses(all, "2345").map((p) => p.pid)).toEqual([2345]);
    expect(filterProcesses(all, "61234").map((p) => p.pid)).toEqual([2345]);
    expect(filterProcesses(all, "9999")).toEqual([]);
  });

  it("text query matches user and command case-insensitively, CPU desc then PID", () => {
    const all = parsePsOutput(psText, T0);
    expect(filterProcesses(all, "ALICE").map((p) => p.pid)).toEqual([1234, 3456]);
    expect(filterProcesses(all, "worker").map((p) => p.pid)).toEqual([3456]);
    const both = filterProcesses(
      [...all, ...parsePsOutput(psText, T0)].filter(
        (p, i, arr) =>
          arr.findIndex((x) => x.pid === p.pid && x.command === p.command) === i,
      ),
      "alice",
    );
    expect(both.map((p) => p.pid)).toEqual([1234, 3456]);
    // Same CPU (55.0): pid 1234 and 4567 — pid ascending breaks the tie.
    const busy = filterProcesses(all, "o");
    const busyPids = busy.map((p) => p.pid);
    expect(busyPids.indexOf(1234)).toBeLessThan(busyPids.indexOf(4567));
  });

  it("respects the limit", () => {
    const all = parsePsOutput(psText, T0);
    expect(filterProcesses(all, "alice", 1)).toHaveLength(1);
  });

  it("search command is fixed and carries no query text", () => {
    expect(PROCESS_SEARCH_COMMAND).toContain(
      "ps -eo pid,ppid,user,pcpu,pmem,rss,stat,etime,nlwp,comm,args",
    );
    expect(PROCESS_SEARCH_COMMAND).not.toContain("head");
  });
});
