/**
 * Remote metrics collector: one fixed POSIX `sh` script (no bashisms, no
 * interpolation of any server-profile data). The script exports `LC_ALL=C`
 * itself, so the command sent over SSH is just `sh -c '…'` — no env prefix
 * that would break csh/fish login shells.
 *
 * Two variants are exported:
 * - {@link COLLECTOR_COMMAND} (first sample): reads `/proc/stat` twice
 *   200 ms apart so CPU usage can be derived immediately.
 * - {@link STEADY_STATE_COLLECTOR_COMMAND}: single `/proc/stat` read, no
 *   sleep; used whenever a previous raw snapshot exists for deltas.
 *
 * Output is split into labelled sections, each introduced by a line of the
 * form `@@section-name`, terminated by `@@end`. Every section is tolerant of
 * missing files/tools: failures print nothing (or an empty section) and the
 * script always exits 0 so one missing source never sinks the whole sample.
 */

/** Marker printed inside a custom-metric section when `timeout` killed it. */
export const CUSTOM_TIMEOUT_MARKER = "__MERIDIAN_CUSTOM_TIMEOUT__";

/** Single-quote a value for safe embedding in a POSIX sh command. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * T10d M7: one delimited custom-metric section. Runs the user command in
 * the SAME exec as the normal collection — `timeout 2 …` when available —
 * with output capped at 256 bytes; a timeout appends the marker line so
 * the parser can report "no value (timed out)" without affecting others.
 */
function customSectionLines(index: number, command: string): string[] {
  const quoted = shellQuote(command);
  return [
    // The trailing printf guarantees the next @@section starts on its own
    // line even when the command output has no trailing newline.
    `sec custom-${index}; if command -v timeout >/dev/null 2>&1; then _co=$(timeout 2 sh -c ${quoted} 2>/dev/null); _ce=$?; printf '%s' "$_co" | head -c 256; printf '\\n'; if [ "$_ce" -eq 124 ]; then printf '${CUSTOM_TIMEOUT_MARKER}\\n'; fi; else _co=$(sh -c ${quoted} 2>/dev/null); printf '%s' "$_co" | head -c 256; printf '\\n'; fi`,
  ];
}

function buildScript(
  doubleStatRead: boolean,
  customCommands: readonly string[] = [],
): string {
  const statSection = doubleStatRead
    ? [
        "sec stat1; cat /proc/stat 2>/dev/null || true",
        "sleep 0.2 2>/dev/null || sleep 1 2>/dev/null || true",
        "sec stat2; cat /proc/stat 2>/dev/null || true",
      ]
    : ["sec stat1; cat /proc/stat 2>/dev/null || true"];
  const lines = [
    "export LC_ALL=C",
    "sec() { printf '@@%s\\n' \"$1\"; }",
    "sec hostname; hostname 2>/dev/null || cat /proc/sys/kernel/hostname 2>/dev/null || true",
    "sec osrelease; cat /etc/os-release 2>/dev/null || true",
    "sec uname; uname -s 2>/dev/null || true; uname -r 2>/dev/null || true; uname -m 2>/dev/null || true",
    "sec uptime; cat /proc/uptime 2>/dev/null || true",
    ...statSection,
    // Only the first model-name line: core count comes from /proc/stat
    // per-core rows, and full cpuinfo is ~40 KB of noise per sample.
    "sec cpuinfo; awk '/^(model name|Processor|Model|Hardware)[ \\t]*:/{print; exit}' /proc/cpuinfo 2>/dev/null || true",
    "sec loadavg; cat /proc/loadavg 2>/dev/null || true",
    "sec meminfo; cat /proc/meminfo 2>/dev/null || true",
    "sec df; df -kP 2>/dev/null || true",
    "sec mounts; cat /proc/mounts 2>/dev/null || true",
    "sec mountinfo; cat /proc/self/mountinfo 2>/dev/null || true",
    "sec diskstats; cat /proc/diskstats 2>/dev/null || true",
    "sec netdev; cat /proc/net/dev 2>/dev/null || true",
    "sec route; ip route 2>/dev/null || cat /proc/net/route 2>/dev/null || true",
    "sec addrs; ip -o addr 2>/dev/null || true",
    'sec netflags; for d in /sys/class/net/*; do [ -e "$d" ] || continue; printf \'%s %s %s\\n\' "$(basename "$d")" "$(cat "$d/flags" 2>/dev/null || true)" "$(cat "$d/operstate" 2>/dev/null || true)"; done 2>/dev/null || true',
    "sec snmp; cat /proc/net/snmp 2>/dev/null || true",
    "sec netstat; cat /proc/net/netstat 2>/dev/null || true",
    'sec thermal; for z in /sys/class/thermal/thermal_zone*; do [ -e "$z/temp" ] || continue; cat "$z/temp" 2>/dev/null || true; done 2>/dev/null || true',
    "sec nvidia; if command -v nvidia-smi >/dev/null 2>&1; then nvidia-smi --query-gpu=index,name,utilization.gpu,memory.total,memory.used,temperature.gpu --format=csv,noheader,nounits 2>/dev/null | sed 's/^/GPU,/' || true; nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits 2>/dev/null | sed 's/^/PROC,/' || true; fi",
    "sec processes; ps -eo pid,ppid,user,pcpu,pmem,rss,stat,etime,nlwp,comm,args --sort=-pcpu 2>/dev/null | head -n 201 | cut -c1-600 || true",
    ...customCommands.flatMap((command, i) => customSectionLines(i, command)),
    "printf '@@end\\n'",
    "exit 0",
  ];
  return lines.join("\n");
}

function quoteForShC(script: string): string {
  // Single-quote for the outer shell; embedded single quotes are escaped
  // POSIX-style ('\''). Nothing is interpolated from server data.
  return `sh -c '${script.replace(/'/g, "'\\''")}'`;
}

/** First-sample command: double `/proc/stat` read 200 ms apart. */
export const COLLECTOR_COMMAND = quoteForShC(buildScript(true));

/** Steady-state command: single `/proc/stat` read, no sleep. */
export const STEADY_STATE_COLLECTOR_COMMAND = quoteForShC(buildScript(false));

/**
 * Collector command including up to 8 user custom-metric sections
 * (T10d M7). With no custom metrics this is exactly the steady/first
 * command above.
 */
export function buildCollectorCommand(
  doubleStatRead: boolean,
  customCommands: readonly string[] = [],
): string {
  if (customCommands.length === 0) {
    return doubleStatRead ? COLLECTOR_COMMAND : STEADY_STATE_COLLECTOR_COMMAND;
  }
  return quoteForShC(buildScript(doubleStatRead, customCommands.slice(0, 8)));
}

/**
 * On-demand process search (T9b): one fixed `ps` listing of ALL processes
 * with the same columns as the collector (but no `--sort`/`head` cap).
 * The search query is never placed in this command; filtering happens
 * locally in the main process.
 */
export const PROCESS_SEARCH_COMMAND = quoteForShC(
  [
    "export LC_ALL=C",
    "ps -eo pid,ppid,user,pcpu,pmem,rss,stat,etime,nlwp,comm,args 2>/dev/null | cut -c1-600 || true",
  ].join("\n"),
);
