import { useEffect, useMemo, useState } from "react";
import {
  CopyPlus,
  FolderOpen,
  LayoutGrid,
  LayoutList,
  ListPlus,
  Pencil,
  Plus,
  Search,
  Server,
  Tags,
  Terminal,
  Trash2,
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
import { GroupsDialog } from "../components/servers/GroupsDialog";
import { ServerForm } from "../components/servers/ServerForm";
import { BatchAddDialog } from "../components/BatchAddDialog";
import { WakeServerButton } from "../components/WakeServerButton";
import { api, toMeridianError } from "../api/client";
import { HealthBadge } from "../components/HealthBadge";
import { SignInControl } from "../components/security/SignInControl";
import { useAppStore } from "../state/app";
import { useMetricsStore } from "../state/metrics";
import { useUiStore } from "../state/ui";
import { authLabel, groupNames, hostPort, keyName, sshCommand } from "../lib/server";
import { filterServers, recallFleetFilters, rememberFleetFilters } from "../lib/fleet";

type SortKey = "name" | "host" | "group" | "port";
type ViewMode = "table" | "cards";
const VIEW_KEY = "meridian.serversView";
const DENSITY_KEY = "meridian.serversDensity";

export function Servers() {
  const snapshot = useAppStore((s) => s.snapshot);
  const navigate = useUiStore((s) => s.navigate);
  const pushToast = useUiStore((s) => s.pushToast);
  const requestConfirm = useUiStore((s) => s.requestConfirm);

  const servers = useMemo(() => snapshot?.servers ?? [], [snapshot?.servers]);
  const groups = useMemo(() => snapshot?.groups ?? [], [snapshot?.groups]);
  const keys = snapshot?.keys ?? [];

  const remembered = recallFleetFilters("servers");
  const [query, setQuery] = useState(remembered.query);
  const [activeGroups, setActiveGroups] = useState<string[]>(remembered.groupIds);
  const [activeTags, setActiveTags] = useState<string[]>(remembered.tags);
  const [statusFilter, setStatusFilter] = useState(remembered.status || "all");
  const [sort, setSort] = useState<SortKey>((remembered.sort as SortKey) || "name");
  useEffect(() => {
    rememberFleetFilters("servers", {
      query,
      groupIds: activeGroups,
      tags: activeTags,
      status: statusFilter,
      sort,
    });
  }, [query, activeGroups, activeTags, statusFilter, sort]);
  const hasActiveFilters =
    query.trim() !== "" ||
    activeGroups.length > 0 ||
    activeTags.length > 0 ||
    statusFilter !== "all";
  const clearFilters = (): void => {
    setQuery("");
    setActiveGroups([]);
    setActiveTags([]);
    setStatusFilter("all");
  };
  const [view, setView] = useState<ViewMode>(
    () => readLS(VIEW_KEY, "table") as ViewMode,
  );
  const [density, setDensity] = useState<"comfortable" | "compact">(() =>
    readLS(DENSITY_KEY, "comfortable") === "compact" ? "compact" : "comfortable",
  );
  const [batchOpen, setBatchOpen] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<ServerSnapshot | null>(null);
  const [groupsOpen, setGroupsOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const pendingEditServerId = useUiStore((s) => s.pendingEditServerId);
  const clearPendingEditServer = useUiStore((s) => s.clearPendingEditServer);
  const runtimeById = useMetricsStore((s) => s.runtimeById);
  const onlineCount = useMemo(
    () => servers.filter((s) => runtimeById[s.id]?.status === "online").length,
    [servers, runtimeById],
  );

  // Open the edit flow when arriving from an overview/detail error action.
  // Adjust state during render (React's recommended pattern for reacting to
  // an external value change) instead of synchronously in an effect.
  const [handledEditId, setHandledEditId] = useState<string | null>(null);
  if (pendingEditServerId && pendingEditServerId !== handledEditId) {
    setHandledEditId(pendingEditServerId);
    const target = servers.find((s) => s.id === pendingEditServerId);
    if (target) {
      setEditing(target);
      setFormOpen(true);
    }
  }
  useEffect(() => {
    if (pendingEditServerId && pendingEditServerId === handledEditId) {
      clearPendingEditServer();
    }
  }, [pendingEditServerId, handledEditId, clearPendingEditServer]);

  const openCreate = (): void => {
    setEditing(null);
    setFormOpen(true);
  };
  const openEdit = (server: ServerSnapshot): void => {
    setEditing(server);
    setFormOpen(true);
  };

  const handleDuplicate = async (server: ServerSnapshot): Promise<void> => {
    setBusyId(server.id);
    try {
      const copy = await api.duplicateServer(server.id);
      pushToast({ kind: "success", title: "Server duplicated", message: copy.name });
    } catch (error) {
      const e = toMeridianError(error);
      pushToast({
        kind: "error",
        title: "Couldn't duplicate server",
        message: e.message,
      });
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (server: ServerSnapshot): Promise<void> => {
    const ok = await requestConfirm({
      title: `Delete server “${server.name}”?`,
      message: `This removes ${server.username}@${hostPort(server)} from Meridian. Stored credentials for it are deleted too.`,
      confirmLabel: "Delete server",
      destructive: true,
    });
    if (!ok) return;
    setBusyId(server.id);
    try {
      await api.removeServer(server.id);
      pushToast({ kind: "success", title: "Server deleted", message: server.name });
    } catch (error) {
      const e = toMeridianError(error);
      pushToast({ kind: "error", title: "Couldn't delete server", message: e.message });
    } finally {
      setBusyId(null);
    }
  };

  const rowActions = (s: ServerSnapshot) => (
    <div className="row-actions" onClick={(e) => e.stopPropagation()}>
      <CopyButton text={sshCommand(s)} ariaLabel="Copy SSH command" />
      <WakeServerButton server={s} variant="icon" />
      <button
        type="button"
        className="icon-btn"
        aria-label={`Edit ${s.name}`}
        title="Edit"
        data-testid={`server-edit-${s.id}`}
        onClick={() => openEdit(s)}
      >
        <Pencil size={14} />
      </button>
      <button
        type="button"
        className="icon-btn"
        aria-label={`Duplicate ${s.name}`}
        title="Duplicate"
        data-testid={`server-duplicate-${s.id}`}
        disabled={busyId === s.id}
        onClick={() => void handleDuplicate(s)}
      >
        <CopyPlus size={14} />
      </button>
      <button
        type="button"
        className="icon-btn"
        aria-label={`Delete ${s.name}`}
        title="Delete"
        data-testid={`server-delete-${s.id}`}
        disabled={busyId === s.id}
        onClick={() => void handleDelete(s)}
      >
        <Trash2 size={14} />
      </button>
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
  );

  const allTags = useMemo(() => {
    const tags = new Set<string>();
    for (const s of servers) for (const t of s.tags) tags.add(t);
    return [...tags].sort();
  }, [servers]);

  const statusOptions = [
    { value: "all", label: "All statuses" },
    { value: "nominal", label: "Nominal" },
    { value: "strained", label: "Strained" },
    { value: "critical", label: "Critical" },
    { value: "connecting", label: "Connecting" },
    { value: "offline", label: "Offline" },
    { value: "error", label: "Error" },
    { value: "online", label: "Online" },
  ];

  const filtered = useMemo(() => {
    let list = filterServers(servers, runtimeById, groups, {
      query,
      groupIds: activeGroups,
      tags: activeTags,
      status: statusFilter,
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
  }, [
    servers,
    query,
    activeGroups,
    activeTags,
    statusFilter,
    sort,
    groups,
    runtimeById,
  ]);

  const columns: Column<ServerSnapshot>[] = [
    {
      key: "name",
      header: "Name",
      sortable: true,
      sortValue: (s) => s.name,
      render: (s) => (
        <span className="cell-name">
          <ServerStatusDot serverId={s.id} />
          <span>{s.name}</span>
        </span>
      ),
    },
    {
      key: "status",
      header: "Status",
      render: (s) => <ServerStatusCell server={s} />,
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
      width: "210px",
      render: rowActions,
    },
  ];

  return (
    <Page transitionKey="servers">
      <PageHeader
        eyebrow="Fleet"
        title="Servers"
        subtitle={
          <span data-testid="servers-subtitle">
            {`${servers.length} configured server${servers.length === 1 ? "" : "s"} · ${onlineCount} online`}
          </span>
        }
        actions={
          <>
            <Button
              variant="secondary"
              leftIcon={<Tags size={15} />}
              onClick={() => setGroupsOpen(true)}
              data-testid="manage-groups-button"
            >
              Manage groups
            </Button>
            <Button
              variant="secondary"
              leftIcon={<ListPlus size={15} />}
              onClick={() => setBatchOpen(true)}
              data-testid="batch-add-button"
            >
              Add many
            </Button>
            <Button
              variant="primary"
              leftIcon={<Plus size={15} />}
              onClick={openCreate}
              data-testid="add-server-button"
            >
              Add server
            </Button>
          </>
        }
      />

      <div className="page__body">
        <div className="toolbar" role="group" aria-label="Server filters">
          <div className="toolbar__search">
            <Search size={14} aria-hidden="true" />
            <Input
              type="search"
              placeholder="Search…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              aria-label="Search servers"
              data-testid="servers-search"
            />
          </div>
          <Select
            label="Status filter"
            hideLabel
            value={statusFilter}
            onChange={setStatusFilter}
            options={statusOptions}
            className="toolbar__select"
            testId="servers-status-filter"
          />
          <span data-testid="servers-status-value" hidden>
            {statusFilter}
          </span>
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

        {servers.length > 0 &&
          (groups.length > 0 || allTags.length > 0 || hasActiveFilters) && (
            <div
              className="filter-bar"
              role="group"
              aria-label="Server group and tag filters"
            >
              {groups.length > 0 && (
                <div className="filter-bar__chips" aria-label="Group filter">
                  {groups.map((g) => (
                    <Chip
                      key={g.id}
                      active={activeGroups.includes(g.id)}
                      onClick={() =>
                        setActiveGroups((prev) =>
                          prev.includes(g.id)
                            ? prev.filter((x) => x !== g.id)
                            : [...prev, g.id],
                        )
                      }
                    >
                      {g.name}
                    </Chip>
                  ))}
                </div>
              )}
              {allTags.length > 0 && (
                <div className="filter-bar__chips" aria-label="Tag filter">
                  {allTags.map((t) => (
                    <Chip
                      key={t}
                      active={activeTags.includes(t)}
                      onClick={() =>
                        setActiveTags((prev) =>
                          prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t],
                        )
                      }
                    >
                      {t}
                    </Chip>
                  ))}
                </div>
              )}
              {hasActiveFilters && (
                <>
                  <div
                    className="filter-bar__chips"
                    aria-label="Active filters"
                    data-testid="servers-active-filters"
                  >
                    {query.trim() && (
                      <Chip onRemove={() => setQuery("")} removeLabel="Clear search">
                        “{query.trim()}”
                      </Chip>
                    )}
                    {activeGroups.map((gid) => {
                      const g = groups.find((x) => x.id === gid);
                      return g ? (
                        <Chip
                          key={gid}
                          onRemove={() =>
                            setActiveGroups((prev) => prev.filter((x) => x !== gid))
                          }
                          removeLabel={`Remove group filter ${g.name}`}
                        >
                          {g.name}
                        </Chip>
                      ) : null;
                    })}
                    {activeTags.map((t) => (
                      <Chip
                        key={t}
                        onRemove={() =>
                          setActiveTags((prev) => prev.filter((x) => x !== t))
                        }
                        removeLabel={`Remove tag filter ${t}`}
                      >
                        {t}
                      </Chip>
                    ))}
                    {statusFilter !== "all" && (
                      <Chip
                        onRemove={() => setStatusFilter("all")}
                        removeLabel="Clear status filter"
                      >
                        {statusOptions.find((o) => o.value === statusFilter)?.label ??
                          statusFilter}
                      </Chip>
                    )}
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid="servers-clear-filters"
                    onClick={clearFilters}
                  >
                    Clear filters
                  </Button>
                </>
              )}
            </div>
          )}

        {servers.length === 0 ? (
          <Card>
            <EmptyState
              icon={<Server size={32} />}
              title="No servers yet"
              testId="servers-empty"
              body="Add an SSH server to start managing it from Meridian."
              action={
                <Button
                  variant="primary"
                  leftIcon={<Plus size={15} />}
                  onClick={openCreate}
                  data-testid="add-server-button-empty"
                >
                  Add server
                </Button>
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
                  testId="servers-table-empty"
                  title="No servers match"
                  body="Try a different search or clear the filters."
                  action={
                    hasActiveFilters ? (
                      <Button
                        variant="secondary"
                        data-testid="servers-clear-filters-empty"
                        onClick={clearFilters}
                      >
                        Clear filters
                      </Button>
                    ) : undefined
                  }
                />
              }
            />
          </Card>
        ) : filtered.length === 0 ? (
          <Card>
            <EmptyState
              icon={<Search size={28} />}
              testId="servers-cards-empty"
              title="No servers match"
              body="Try a different search or clear the filters."
              action={
                hasActiveFilters ? (
                  <Button
                    variant="secondary"
                    data-testid="servers-clear-filters-empty"
                    onClick={clearFilters}
                  >
                    Clear filters
                  </Button>
                ) : undefined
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
                    <ServerStatusDot serverId={s.id} />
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
                <ServerStatusCell server={s} />
                <div
                  className="server-card__actions"
                  onClick={(e) => e.stopPropagation()}
                >
                  <WakeServerButton server={s} />
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => openEdit(s)}
                    data-testid={`server-edit-${s.id}`}
                  >
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busyId === s.id}
                    onClick={() => void handleDuplicate(s)}
                    data-testid={`server-duplicate-${s.id}`}
                  >
                    Duplicate
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busyId === s.id}
                    onClick={() => void handleDelete(s)}
                    data-testid={`server-delete-${s.id}`}
                  >
                    Delete
                  </Button>
                </div>
              </Card>
            ))}
          </div>
        )}
      </div>

      {formOpen && (
        <ServerForm
          open={formOpen}
          onClose={() => setFormOpen(false)}
          server={editing}
          servers={servers}
          groups={groups}
          keys={keys}
        />
      )}
      <GroupsDialog
        open={groupsOpen}
        onClose={() => setGroupsOpen(false)}
        groups={groups}
      />
      {batchOpen && (
        <BatchAddDialog
          open={batchOpen}
          onClose={() => setBatchOpen(false)}
          keys={keys}
          groups={groups}
          servers={servers}
        />
      )}
    </Page>
  );
}

