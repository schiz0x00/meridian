import { useMemo, useState } from "react";
import { Search } from "lucide-react";
import type { ProcessInfo } from "@shared/types";
import { formatBytes, formatPercent } from "@shared/format";
import { formatCount } from "../lib/fleet";
import { DataTable, type Column } from "./ui/DataTable";
import { Input } from "./ui/Input";
import { EmptyState } from "./ui/EmptyState";

export function ProcessTable({ processes }: { processes: ProcessInfo[] }) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return processes;
    return processes.filter(
      (p) =>
        p.command.toLowerCase().includes(q) ||
        p.user.toLowerCase().includes(q) ||
        String(p.pid).includes(q) ||
        p.state.toLowerCase().includes(q),
    );
  }, [processes, query]);

  const columns: Column<ProcessInfo>[] = [
    {
      key: "pid",
      header: "PID",
      numeric: true,
      sortable: true,
      sortValue: (p) => p.pid,
      render: (p) => <span className="mono">{p.pid}</span>,
    },
    {
      key: "user",
      header: "User",
      sortable: true,
      sortValue: (p) => p.user,
      render: (p) => p.user,
    },
    {
      key: "cpu",
      header: "CPU %",
      numeric: true,
      sortable: true,
      sortValue: (p) => p.cpuPercent,
      render: (p) => <span className="mono">{formatPercent(p.cpuPercent, 1)}</span>,
    },
    {
      key: "memoryPercent",
      header: "Mem %",
      numeric: true,
      sortable: true,
      sortValue: (p) => p.memoryPercent,
      render: (p) => <span className="mono">{formatPercent(p.memoryPercent, 1)}</span>,
    },
    {
      key: "rss",
      header: "RSS",
      numeric: true,
      sortable: true,
      sortValue: (p) => p.memoryBytes,
      render: (p) => <span className="mono">{formatBytes(p.memoryBytes)}</span>,
    },
    {
      key: "threads",
      header: "Threads",
      numeric: true,
      sortable: true,
      sortValue: (p) => p.threads,
      render: (p) => <span className="mono">{formatCount(p.threads)}</span>,
      secondary: true,
    },
    {
      key: "state",
      header: "State",
      sortable: true,
      sortValue: (p) => p.state,
      render: (p) => p.state,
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
  ];

  return (
    <div data-testid="process-table-wrap">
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
