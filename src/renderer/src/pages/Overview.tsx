import { useMemo, useState } from "react";
import {
  Activity,
  Bell,
  Download,
  FolderOpen,
  KeyRound,
  LayoutGrid,
  LayoutList,
  Plus,
  RefreshCw,
  ScrollText,
  Search,
  Server,
  Settings as SettingsIcon,
  Terminal,
  Upload,
  Layers,
} from "lucide-react";
import { formatDateTime } from "@shared/format";
import type { Group, ServerSnapshot } from "@shared/types";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Button } from "../components/ui/Button";
import { StatTile } from "../components/ui/StatTile";
import { Card, CardHeader } from "../components/ui/Card";
import { Chip } from "../components/ui/Chip";
import { Input } from "../components/ui/Input";
import { EmptyState } from "../components/ui/EmptyState";
import { StatusDot } from "../components/ui/StatusDot";
import { Badge } from "../components/ui/Badge";
import { OrbitalMark } from "../components/ui/OrbitalMark";
import { CopyButton } from "../components/ui/CopyButton";
import { SegmentedBar } from "../components/ui/SegmentedBar";
import { useAppStore } from "../state/app";
import { useUiStore } from "../state/ui";
import { useMediaQuery } from "../lib/hooks";
import { runExportConfig, runImportConfig } from "../lib/backup-actions";
import { groupNames, hostPort, sshCommand } from "../lib/server";
import type { Route } from "../lib/router";

const DENSITY_KEY = "meridian.fleetDensity";
type Density = "comfortable" | "compact";

