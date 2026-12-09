import { useEffect, useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Bell,
  Download,
  LayoutGrid,
  LayoutList,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ScrollText,
  Search,
  Server,
  Settings as SettingsIcon,
  Terminal,
  Upload,
} from "lucide-react";
import { formatPercent, formatRate, formatUptime, relativeTime } from "@shared/format";
import type { Group, ServerSnapshot } from "@shared/types";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Button } from "../components/ui/Button";
import { StatTile } from "../components/ui/StatTile";
import { Card, CardHeader } from "../components/ui/Card";
import { Chip } from "../components/ui/Chip";
import { Input } from "../components/ui/Input";
import { Select } from "../components/ui/Select";
import { EmptyState } from "../components/ui/EmptyState";
import { Badge } from "../components/ui/Badge";
import { OrbitalMark } from "../components/ui/OrbitalMark";
import { CopyButton } from "../components/ui/CopyButton";
import { AreaChart } from "../components/ui/AreaChart";
import { RingGauge } from "../components/ui/RingGauge";
import { Sparkline } from "../components/ui/Sparkline";
import { HealthBadge, RuntimeErrorActions } from "../components/HealthBadge";
import {
  FirstRunGuide,
  isFirstRunDismissed,
} from "../components/onboarding/FirstRunGuide";
import { isActiveAlert, severityLabel, severityTone, sortAlerts } from "../lib/alerts";
import { formatRunDuration, scriptFirstLine, summarizeBatch } from "../lib/scripts";
import { useAlertsStore } from "../state/alerts";
import { useScriptsStore } from "../state/scripts";
import { useAppStore } from "../state/app";
import { useUiStore } from "../state/ui";
import { useMetricsStore } from "../state/metrics";
import { useContainersStore } from "../state/containers";
import { countRunning } from "../lib/containers";
import { useMediaQuery } from "../lib/hooks";
import { runExportConfig, runImportConfig } from "../lib/backup-actions";
import { groupNames, hostPort, sshCommand } from "../lib/server";
import {
  filterServers,
  fleetPulseSeries,
  isHostKeyOrAuthError,
  memoryPercent,
  networkRates,
  sortServers,
  summarizeFleet,
  worstDiskPercent,
  type FleetSortKey,
} from "../lib/fleet";
import type { Route } from "../lib/router";

const DENSITY_KEY = "meridian.fleetDensity";
type Density = "comfortable" | "compact";

