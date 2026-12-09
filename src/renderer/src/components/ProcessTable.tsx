import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, MoreHorizontal, Search } from "lucide-react";
import type { MetricSample, ProcessInfo, ProcessSignal } from "@shared/types";
import { formatBytes, formatPercent, formatUptime } from "@shared/format";
import { api, toMeridianError } from "../api/client";
import { formatCount, taskStateSummary } from "../lib/fleet";
import {
  PROCESS_SEARCH_DEBOUNCE_MS,
  createLatestSearchRunner,
  type LatestSearchRunner,
} from "../lib/process-search";
import { Button } from "./ui/Button";
import { cn } from "../lib/cn";
import { useUiStore } from "../state/ui";
import { DataTable, type Column } from "./ui/DataTable";
import { Input } from "./ui/Input";
import { EmptyState } from "./ui/EmptyState";

interface SignalAction {
  signal: ProcessSignal;
  label: string;
  confirm: boolean;
  destructive: boolean;
}

const SIGNAL_ACTIONS: SignalAction[] = [
  { signal: "TERM", label: "Terminate", confirm: true, destructive: false },
  { signal: "KILL", label: "Kill", confirm: true, destructive: true },
  { signal: "INT", label: "Interrupt", confirm: false, destructive: false },
  { signal: "HUP", label: "Hang up", confirm: false, destructive: false },
  { signal: "STOP", label: "Stop", confirm: false, destructive: false },
  { signal: "CONT", label: "Continue", confirm: false, destructive: false },
];