export function Overview() {
  const snapshot = useAppStore((s) => s.snapshot);
  const refresh = useAppStore((s) => s.refresh);
  const navigate = useUiStore((s) => s.navigate);

  const [query, setQuery] = useState("");
  const [activeGroups, setActiveGroups] = useState<string[]>([]);
  const [density, setDensity] = useDensity();
  const wide = useMediaQuery("(min-width: 1400px)");

  const servers = useMemo(() => snapshot?.servers ?? [], [snapshot?.servers]);
  const groups = useMemo(() => snapshot?.groups ?? [], [snapshot?.groups]);
  const keys = snapshot?.keys ?? [];
  const monitoring = snapshot?.monitoring;
  const alertRules = snapshot?.alertRules ?? [];

  const allGroupNames = useMemo(() => {
    const names = new Set<string>();
    for (const s of servers) for (const g of groupNames(s, groups)) names.add(g);
    return Array.from(names).sort();
  }, [servers, groups]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return servers.filter((s) => {
      if (q) {
        const hay =
          `${s.name} ${s.host} ${s.username} ${s.tags.join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (activeGroups.length > 0) {
        const names = groupNames(s, groups);
        if (!activeGroups.some((g) => names.includes(g))) return false;
      }
      return true;
    });
  }, [servers, query, activeGroups, groups]);

  const monitoringLabel = !monitoring?.active
    ? "Off"
    : monitoring.paused
      ? "Paused"
      : "On";

  return (
    <Page transitionKey="overview">
      <PageHeader
        eyebrow="Fleet"
        title="Fleet overview"
        subtitle="Inventory of your SSH fleet. No telemetry until servers connect."
        actions={
          <>
            <Button
              variant="secondary"
              leftIcon={<RefreshCw size={15} />}
              onClick={() => void refresh()}
            >
              Refresh
            </Button>
            <Button
              variant="primary"
              leftIcon={<Plus size={15} />}
              onClick={() => navigate({ name: "servers" })}
            >
              Add server
            </Button>
          </>
        }
      />

      <div className="page__body">
        <div
          className={wide ? "overview-layout overview-layout--rail" : "overview-layout"}
        >
          <div className="overview-main">
            <section className="kpi-grid" aria-label="Key metrics">
              <StatTile
                label="Servers"
                value={servers.length}
                icon={<Server size={16} />}
                caption={`${servers.length} configured`}
              />
              <StatTile
                label="Groups"
                value={groups.length}
                icon={<Layers size={16} />}
                caption="fleet groups"
              />
              <StatTile
                label="Keys"
                value={keys.length}
                icon={<KeyRound size={16} />}
                caption="SSH keys"
              />
              <StatTile
                label="Monitoring"
                value={monitoringLabel}
                tone={monitoring?.active ? "mint" : "default"}
                icon={<Activity size={16} />}
                caption={
                  monitoring?.active
                    ? `${monitoring.intervalSeconds}s interval`
                    : "not collecting"
                }
              />
            </section>

            <Card className="fleet-pulse">
              <CardHeader
                eyebrow="Fleet pulse"
                title="Telemetry"
                actions={<Badge tone="neutral">No telemetry yet</Badge>}
              />
              <div className="fleet-pulse__body">
                <EmptyState
                  icon={<OrbitalMark size={40} />}
                  title="No telemetry yet"
                  body={
                    servers.length === 0
                      ? "Add a server to begin. Metrics appear once a server is connected and monitoring is enabled."
                      : "Connect to a server to begin collecting metrics."
                  }
                  compact
                />
                <div className="fleet-pulse__bar" aria-hidden="true">
                  <SegmentedBar value={null} blocks={28} />
                </div>
              </div>
            </Card>

            <div className="filter-bar" role="group" aria-label="Fleet filters">
              <div className="filter-bar__search">
                <Search size={14} aria-hidden="true" />
                <Input
                  type="search"
                  placeholder="Search servers…"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  aria-label="Search servers"
                />
              </div>
              {allGroupNames.length > 0 && (
                <div className="filter-bar__chips">
                  {allGroupNames.map((g) => (
                    <Chip
                      key={g}
                      active={activeGroups.includes(g)}
                      onClick={() =>
                        setActiveGroups((prev) =>
                          prev.includes(g) ? prev.filter((x) => x !== g) : [...prev, g],
                        )
                      }
                    >
                      {g}
                    </Chip>
                  ))}
                </div>
              )}
              <div className="filter-bar__spacer" />
              <div className="segmented-control" role="group" aria-label="Density">
                <button
                  type="button"
                  className={density === "comfortable" ? "seg seg--active" : "seg"}
                  onClick={() => setDensity("comfortable")}
                  aria-pressed={density === "comfortable"}
                  title="Comfortable"
                >
                  <LayoutList size={14} /> Comfortable
                </button>
                <button
                  type="button"
                  className={density === "compact" ? "seg seg--active" : "seg"}
                  onClick={() => setDensity("compact")}
                  aria-pressed={density === "compact"}
                  title="Compact"
                >
                  <LayoutGrid size={14} /> Compact
                </button>
              </div>
            </div>

            {servers.length === 0 ? (
              <Card>
                <EmptyState
                  icon={<OrbitalMark size={48} />}
                  title="Add your first server"
                  body="Meridian is ready. Add an SSH server to start building your fleet — no agents to install."
                  action={
                    <Button
                      variant="primary"
                      leftIcon={<Plus size={15} />}
                      onClick={() => navigate({ name: "servers" })}
                    >
                      Add your first server
                    </Button>
                  }
                  secondaryAction={
                    <Button
                      variant="secondary"
                      leftIcon={<Upload size={15} />}
                      onClick={() => void runImportConfig("merge")}
                    >
                      Import config
                    </Button>
                  }
                />
              </Card>
            ) : filtered.length === 0 ? (
              <Card>
                <EmptyState
                  icon={<Search size={28} />}
                  title="No servers match"
                  body="Try a different search or clear filters."
                  action={
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setQuery("");
                        setActiveGroups([]);
                      }}
                    >
                      Clear filters
                    </Button>
                  }
                />
              </Card>
            ) : (
              <div
                className={`server-grid ${density === "compact" ? "server-grid--compact" : ""}`}
              >
                {filtered.map((server) => (
                  <ServerCard
                    key={server.id}
                    server={server}
                    groups={groups}
                    navigate={navigate}
                  />
                ))}
              </div>
            )}
          </div>

          {wide && (
            <aside className="right-rail" aria-label="Fleet insights">
              <Card>
                <CardHeader eyebrow="Alerts" title="Active alerts" />
                <EmptyState
                  compact
                  icon={<Bell size={20} />}
                  title="No active alerts"
                  body="Alerts appear here when a rule fires."
                />
                {alertRules.length > 0 && (
                  <p className="muted small">
                    {alertRules.length} rule{alertRules.length === 1 ? "" : "s"}{" "}
                    configured · none firing
                  </p>
                )}
              </Card>
              <Card>
                <CardHeader eyebrow="Automation" title="Recent script runs" />
                <EmptyState
                  compact
                  icon={<Terminal size={20} />}
                  title="No script runs"
                  body="Run a script to see history here."
                />
              </Card>
              <Card>
                <CardHeader eyebrow="Quick actions" title="Actions" />
                <div className="quick-actions">
                  <Button
                    variant="secondary"
                    block
                    leftIcon={<RefreshCw size={15} />}
                    onClick={() => void refresh()}
                  >
                    Refresh all
                  </Button>
                  <Button
                    variant="secondary"
                    block
                    leftIcon={<Download size={15} />}
                    onClick={() => void runExportConfig()}
                  >
                    Export config
                  </Button>
                  <Button
                    variant="secondary"
                    block
                    leftIcon={<ScrollText size={15} />}
                    onClick={() => navigate({ name: "logs" })}
                  >
                    Open logs
                  </Button>
                  <Button
                    variant="ghost"
                    block
                    leftIcon={<SettingsIcon size={15} />}
                    onClick={() => navigate({ name: "settings" })}
                  >
                    Settings
                  </Button>
                </div>
              </Card>
            </aside>
          )}
        </div>
      </div>
    </Page>
  );
}

function ServerCard({
  server,
  groups,
  navigate,
}: {
  server: ServerSnapshot;
  groups: Group[];
  navigate: (r: Route) => void;
}) {
  const names = groupNames(server, groups);
  return (
    <Card interactive className="server-card">
      <div className="server-card__head">
        <button
          type="button"
          className="server-card__name"
          onClick={() => navigate({ name: "server", id: server.id })}
        >
          <StatusDot status="offline" showLabel={false} />
          <span>{server.name}</span>
        </button>
        <CopyButton text={sshCommand(server)} ariaLabel="Copy SSH command" toast />
      </div>
      <div className="server-card__host mono muted">{hostPort(server)}</div>
      <div className="server-card__meta">
        <span className="muted small">@{server.username}</span>
        {names.map((n) => (
          <Chip key={n}>{n}</Chip>
        ))}
        {server.tags.map((t) => (
          <Badge key={t} tone="neutral">
            {t}
          </Badge>
        ))}
      </div>
      <div className="server-card__status">
        <StatusDot status="offline" label="Not connected" />
      </div>
      <div className="server-card__actions">
        <Button
          size="sm"
          variant="secondary"
          onClick={() => navigate({ name: "server", id: server.id })}
        >
          Open detail
        </Button>
        <Button
          size="sm"
          variant="ghost"
          leftIcon={<Terminal size={13} />}
          onClick={() => navigate({ name: "terminal", serverId: server.id })}
        >
          Terminal
        </Button>
        <Button
          size="sm"
          variant="ghost"
          leftIcon={<FolderOpen size={13} />}
          onClick={() => navigate({ name: "files", serverId: server.id })}
        >
          Files
        </Button>
      </div>
      <div className="server-card__foot muted small">
        Created {formatDateTime(server.createdAt)}
      </div>
    </Card>
  );
}

function useDensity(): [Density, (d: Density) => void] {
  const [density, setDensityState] = useState<Density>(() => {
    try {
      return window.localStorage.getItem(DENSITY_KEY) === "compact"
        ? "compact"
        : "comfortable";
    } catch {
      return "comfortable";
    }
  });
  const setDensity = (d: Density): void => {
    setDensityState(d);
    try {
      window.localStorage.setItem(DENSITY_KEY, d);
    } catch {
      // ignore
    }
  };
  return [density, setDensity];
}
