import { useEffect, useRef, useState } from "react";
import { Loader2, MoreHorizontal, Search } from "lucide-react";
import type { ProcessInfo, ProcessSignal } from "@shared/types";
import { formatBytes, formatPercent } from "@shared/format";
import { api, toMeridianError } from "../api/client";
import { formatCount } from "../lib/fleet";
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
}: {
  processes: ProcessInfo[];
  serverId?: string;
}) {
  const [query, setQuery] = useState("");
  const [openPid, setOpenPid] = useState<number | null>(null);
  const [busyPid, setBusyPid] = useState<number | null>(null);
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
      width: "64px",
      sortable: true,
      sortValue: (p) => p.pid,
      render: (p) => <span className="mono">{p.pid}</span>,
    },
    {
      key: "user",
      header: "User",
      width: "96px",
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
      width: "74px",
      sortable: true,
      sortValue: (p) => p.cpuPercent,
      render: (p) => <span className="mono">{formatPercent(p.cpuPercent, 1)}</span>,
    },
    {
      key: "memoryPercent",
      header: "Mem %",
      numeric: true,
      width: "74px",
      sortable: true,
      sortValue: (p) => p.memoryPercent,
      render: (p) => <span className="mono">{formatPercent(p.memoryPercent, 1)}</span>,
    },
    {
      key: "rss",
      header: "RSS",
      numeric: true,
      width: "92px",
      sortable: true,
      sortValue: (p) => p.memoryBytes,
      render: (p) => <span className="mono">{formatBytes(p.memoryBytes)}</span>,
    },
    {
      key: "threads",
      header: "Threads",
      numeric: true,
      width: "86px",
      sortable: true,
      sortValue: (p) => p.threads,
      render: (p) => <span className="mono">{formatCount(p.threads)}</span>,
      secondary: true,
    },
    {
      key: "state",
      header: "State",
      width: "80px",
      sortable: true,
      sortValue: (p) => p.state,
      render: (p) => (
        <span className="process-cell-text" title={p.state}>
          {p.state}
        </span>
      ),
      secondary: true,
    },
    {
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
      <div className="toolbar__search" style={{ marginBottom: 12 }}>
        <Search size={14} aria-hidden="true" />
        <Input
          type="search"
          placeholder="Search processes…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search processes"
          data-testid="process-search"
        />
      </div>
      <DataTable
        className="process-table"
        columns={columns}
        rows={filtered}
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