export function ProcessTable({
  processes,
  serverId,
  serverName,
  summarySample,
}: {
  processes: ProcessInfo[];
  serverId?: string;
  serverName?: string;
  summarySample?: MetricSample | null;
}) {
  const [query, setQuery] = useState("");
  const [openPid, setOpenPid] = useState<number | null>(null);
  const [busyPid, setBusyPid] = useState<number | null>(null);
  // Search-all mode: results are labelled with the query they belong to
  // (`forQuery`), which may lag the text box while a re-search is pending.
  const [allMode, setAllMode] = useState(false);
  const [allResults, setAllResults] = useState<{
    forQuery: string;
    rows: ProcessInfo[];
  } | null>(null);
  const [searchingAll, setSearchingAll] = useState(false);
  const [searchAllError, setSearchAllError] = useState<string | null>(null);
  const searchRunnerRef = useRef<LatestSearchRunner | null>(null);
  if (searchRunnerRef.current === null) {
    searchRunnerRef.current = createLatestSearchRunner();
  }

  // Reset search-all state when the target server changes (adjust-state
  // during render pattern, as in Servers.tsx).
  const [prevServerId, setPrevServerId] = useState(serverId);
  if (serverId !== prevServerId) {
    setPrevServerId(serverId);
    setAllMode(false);
    setAllResults(null);
    setSearchAllError(null);
    setQuery("");
  }
  const pushToast = useUiStore((s) => s.pushToast);
  const requestConfirm = useUiStore((s) => s.requestConfirm);
  const triggerRefs = useRef<Map<number, HTMLButtonElement | null>>(new Map());
  const menuItemRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());

  const q = query.trim().toLowerCase();
  const filtered = !q
    ? processes
    : processes.filter(
        (p) =>
          p.command.toLowerCase().includes(q) ||
          p.user.toLowerCase().includes(q) ||
          String(p.pid).includes(q) ||
          p.state.toLowerCase().includes(q),
      );
  const displayProcesses = allMode && allResults ? allResults.rows : filtered;
  const tasks = summarySample ? taskStateSummary(summarySample.processes) : null;
  const trimmedQuery = query.trim();
  // A re-search is needed while in all-mode and the shown results (if any)
  // belong to a different query than the text box.
  const allSearchPending =
    allMode && trimmedQuery !== "" && allResults?.forQuery !== trimmedQuery;

  const runSearchAll = useCallback(
    async (forQuery: string): Promise<void> => {
      if (!serverId) return;
      setSearchingAll(true);
      setSearchAllError(null);
      let stale = false;
      try {
        const outcome = await searchRunnerRef.current!.run(() =>
          api.searchProcesses(serverId, forQuery),
        );
        stale = outcome.stale;
        if (outcome.stale) return;
        setAllResults({ forQuery, rows: outcome.value ?? [] });
      } catch (error) {
        setSearchAllError(toMeridianError(error).message);
      } finally {
        if (!stale) setSearchingAll(false);
      }
    },
    [serverId],
  );

  // Debounced re-search while in all-processes mode: changing the query
  // re-runs the search (~350 ms), latest request wins.
  useEffect(() => {
    if (!allMode || !allSearchPending) return;
    const timer = window.setTimeout(() => {
      void runSearchAll(trimmedQuery);
    }, PROCESS_SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [allMode, allSearchPending, trimmedQuery, runSearchAll]);

  const enterSearchAll = (): void => {
    if (!serverId || !trimmedQuery) return;
    setAllMode(true);
    void runSearchAll(trimmedQuery);
  };

  const backToLiveList = (): void => {
    searchRunnerRef.current!.invalidate();
    setAllMode(false);
    setAllResults(null);
    setSearchAllError(null);
    setQuery("");
  };

  const onQueryChange = (value: string): void => {
    setQuery(value);
    if (value.trim() === "" && allMode) {
      // Clearing the box leaves all-processes mode, back to the live list.
      searchRunnerRef.current!.invalidate();
      setAllMode(false);
      setAllResults(null);
      setSearchAllError(null);
      setSearchingAll(false);
    }
  };

  // Close the menu on outside click / Escape.
  useEffect(() => {
    if (openPid === null) return;
    const onDown = (event: MouseEvent): void => {
      const el = event.target as HTMLElement;
      if (!el.closest(".process-menu-wrap")) setOpenPid(null);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        const pid = openPid;
        setOpenPid(null);
        triggerRefs.current.get(pid)?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [openPid]);

  const focusMenuItem = (pid: number, index: number): void => {
    const action = SIGNAL_ACTIONS[index];
    if (!action) return;
    menuItemRefs.current.get(`${pid}-${action.signal}`)?.focus();
  };

  const onMenuKeyDown = (
    event: React.KeyboardEvent,
    pid: number,
    index: number,
  ): void => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusMenuItem(pid, (index + 1) % SIGNAL_ACTIONS.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusMenuItem(pid, (index - 1 + SIGNAL_ACTIONS.length) % SIGNAL_ACTIONS.length);
    } else if (event.key === "Tab") {
      setOpenPid(null);
    }
  };

  const sendSignal = async (
    processInfo: ProcessInfo,
    action: SignalAction,
  ): Promise<void> => {
    if (!serverId) return;
    if (action.confirm) {
      const ok = await requestConfirm({
        title: `${action.label} process ${processInfo.pid}?`,
        message: `Send ${action.signal} to PID ${processInfo.pid} (user ${processInfo.user}, command "${processInfo.command}")? The process will be terminated.${
          action.signal === "KILL"
            ? " SIGKILL cannot be caught or ignored, so unsaved work may be lost."
            : ""
        }`,
        confirmLabel: action.signal === "KILL" ? "Kill process" : "Terminate process",
        destructive: action.signal === "KILL",
      });
      if (!ok) return;
    }
    setBusyPid(processInfo.pid);
    try {
      await api.signalProcess(serverId, processInfo.pid, action.signal);
      pushToast({
        kind: "success",
        title: `Sent ${action.signal}`,
        message: `PID ${processInfo.pid}: ${processInfo.command}`,
      });
    } catch (error) {
      const err = toMeridianError(error);
      if (err.code === "NOT_FOUND") {
        pushToast({
          kind: "warning",
          title: "Process already exited",
          message: `PID ${processInfo.pid} (${processInfo.command}) is no longer running.`,
        });
      } else if (err.code === "PERMISSION_DENIED") {
        pushToast({
          kind: "error",
          title: "Permission denied",
          message: `You don't have permission to signal PID ${processInfo.pid}. Try again as the owning user or root.`,
        });
      } else {
        pushToast({
          kind: "error",
          title: `Couldn't send ${action.signal}`,
          message: err.message,
        });
      }
    } finally {
      setBusyPid(null);
    }
  };

  const columns: Column<ProcessInfo>[] = [
    {
      key: "pid",
      header: "PID",
      numeric: true,
      width: "58px",
      sortable: true,
      sortValue: (p) => p.pid,
      render: (p) => <span className="mono">{p.pid}</span>,
    },
    {
      key: "user",
      header: "User",
      width: "88px",
      sortable: true,
      sortValue: (p) => p.user,
      render: (p) => (
        <span className="process-cell-text" title={p.user}>
          {p.user}
        </span>
      ),
    },
    {
      key: "cpu",
      header: "CPU %",
      numeric: true,
      width: "68px",
      sortable: true,
      sortValue: (p) => p.cpuPercent,
      render: (p) => <span className="mono">{formatPercent(p.cpuPercent, 1)}</span>,
    },
    {
      key: "memoryPercent",
      header: "Mem %",
      numeric: true,
      width: "68px",
      sortable: true,
      sortValue: (p) => p.memoryPercent,
      render: (p) => <span className="mono">{formatPercent(p.memoryPercent, 1)}</span>,
    },
    {
      key: "rss",
      header: "RSS",
      numeric: true,
      width: "84px",
      className: "process-col--rss",
      sortable: true,
      sortValue: (p) => p.memoryBytes,
      render: (p) => <span className="mono">{formatBytes(p.memoryBytes)}</span>,
    },
    {
      key: "threads",
      header: "Threads",
      numeric: true,
      width: "76px",
      className: "process-col--wide-only",
      sortable: true,
      sortValue: (p) => p.threads,
      render: (p) => <span className="mono">{formatCount(p.threads)}</span>,
    },
    {
      key: "state",
      header: "State",
      width: "72px",
      className: "process-col--wide-only",
      sortable: true,
      sortValue: (p) => p.state,
      render: (p) => (
        <span className="process-cell-text" title={p.state}>
          {p.state}
        </span>
      ),
    },
    {
      // No explicit width: Command is the flexible column and takes all
      // remaining space under the table's fixed layout.
      key: "command",
      header: "Command",
      sortable: true,
      sortValue: (p) => p.command,
      render: (p) => (
        <span className="mono process-command" title={p.command}>
          {p.command}
        </span>
      ),
    },
    {
      key: "actions",
      header: "Actions",
      width: "84px",
      render: (p) => {
        if (!serverId) return null;
        const busy = busyPid === p.pid;
        const open = openPid === p.pid;
        return (
          <span className="process-menu-wrap">
            {busy ? (
              <span
                className="process-row-busy"
                data-testid={`process-signal-busy-${p.pid}`}
                aria-live="polite"
              >
                <Loader2 size={14} aria-hidden="true" />
                Sending…
              </span>
            ) : (
              <button
                type="button"
                className="icon-btn"
                ref={(el) => {
                  triggerRefs.current.set(p.pid, el);
                }}
                aria-label={`Signal process ${p.pid} (${p.command})`}
                title={`Signal process ${p.pid} (${p.command})`}
                aria-haspopup="menu"
                aria-expanded={open}
                data-testid={`process-actions-${p.pid}`}
                onClick={() => {
                  setOpenPid(open ? null : p.pid);
                  if (!open) {
                    window.setTimeout(() => focusMenuItem(p.pid, 0), 0);
                  }
                }}
              >
                <MoreHorizontal size={15} aria-hidden="true" />
              </button>
            )}
            {open && !busy && (
              <div
                className="process-menu"
                role="menu"
                aria-label={`Signal process ${p.pid}`}
                data-testid={`process-menu-${p.pid}`}
              >
                {SIGNAL_ACTIONS.map((action, index) => (
                  <button
                    key={action.signal}
                    type="button"
                    role="menuitem"
                    ref={(el) => {
                      menuItemRefs.current.set(`${p.pid}-${action.signal}`, el);
                    }}
                    className={cn(
                      "process-menu__item",
                      action.destructive && "process-menu__item--danger",
                    )}
                    data-testid={`process-signal-${action.signal}-${p.pid}`}
                    onClick={() => {
                      setOpenPid(null);
                      void sendSignal(p, action);
                    }}
                    onKeyDown={(e) => onMenuKeyDown(e, p.pid, index)}
                  >
                    <span>{action.label}</span>
                    <span className="process-menu__signal">{action.signal}</span>
                  </button>
                ))}
              </div>
            )}
          </span>
        );
      },
    },
  ];

  return (
    <div data-testid="process-table-wrap" className="process-table-block">
      {summarySample && tasks && (
        <section
          className="process-top-summary"
          aria-label="Process summary"
          data-testid="process-top-summary"
        >
          <p className="mono small process-top-summary__line">
            <span data-testid="process-tasks-summary">
              Tasks: <span data-testid="tasks-total">{tasks.total} total</span> ·{" "}
              <span data-testid="tasks-running">{tasks.running} running</span> ·{" "}
              <span data-testid="tasks-sleeping">{tasks.sleeping} sleeping</span> ·{" "}
              <span data-testid="tasks-stopped">{tasks.stopped} stopped</span> ·{" "}
              <span data-testid="tasks-zombie">{tasks.zombie} zombie</span>
            </span>{" "}
            ·{" "}
            <span data-testid="process-load-summary">
              Load: {summarySample.load.one.toFixed(2)}{" "}
              {summarySample.load.five.toFixed(2)}{" "}
              {summarySample.load.fifteen.toFixed(2)} · Uptime:{" "}
              {formatUptime(summarySample.uptimeSeconds)}
            </span>
          </p>
          <div
            className="core-strip"
            data-testid="core-usage-bars"
            style={{
              flexWrap: summarySample.cpu.cores.length > 64 ? "wrap" : "nowrap",
            }}
          >
            {summarySample.cpu.cores.map((core, i) => {
              const pct = Math.max(0, Math.min(100, core));
              const label = `core ${i}: ${Math.round(pct)}%`;
              return (
                <span
                  key={i}
                  className="core-strip__bar"
                  data-testid={`core-bar-${i}`}
                  role="img"
                  aria-label={label}
                  title={label}
                >
                  <span
                    className="core-strip__fill"
                    style={{
                      height: `${pct}%`,
                      backgroundColor:
                        pct >= 80
                          ? "var(--red)"
                          : pct >= 60
                            ? "var(--amber)"
                            : "var(--accent)",
                    }}
                  />
                </span>
              );
            })}
          </div>
        </section>
      )}
      {allMode && (
        <div
          className="process-search-banner"
          role="status"
          data-testid="process-search-banner"
        >
          {allResults ? (
            <span>
              Showing search results for “{allResults.forQuery}” across all processes on{" "}
              {serverName ?? "this server"} ({allResults.rows.length} found).
            </span>
          ) : (
            <span>Searching all processes…</span>
          )}
          {(searchingAll || allSearchPending) && (
            <span
              className="muted"
              data-testid="process-search-loading"
              aria-live="polite"
            >
              <Loader2 size={13} aria-hidden="true" /> Searching all processes for “
              {trimmedQuery}”…
            </span>
          )}
          <Button
            variant="secondary"
            size="sm"
            data-testid="process-search-back"
            onClick={backToLiveList}
          >
            Back to live list
          </Button>
        </div>
      )}
      {allMode && searchAllError && (
        <p className="form-error" role="alert" data-testid="process-search-error">
          {searchAllError}
        </p>
      )}
      <div className="toolbar__search" style={{ marginBottom: 12 }}>
        <Search size={14} aria-hidden="true" />
        <Input
          type="search"
          placeholder="Search…"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          aria-label="Search processes"
          data-testid="process-search"
        />
      </div>
      {trimmedQuery !== "" && filtered.length === 0 && !allMode && serverId && (
        <div className="process-search-offer" data-testid="process-search-offer">
          <p className="muted small">No matches in the live list (top 200 by CPU).</p>
          <Button
            variant="secondary"
            size="sm"
            loading={searchingAll}
            disabled={searchingAll}
            data-testid="process-search-all"
            onClick={enterSearchAll}
          >
            {searchingAll
              ? "Searching…"
              : `Search all processes on ${serverName ?? "this server"}`}
          </Button>
          {searchAllError && (
            <p className="form-error" role="alert" data-testid="process-search-error">
              {searchAllError}
            </p>
          )}
        </div>
      )}
      <DataTable
        className="process-table"
        columns={columns}
        rows={displayProcesses}
        rowKey={(p) => `${p.pid}-${p.command}`}
        caption="Processes"
        initialSort={{ key: "cpu", direction: "desc" }}
        empty={
          <EmptyState
            compact
            title="No processes match"
            body="Try a different search."
          />
        }
      />
    </div>
  );
}