export function Overview() {
  const snapshot = useAppStore((s) => s.snapshot);
  const refreshApp = useAppStore((s) => s.refresh);
  const navigate = useUiStore((s) => s.navigate);
  const uiMonitoring = useUiStore((s) => s.monitoring);
  const runtimeById = useMetricsStore((s) => s.runtimeById);
  const historyById = useMetricsStore((s) => s.historyById);
  const ensureHistory = useMetricsStore((s) => s.ensureHistory);
  const metricsRefresh = useMetricsStore((s) => s.refresh);
  const setPaused = useMetricsStore((s) => s.setPaused);
  const pausedBusy = useMetricsStore((s) => s.pausedBusy);
  const refreshingAll = useMetricsStore((s) => s.refreshingAll);

  const [query, setQuery] = useState("");
  const [activeGroups, setActiveGroups] = useState<string[]>([]);
  const [activeTags, setActiveTags] = useState<string[]>([]);
  const [statusFilter, setStatusFilter] = useState("all");
  const [sort, setSort] = useState<FleetSortKey>("health");
  const [density, setDensity] = useDensity();
  const [firstRunDismissed, setFirstRunDismissed] = useState(isFirstRunDismissed);
  const wide = useMediaQuery("(min-width: 1400px)");

  const servers = useMemo(() => snapshot?.servers ?? [], [snapshot?.servers]);
  const groups = useMemo(() => snapshot?.groups ?? [], [snapshot?.groups]);
  const monitoring = uiMonitoring ?? snapshot?.monitoring ?? null;
  const alertRules = snapshot?.alertRules ?? [];
  const alerts = useAlertsStore((s) => s.alerts);
  const scriptBatches = useScriptsStore((s) => s.batches);
  const topActiveAlerts = useMemo(
    () => sortAlerts(alerts.filter(isActiveAlert)).slice(0, 5),
    [alerts],
  );
  const recentScriptBatches = useMemo(() => scriptBatches.slice(0, 5), [scriptBatches]);

  // Lazily load history for every server (kept in sync afterwards by events).
  useEffect(() => {
    for (const s of servers) void ensureHistory(s.id);
  }, [servers, ensureHistory]);

  const summary = useMemo(
    () =>
      summarizeFleet(
        servers
          .map((s) => runtimeById[s.id])
          .filter((r): r is NonNullable<typeof r> => Boolean(r)),
      ),
    [servers, runtimeById],
  );

  const pulse = useMemo(() => fleetPulseSeries(historyById), [historyById]);

  const allTags = useMemo(() => {
    const tags = new Set<string>();
    for (const s of servers) for (const t of s.tags) tags.add(t);
    return [...tags].sort();
  }, [servers]);

  const filtered = useMemo(() => {
    const list = filterServers(servers, runtimeById, groups, {
      query,
      groupIds: activeGroups,
      tags: activeTags,
      status: statusFilter,
    });
    return sortServers(list, runtimeById, sort);
  }, [
    servers,
    runtimeById,
    groups,
    query,
    activeGroups,
    activeTags,
    statusFilter,
    sort,
  ]);

  const monitoringLabel = !monitoring?.active
    ? "Off"
    : monitoring.paused
      ? "Paused"
      : "On";
  const clearFilters = (): void => {
    setQuery("");
    setActiveGroups([]);
    setActiveTags([]);
    setStatusFilter("all");
  };

  return (
    <Page transitionKey="overview">
      <PageHeader
        eyebrow="Fleet"
        title="Fleet overview"
        subtitle="Live telemetry from your SSH fleet."
        actions={
          <>
            <Button
              variant="secondary"
              leftIcon={<RefreshCw size={15} />}
              disabled={refreshingAll}
              data-testid="fleet-refresh-all"
              onClick={() => void metricsRefresh()}
            >
              {refreshingAll ? "Refreshing…" : "Refresh all"}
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
            <section
              className="kpi-grid fleet-summary-grid"
              aria-label="Fleet summary"
              data-testid="fleet-summary"
            >
              <StatTile
                label="Servers online"
                value={`${summary.onlineCount}/${servers.length}`}
                icon={<Server size={16} />}
                caption={
                  [
                    summary.byHealth.nominal
                      ? `${summary.byHealth.nominal} nominal`
                      : "",
                    summary.byHealth.strained
                      ? `${summary.byHealth.strained} strained`
                      : "",
                    summary.byHealth.critical
                      ? `${summary.byHealth.critical} critical`
                      : "",
                    summary.byHealth.connecting
                      ? `${summary.byHealth.connecting} connecting`
                      : "",
                    summary.byHealth.offline
                      ? `${summary.byHealth.offline} offline`
                      : "",
                    summary.byHealth.error ? `${summary.byHealth.error} error` : "",
                  ]
                    .filter(Boolean)
                    .join(" · ") || "no servers yet"
                }
              />
              <StatTile
                label="Avg CPU"
                value={summary.avgCpu === null ? "—" : formatPercent(summary.avgCpu, 1)}
                tone={
                  summary.avgCpu !== null && summary.avgCpu >= 80
                    ? "red"
                    : summary.avgCpu !== null && summary.avgCpu >= 60
                      ? "amber"
                      : "default"
                }
                caption="across online servers"
              />
              <StatTile
                label="Avg memory"
                value={
                  summary.avgMemory === null ? "—" : formatPercent(summary.avgMemory, 1)
                }
                caption="across online servers"
              />
              <StatTile
                label="Network"
                value={formatRate(summary.totalRx)}
                caption={`down · up ${formatRate(summary.totalTx)}`}
                icon={<ArrowDown size={16} />}
              />
              <div
                className={`stat-tile stat-tile--${monitoring?.active && !monitoring.paused ? "mint" : "default"}`}
                data-testid="monitoring-controls"
              >
                <div className="stat-tile__head">
                  <span className="micro-label">Monitoring</span>
                </div>
                <div className="stat-tile__value mono">{monitoringLabel}</div>
                <div className="stat-tile__caption">
                  {monitoring?.active
                    ? `${monitoring.intervalSeconds}s interval · ${monitoring.serversMonitored} monitored`
                    : "not collecting"}
                </div>
                <div className="fleet-monitoring-actions">
                  {monitoring?.paused ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      leftIcon={<Play size={14} />}
                      disabled={pausedBusy}
                      data-testid="monitoring-resume"
                      onClick={() => void setPaused(false)}
                    >
                      {pausedBusy ? "Resuming…" : "Resume"}
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      size="sm"
                      leftIcon={<Pause size={14} />}
                      disabled={pausedBusy || !monitoring?.active}
                      data-testid="monitoring-pause"
                      onClick={() => void setPaused(true)}
                    >
                      {pausedBusy ? "Pausing…" : "Pause"}
                    </Button>
                  )}
                  <span className="muted small" data-testid="monitoring-state-text">
                    {monitoring?.active
                      ? monitoring.paused
                        ? "Monitoring paused"
                        : "Monitoring on"
                      : "Monitoring off"}
                  </span>
                </div>
              </div>
            </section>

            {servers.length === 0 && !firstRunDismissed && (
              <FirstRunGuide onDismissed={() => setFirstRunDismissed(true)} />
            )}

            <Card className="fleet-pulse">
              <CardHeader
                eyebrow="Fleet pulse"
                title="Average CPU over time"
                actions={
                  monitoring?.paused ? (
                    <Badge tone="neutral">Paused</Badge>
                  ) : (
                    <Badge tone={pulse.length ? "mint" : "neutral"}>
                      {pulse.length ? "Live" : "No telemetry yet"}
                    </Badge>
                  )
                }
              />
              <div className="fleet-pulse__body" data-testid="fleet-pulse">
                {pulse.length > 0 ? (
                  <AreaChart
                    height={160}
                    domain={[0, 100]}
                    formatValue={(v) => formatPercent(v, 0)}
                    summary={`Average fleet CPU: last ${formatPercent(pulse[pulse.length - 1]!.cpu, 1)}, ${pulse.length} samples.`}
                    xLabels={pulse.map((p) => new Date(p.t).toLocaleTimeString())}
                    series={[
                      {
                        id: "cpu",
                        label: "Avg CPU",
                        values: pulse.map((p) => p.cpu),
                        color: "var(--accent)",
                      },
                    ]}
                  />
                ) : (
                  <EmptyState
                    icon={<OrbitalMark size={40} />}
                    title="No telemetry yet"
                    body={
                      servers.length === 0
                        ? "Add a server to begin. Metrics appear once a server is connected and monitoring is enabled."
                        : "Waiting for the first sample from your servers."
                    }
                    compact
                  />
                )}
              </div>
            </Card>

            {servers.length > 0 && (
              <div className="filter-bar" role="group" aria-label="Fleet filters">
                <div className="filter-bar__search">
                  <Search size={14} aria-hidden="true" />
                  <Input
                    type="search"
                    placeholder="Search servers…"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    aria-label="Search servers"
                    data-testid="overview-search"
                  />
                </div>
                <Select
                  label="Status filter"
                  hideLabel
                  value={statusFilter}
                  onChange={setStatusFilter}
                  options={[
                    { value: "all", label: "All statuses" },
                    { value: "nominal", label: "Nominal" },
                    { value: "strained", label: "Strained" },
                    { value: "critical", label: "Critical" },
                    { value: "connecting", label: "Connecting" },
                    { value: "offline", label: "Offline" },
                    { value: "error", label: "Error" },
                    { value: "online", label: "Online" },
                  ]}
                  className="toolbar__select"
                />
                <span data-testid="overview-status-filter" hidden>
                  {statusFilter}
                </span>
                <Select
                  label="Sort servers"
                  hideLabel
                  value={sort}
                  onChange={(v) => setSort(v as FleetSortKey)}
                  options={[
                    { value: "health", label: "Sort: Health" },
                    { value: "name", label: "Sort: Name" },
                    { value: "cpu", label: "Sort: CPU" },
                    { value: "memory", label: "Sort: Memory" },
                  ]}
                  className="toolbar__select"
                />
                {groups.length > 0 && (
                  <div className="filter-bar__chips" aria-label="Group filter">
                    {groups
                      .filter((g) => servers.some((s) => s.groupIds.includes(g.id)))
                      .map((g) => (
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
                            prev.includes(t)
                              ? prev.filter((x) => x !== t)
                              : [...prev, t],
                          )
                        }
                      >
                        {t}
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
            )}

            {servers.length === 0 ? (
              firstRunDismissed ? (
                <Card>
                  <EmptyState
                    icon={<OrbitalMark size={48} />}
                    title="Add your first server"
                    body="Meridian is ready. Add an SSH server to start building your fleet — no agents to install."
                    action={
                      <Button
                        variant="primary"
                        leftIcon={<Plus size={15} />}
                        data-testid="overview-add-server"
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
              ) : null
            ) : filtered.length === 0 ? (
              <Card>
                <EmptyState
                  icon={<Search size={28} />}
                  title="No servers match"
                  body="Try a different search or clear filters."
                  action={
                    <Button
                      variant="secondary"
                      data-testid="overview-clear-filters"
                      onClick={clearFilters}
                    >
                      Clear filters
                    </Button>
                  }
                />
              </Card>
            ) : (
              <div
                className={`server-grid ${density === "compact" ? "server-grid--compact" : ""}`}
                data-testid="server-card-grid"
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
                <div data-testid="overview-alerts-card">
                  {topActiveAlerts.length > 0 ? (
                    <>
                      <ul className="overview-alerts-list">
                        {topActiveAlerts.map((alert) => (
                          <li
                            key={alert.id}
                            className="overview-alert-row"
                            data-testid={`overview-alert-row-${alert.id}`}
                          >
                            <span>{alert.message}</span>
                            <span className="overview-alert-row__meta">
                              <Badge tone={severityTone(alert.severity)}>
                                {severityLabel(alert.severity)}
                              </Badge>
                              <span>{relativeTime(alert.startedAt)}</span>
                            </span>
                          </li>
                        ))}
                      </ul>
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid="overview-alerts-link"
                        onClick={() => navigate({ name: "alerts" })}
                      >
                        View all alerts
                      </Button>
                    </>
                  ) : (
                    <>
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
                    </>
                  )}
                </div>
              </Card>
              <Card>
                <CardHeader eyebrow="Automation" title="Recent script runs" />
                <div data-testid="overview-scripts-card">
                  {recentScriptBatches.length > 0 ? (
                    <>
                      <ul className="overview-alerts-list">
                        {recentScriptBatches.map((batch) => {
                          const summary = summarizeBatch(batch);
                          return (
                            <li
                              key={batch.id}
                              className="overview-script-row"
                              data-testid={`overview-script-row-${batch.id}`}
                            >
                              <span>
                                <strong>{batch.name}</strong>{" "}
                                <span className="mono muted">
                                  {scriptFirstLine(batch.command)}
                                </span>
                              </span>
                              <span className="overview-script-row__meta">
                                <Badge
                                  tone={
                                    summary.counts.failed > 0
                                      ? "red"
                                      : batch.status === "running"
                                        ? "blue"
                                        : "mint"
                                  }
                                >
                                  {batch.status === "running"
                                    ? "Running"
                                    : `${summary.counts.succeeded} succeeded`}
                                </Badge>
                                <span>
                                  {summary.counts.succeeded} succeeded ·{" "}
                                  {summary.counts.failed} failed ·{" "}
                                  {summary.counts.cancelled} cancelled
                                </span>
                                <span>{relativeTime(batch.startedAt)}</span>
                                <span>{formatRunDuration(summary.durationMs)}</span>
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid="overview-scripts-link"
                        onClick={() => navigate({ name: "scripts" })}
                      >
                        Open Scripts
                      </Button>
                    </>
                  ) : (
                    <>
                      <EmptyState
                        compact
                        icon={<Terminal size={20} />}
                        title="No script runs"
                        body="Run a script to see history here."
                      />
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid="overview-scripts-link"
                        onClick={() => navigate({ name: "scripts" })}
                      >
                        Open Scripts
                      </Button>
                    </>
                  )}
                </div>
              </Card>
              <Card>
                <CardHeader eyebrow="Quick actions" title="Actions" />
                <div className="quick-actions">
                  <Button
                    variant="secondary"
                    block
                    leftIcon={<RefreshCw size={15} />}
                    onClick={() => void refreshApp()}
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
  const runtime = useMetricsStore((s) => s.runtimeById[server.id]);
  const history = useMetricsStore((s) => s.historyById[server.id]);
  const containerOverview = useContainersStore((s) => s.overviewByServer[server.id]);
  const loadOverview = useContainersStore((s) => s.loadOverview);
  useEffect(() => {
    if (server.containersEnabled) {
      void loadOverview(server.id, { maxAgeMs: 60_000 });
    }
  }, [server.id, server.containersEnabled, loadOverview]);
  const names = groupNames(server, groups);
  const sample = runtime?.lastSample ?? null;
  const cpu = sample?.cpu.usagePercent ?? null;
  const mem = sample ? memoryPercent(sample) : null;
  const disk = sample ? worstDiskPercent(sample) : null;
  const rates = sample ? networkRates(sample) : null;
  const sparkValues = (history ?? []).map((p) => p.cpu);
  const health = runtime?.health.state ?? "offline";
  const isError = runtime?.status === "error" || health === "error";
  const needsReview = isHostKeyOrAuthError(runtime?.lastError?.code);
  const serverAlertCount = useAlertsStore(
    (s) => s.alerts.filter((a) => a.serverId === server.id && isActiveAlert(a)).length,
  );

  return (
    <Card interactive className="server-card" data-testid={`server-card-${server.id}`}>
      <div className="server-card__head">
        <button
          type="button"
          className="server-card__name"
          data-testid={`server-card-open-${server.id}`}
          onClick={() => navigate({ name: "server", id: server.id })}
        >
          <span>{server.name}</span>
        </button>
        <CopyButton text={sshCommand(server)} ariaLabel="Copy SSH command" toast />
      </div>
      <div className="server-card__host mono muted">{hostPort(server)}</div>
      {serverAlertCount > 0 && (
        <span
          className="server-alert-indicator"
          data-testid={`card-alerts-${server.id}`}
        >
          <Bell size={12} aria-hidden="true" />
          {serverAlertCount} active alert{serverAlertCount === 1 ? "" : "s"}
        </span>
      )}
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

      {!server.metricsEnabled ? (
        <div
          className="server-card__disabled"
          data-testid={`card-disabled-${server.id}`}
        >
          <Badge tone="neutral">Monitoring disabled</Badge>
          <p className="muted small">
            Enable metrics in this server&apos;s settings to collect telemetry.
          </p>
          {server.containersEnabled && containerOverview?.available && (
            <p
              className="muted small mono"
              data-testid={`card-containers-${server.id}`}
            >
              Containers {countRunning(containerOverview.containers)} /{" "}
              {containerOverview.containers.length}
            </p>
          )}
          <RuntimeDisabledAction serverId={server.id} />
        </div>
      ) : isError && runtime ? (
        <div
          className="runtime-error"
          data-testid={`card-error-${server.id}`}
          role="alert"
        >
          <HealthBadge state={health} />
          <p className="runtime-error__code mono">
            {runtime.lastError?.code ?? "ERROR"}
          </p>
          <p className="runtime-error__message small">
            {runtime.lastError?.message ?? "Connection failed."}
          </p>
          {needsReview && (
            <p className="muted small">
              Check the host key or credentials for this server.
            </p>
          )}
          <RuntimeErrorActions runtime={runtime} testIdPrefix="card" />
        </div>
      ) : (
        <>
          <div className="server-card__health">
            <HealthBadge state={health} />
            {runtime?.status === "connecting" && (
              <span className="muted small">Connecting…</span>
            )}
            {runtime?.status === "offline" && (
              <span className="muted small">
                Last seen {relativeTime(runtime.updatedAt)}
              </span>
            )}
            {!runtime && <span className="muted small">Waiting for first sample</span>}
          </div>

          {sample ? (
            <>
              <div
                className="server-card__gauges"
                data-testid={`card-gauges-${server.id}`}
              >
                <MiniGauge label="CPU" value={cpu} testId={`card-cpu-${server.id}`} />
                <MiniGauge
                  label="Memory"
                  value={mem}
                  testId={`card-memory-${server.id}`}
                />
                <MiniGauge
                  label="Disk"
                  value={disk}
                  testId={`card-disk-${server.id}`}
                />
              </div>
              <dl className="server-card__facts">
                <div>
                  <dt>Load</dt>
                  <dd className="mono" data-testid={`card-load-${server.id}`}>
                    {sample.load.one.toFixed(2)} / {sample.load.five.toFixed(2)} /{" "}
                    {sample.load.fifteen.toFixed(2)}
                  </dd>
                </div>
                <div>
                  <dt>Network</dt>
                  <dd className="mono card-network">
                    <span className="card-network__row">
                      <ArrowDown size={12} aria-hidden="true" />
                      {rates ? formatRate(rates.rx) : "—"}
                    </span>
                    <span className="card-network__row">
                      <ArrowUp size={12} aria-hidden="true" />
                      {rates ? formatRate(rates.tx) : "—"}
                    </span>
                  </dd>
                </div>
                <div>
                  <dt>Uptime</dt>
                  <dd className="mono">{formatUptime(sample.uptimeSeconds)}</dd>
                </div>
                <div>
                  <dt>OS</dt>
                  <dd data-testid={`card-os-${server.id}`}>{sample.os || "—"}</dd>
                </div>
                <div>
                  <dt>Hostname</dt>
                  <dd data-testid={`card-hostname-${server.id}`}>
                    {sample.hostname || "—"}
                  </dd>
                </div>
                {server.containersEnabled && containerOverview?.available && (
                  <div>
                    <dt>Containers</dt>
                    <dd className="mono" data-testid={`card-containers-${server.id}`}>
                      {countRunning(containerOverview.containers)} /{" "}
                      {containerOverview.containers.length}
                    </dd>
                  </div>
                )}
              </dl>
              <Sparkline
                values={sparkValues}
                width={240}
                height={36}
                filled
                label={
                  cpu === null
                    ? `${server.name} CPU sparkline, no data`
                    : `${server.name} CPU sparkline, current ${formatPercent(cpu, 1)}`
                }
              />
            </>
          ) : (
            <p className="muted small" data-testid={`card-waiting-${server.id}`}>
              {runtime?.status === "connecting"
                ? "Connecting to collect metrics…"
                : "Waiting for first sample…"}
            </p>
          )}
        </>
      )}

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
      </div>
      <div className="server-card__foot muted small">
        {runtime
          ? `Updated ${relativeTime(runtime.updatedAt)}`
          : `Added ${relativeTime(server.createdAt)}`}
      </div>
    </Card>
  );
}

function RuntimeDisabledAction({ serverId }: { serverId: string }) {
  const requestEditServer = useUiStore((s) => s.requestEditServer);
  return (
    <Button
      size="sm"
      variant="secondary"
      data-testid={`card-edit-${serverId}`}
      onClick={() => requestEditServer(serverId)}
    >
      Edit server
    </Button>
  );
}

function MiniGauge({
  label,
  value,
  testId,
}: {
  label: string;
  value: number | null;
  testId: string;
}) {
  return (
    <div className="mini-gauge" data-testid={testId}>
      <RingGauge
        value={value === null ? null : value / 100}
        size={52}
        strokeWidth={6}
        label={`${label} ${value === null ? "unknown" : formatPercent(value, 1)}`}
        color={
          value !== null && value >= 80
            ? "var(--red)"
            : value !== null && value >= 60
              ? "var(--amber)"
              : "var(--accent)"
        }
      >
        <span className="mini-gauge__value mono">
          {value === null ? "—" : `${Math.round(value)}%`}
        </span>
      </RingGauge>
      <span className="mini-gauge__label">{label}</span>
      <span className="mini-gauge__text mono" aria-hidden="true">
        {value === null ? "—" : formatPercent(value, 1)}
      </span>
    </div>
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
