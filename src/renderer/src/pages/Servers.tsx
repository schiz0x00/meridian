import { useMemo, useState } from "react";
import {
  FolderOpen,
  LayoutGrid,
  LayoutList,
  Plus,
  Search,
  Server,
  Terminal,
} from "lucide-react";
import type { ServerSnapshot } from "@shared/types";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Button } from "../components/ui/Button";
import { Input } from "../components/ui/Input";
import { Select } from "../components/ui/Select";
import { Card } from "../components/ui/Card";
import { EmptyState } from "../components/ui/EmptyState";
import { StatusDot } from "../components/ui/StatusDot";
import { Badge } from "../components/ui/Badge";
import { Chip } from "../components/ui/Chip";
import { DataTable, type Column } from "../components/ui/DataTable";
import { CopyButton } from "../components/ui/CopyButton";
import { Tooltip } from "../components/ui/Tooltip";
import { useAppStore } from "../state/app";
import { useUiStore } from "../state/ui";
import { authLabel, groupNames, hostPort, keyName, sshCommand } from "../lib/server";

type SortKey = "name" | "host" | "group" | "port";
type ViewMode = "table" | "cards";
const VIEW_KEY = "meridian.serversView";
const DENSITY_KEY = "meridian.serversDensity";

export function Servers() {
  const snapshot = useAppStore((s) => s.snapshot);
  const navigate = useUiStore((s) => s.navigate);

  const servers = useMemo(() => snapshot?.servers ?? [], [snapshot?.servers]);
  const groups = useMemo(() => snapshot?.groups ?? [], [snapshot?.groups]);
  const keys = snapshot?.keys ?? [];

  const [query, setQuery] = useState("");
  const [groupFilter, setGroupFilter] = useState<string>("");
  const [sort, setSort] = useState<SortKey>("name");
  const [view, setView] = useState<ViewMode>(
    () => readLS(VIEW_KEY, "table") as ViewMode,
  );
  const [density, setDensity] = useState<"comfortable" | "compact">(() =>
    readLS(DENSITY_KEY, "comfortable") === "compact" ? "compact" : "comfortable",
  );

  const groupOptions = useMemo(
    () => [
      { value: "", label: "All groups" },
      ...groups.map((g) => ({ value: g.id, label: g.name })),
    ],
    [groups],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = servers.filter((s) => {
      if (q) {
        const hay =
          `${s.name} ${s.host} ${s.username} ${s.tags.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (groupFilter && !s.groupIds.includes(groupFilter)) return false;
      return true;
    });
    list = [...list].sort((a, b) => {
      switch (sort) {
        case "host":
          return a.host.localeCompare(b.host);
        case "group":
          return (groupNames(a, groups)[0] ?? "").localeCompare(
            groupNames(b, groups)[0] ?? "",
          );
        case "port":
          return a.port - b.port;
        default:
          return a.name.localeCompare(b.name);
      }
    });
    return list;
  }, [servers, query, groupFilter, sort, groups]);

  const columns: Column<ServerSnapshot>[] = [
    {
      key: "name",
      header: "Name",
      sortable: true,
      sortValue: (s) => s.name,
      render: (s) => (
        <span className="cell-name">
          <StatusDot status="offline" showLabel={false} />
          <span>{s.name}</span>
        </span>
      ),
    },
    {
      key: "status",
      header: "Status",
      render: () => <StatusDot status="offline" label="Not connected" />,
    },
    {
      key: "host",
      header: "Host",
      sortable: true,
      sortValue: (s) => s.host,
      render: (s) => <span className="mono">{hostPort(s)}</span>,
    },
    {
      key: "group",
      header: "Groups",
      secondary: true,
      render: (s) => {
        const names = groupNames(s, groups);
        return names.length ? (
          names.map((n) => <Chip key={n}>{n}</Chip>)
        ) : (
          <span className="muted">—</span>
        );
      },
    },
    { key: "auth", header: "Auth", secondary: true, render: (s) => authLabel(s) },
    {
      key: "key",
      header: "Key",
      secondary: true,
      render: (s) => keyName(s, keys) ?? <span className="muted">—</span>,
    },
    {
      key: "metrics",
      header: "Metrics",
      secondary: true,
      render: (s) => (s.metricsEnabled ? "On" : "Off"),
    },
    {
      key: "containers",
      header: "Containers",
      secondary: true,
      render: (s) => (s.containersEnabled ? s.containerRuntime : "Off"),
    },
    {
      key: "actions",
      header: "",
      width: "150px",
      render: (s) => (
        <div className="row-actions" onClick={(e) => e.stopPropagation()}>
          <CopyButton text={sshCommand(s)} ariaLabel="Copy SSH command" />
          <button
            type="button"
            className="icon-btn"
            aria-label="Open terminal"
            title="Terminal"
            onClick={() => navigate({ name: "terminal", serverId: s.id })}
          >
            <Terminal size={14} />
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label="Open files"
            title="Files"
            onClick={() => navigate({ name: "files", serverId: s.id })}
          >
            <FolderOpen size={14} />
          </button>
        </div>
      ),
    },
  ];

  return (
    <Page transitionKey="servers">
      <PageHeader
        eyebrow="Fleet"
        title="Servers"
        subtitle={`${servers.length} configured server${servers.length === 1 ? "" : "s"} · none connected`}
        actions={
          <Tooltip content="Server onboarding is wired in the next slice" side="bottom">
            <span>
              <Button variant="primary" leftIcon={<Plus size={15} />} disabled>
                Add server
              </Button>
            </span>
          </Tooltip>
        }
      />

      <div className="page__body">
        <div className="toolbar" role="group" aria-label="Server filters">
          <div className="toolbar__search">
            <Search size={14} aria-hidden="true" />
            <Input
              type="search"
              placeholder="Search servers…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search servers"
            />
          </div>
          <Select
            label="Group"
            hideLabel
            value={groupFilter}
            onChange={setGroupFilter}
            options={groupOptions}
            className="toolbar__select"
          />
          <Select
            label="Sort"
            hideLabel
            value={sort}
            onChange={(v) => setSort(v as SortKey)}
            options={[
              { value: "name", label: "Sort: Name" },
              { value: "host", label: "Sort: Host" },
              { value: "group", label: "Sort: Group" },
              { value: "port", label: "Sort: Port" },
            ]}
            className="toolbar__select"
          />
          <div className="filter-bar__spacer" />
          <div className="segmented-control" role="group" aria-label="Density">
            <button
              type="button"
              className={density === "comfortable" ? "seg seg--active" : "seg"}
              onClick={() => {
                setDensity("comfortable");
                writeLS(DENSITY_KEY, "comfortable");
              }}
              aria-pressed={density === "comfortable"}
            >
              Comfortable
            </button>
            <button
              type="button"
              className={density === "compact" ? "seg seg--active" : "seg"}
              onClick={() => {
                setDensity("compact");
                writeLS(DENSITY_KEY, "compact");
              }}
              aria-pressed={density === "compact"}
            >
              Compact
            </button>
          </div>
          <div className="segmented-control" role="group" aria-label="View">
            <button
              type="button"
              className={view === "table" ? "seg seg--active" : "seg"}
              onClick={() => {
                setView("table");
                writeLS(VIEW_KEY, "table");
              }}
              aria-pressed={view === "table"}
              aria-label="Table view"
            >
              <LayoutList size={14} />
            </button>
            <button
              type="button"
              className={view === "cards" ? "seg seg--active" : "seg"}
              onClick={() => {
                setView("cards");
                writeLS(VIEW_KEY, "cards");
              }}
              aria-pressed={view === "cards"}
              aria-label="Card view"
            >
              <LayoutGrid size={14} />
            </button>
          </div>
        </div>

        {servers.length === 0 ? (
          <Card>
            <EmptyState
              icon={<Server size={32} />}
              title="No servers yet"
              body="Add an SSH server to start. Server onboarding is wired in the next slice."
              action={
                <Tooltip
                  content="Server onboarding is wired in the next slice"
                  side="bottom"
                >
                  <span>
                    <Button variant="primary" leftIcon={<Plus size={15} />} disabled>
                      Add server
                    </Button>
                  </span>
                </Tooltip>
              }
            />
          </Card>
        ) : view === "table" ? (
          <Card padded={false} className={density === "compact" ? "compact-table" : ""}>
            <DataTable
              columns={columns}
              rows={filtered}
              rowKey={(s) => s.id}
              caption="Servers"
              onRowClick={(s) => navigate({ name: "server", id: s.id })}
              empty={
                <EmptyState
                  compact
                  title="No servers match"
                  body="Try a different search or filter."
                />
              }
            />
          </Card>
        ) : (
          <div className="server-grid">
            {filtered.map((s) => (
              <Card
                key={s.id}
                interactive
                className="server-card"
                onClick={() => navigate({ name: "server", id: s.id })}
              >
                <div className="server-card__head">
                  <span className="server-card__name">
                    <StatusDot status="offline" showLabel={false} />
                    <span>{s.name}</span>
                  </span>
                  <CopyButton text={sshCommand(s)} ariaLabel="Copy SSH command" />
                </div>
                <div className="server-card__host mono muted">{hostPort(s)}</div>
                <div className="server-card__meta">
                  <span className="muted small">@{s.username}</span>
                  {groupNames(s, groups).map((n) => (
                    <Chip key={n}>{n}</Chip>
                  ))}
                  {s.tags.map((t) => (
                    <Badge key={t} tone="neutral">
                      {t}
                    </Badge>
                  ))}
                </div>
                <StatusDot status="offline" label="Not connected" />
              </Card>
            ))}
          </div>
        )}
      </div>
    </Page>
  );
}

function readLS(key: string, fallback: string): string {
  try {
    return window.localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}
function writeLS(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // ignore
  }
}