function ServerStatusDot({ serverId }: { serverId: string }) {
  const runtime = useMetricsStore((s) => s.runtimeById[serverId]);
  return <StatusDot status={runtime?.health.state ?? "offline"} showLabel={false} />;
}

function ServerStatusCell({ server }: { server: ServerSnapshot }) {
  const runtime = useMetricsStore((s) => s.runtimeById[server.id]);
  if (!server.metricsEnabled) {
    return (
      <span data-testid={`server-status-${server.id}`}>
        <StatusDot status="offline" label="Monitoring disabled" />
      </span>
    );
  }
  if (!runtime) {
    return (
      <span data-testid={`server-status-${server.id}`}>
        <StatusDot status="connecting" label="Connecting" />
      </span>
    );
  }
  if (runtime.needsSignIn) {
    return (
      <span className="needs-sign-in-cell" data-testid={`server-status-${server.id}`}>
        <Badge tone="amber" dot>
          Sign-in needed
        </Badge>
        <SignInControl serverId={server.id} />
      </span>
    );
  }
  return (
    <span data-testid={`server-status-${server.id}`}>
      <HealthBadge state={runtime.health.state} />
      {runtime.status === "error" && runtime.lastError && (
        <span className="muted small"> {runtime.lastError.code}</span>
      )}
    </span>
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
