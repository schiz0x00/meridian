import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  Bell,
  Download,
  LayoutGrid,
  LayoutList,
  ListFilter,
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
import {
  formatBytes,
  formatPercent,
  formatRate,
  formatUptime,
  relativeTime,
} from "@shared/format";
import type { Group, MetricHistoryPoint, ServerSnapshot } from "@shared/types";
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
import { SignInControl } from "../components/security/SignInControl";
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
  hiddenDiskCount,
  isDiskHidden,
  isHostKeyOrAuthError,
  loadRingFractions,
  memoryPercent,
  networkRates,
  recallFleetFilters,
  rememberFleetFilters,
  sortServers,
  summarizeFleet,
  visibleDisks,
  worstDisk,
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

  const rememberedFilters = recallFleetFilters("overview");
  const [query, setQuery] = useState(rememberedFilters.query);
  const [activeGroups, setActiveGroups] = useState<string[]>(
    rememberedFilters.groupIds,
  );
  const [activeTags, setActiveTags] = useState<string[]>(rememberedFilters.tags);
  const [statusFilter, setStatusFilter] = useState(rememberedFilters.status || "all");
  const [sort, setSort] = useState<FleetSortKey>(
    (rememberedFilters.sort as FleetSortKey) || "health",
  );
  useEffect(() => {
    rememberFleetFilters("overview", {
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
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filtersRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!filtersOpen) return;
    const onDown = (event: MouseEvent): void => {
      if (!filtersRef.current?.contains(event.target as Node)) setFiltersOpen(false);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setFiltersOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [filtersOpen]);
  const [density, setDensity] = useDensity();
  const [firstRunDismissed, setFirstRunDismissed] = useState(isFirstRunDismissed);
  const wide = useMediaQuery("(min-width: 1400px)");
  /* Short windows: shrink the pulse chart so the first server card
     starts in the first screen (T11b R1). */
  const shortViewport = useMediaQuery("(max-height: 760px)");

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

  // Only current servers that have samples feed the fleet pulse, so
  // unreachable/never-connected entries cannot dilute or blank it.
  const pulseHistory = useMemo(() => {
    const out: Record<string, MetricHistoryPoint[]> = {};
    for (const s of servers) {
      const h = historyById[s.id];
      if (h && h.length > 0) out[s.id] = h;
    }
    return out;
  }, [servers, historyById]);
  const pulse = useMemo(() => fleetPulseSeries(pulseHistory), [pulseHistory]);
  const pulseMax = pulse.reduce((m, p) => Math.max(m, p.cpu), 0);
  // Keep a low-CPU fleet's line visible instead of glued to the axis of a
  // fixed 0–100 domain, while preserving the percent scale when it matters.
  const pulseDomainMax = pulseMax <= 10 ? 10 : Math.min(100, Math.ceil(pulseMax));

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
                <div className="monitoring-value-row">
                  <div className="stat-tile__value mono">{monitoringLabel}</div>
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
                </div>
                <div className="stat-tile__caption">
                  {monitoring?.active
                    ? `${monitoring.intervalSeconds}s interval · ${monitoring.serversMonitored} monitored`
                    : "not collecting"}
                  {/* State text for tests/AT; the visible value above
                      (On/Off/Paused) already conveys the same state. */}
                  <span data-testid="monitoring-state-text" className="sr-only">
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
                    height={shortViewport ? 96 : 160}
                    domain={[0, pulseDomainMax]}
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
              <>
                <div
                  className="filter-bar filter-bar--single"
                  role="group"
                  aria-label="Fleet filters"
                >
                  <div className="filter-bar__search">
                    <Search size={14} aria-hidden="true" />
                    <Input
                      type="search"
                      placeholder="Search…"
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
                  {(groups.length > 0 || allTags.length > 0) && (
                    <div className="filters-popover-wrap" ref={filtersRef}>
                      <Button
                        variant="secondary"
                        size="sm"
                        leftIcon={<ListFilter size={14} />}
                        aria-haspopup="dialog"
                        aria-expanded={filtersOpen}
                        data-testid="overview-filters-button"
                        onClick={() => setFiltersOpen((v) => !v)}
                      >
                        Filters
                        {activeGroups.length + activeTags.length > 0 && (
                          <span
                            className="filter-count-badge"
                            data-testid="overview-filters-count"
                          >
                            {activeGroups.length + activeTags.length}
                          </span>
                        )}
                      </Button>
                      {filtersOpen && (
                        <div
                          className="filters-popover"
                          role="dialog"
                          aria-label="Group and tag filters"
                          data-testid="overview-filters-popover"
                        >
                          {groups.length > 0 && (
                            <>
                              <span className="micro-label">Groups</span>
                              <div
                                className="filter-bar__chips"
                                aria-label="Group filter"
                              >
                                {groups
                                  .filter((g) =>
                                    servers.some((s) => s.groupIds.includes(g.id)),
                                  )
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
                            </>
                          )}
                          {allTags.length > 0 && (
                            <>
                              <span className="micro-label">Tags</span>
                              <div
                                className="filter-bar__chips"
                                aria-label="Tag filter"
                              >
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
                            </>
                          )}
                          {(activeGroups.length > 0 || activeTags.length > 0) && (
                            <Button
                              variant="ghost"
                              size="sm"
                              data-testid="overview-filters-clear"
                              onClick={() => {
                                setActiveGroups([]);
                                setActiveTags([]);
                              }}
                            >
                              Clear group/tag filters
                            </Button>
                          )}
                        </div>
                      )}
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
                {hasActiveFilters && (
                  <div
                    className="filter-bar filter-bar--active"
                    role="group"
                    aria-label="Active filters"
                  >
                    <div
                      className="filter-bar__chips"
                      data-testid="overview-active-filters"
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
                          {statusFilter}
                        </Chip>
                      )}
                    </div>
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid="overview-clear-active-filters"
                      onClick={clearFilters}
                    >
                      Clear filters
                    </Button>
                  </div>
                )}
              </>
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
                  testId="overview-filter-empty"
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
  const sampleTimestamp = runtime?.lastSample?.timestamp ?? null;
  useEffect(() => {
    if (server.containersEnabled) {
      void loadOverview(server.id, { maxAgeMs: 55_000 });
    }
    // Re-runs on each metrics sample (the existing auto-refresh); the
    // 55 s max-age in the containers store throttles the actual fetches.
  }, [server.id, server.containersEnabled, loadOverview, sampleTimestamp]);
  const [metric, setMetric] = useState<CardMetric>(() => readCardMetric(server.id));
  const [showHiddenDisks, setShowHiddenDisks] = useState(false);
  const changeMetric = (m: CardMetric): void => {
    setMetric(m);
    writeCardMetric(server.id, m);
  };
  const names = groupNames(server, groups);
  const sample = runtime?.lastSample ?? null;
  const cpu = sample?.cpu.usagePercent ?? null;
  const mem = sample ? memoryPercent(sample) : null;
  const disk = sample ? worstDiskPercent(sample, server.hiddenDisks) : null;
  const hiddenCount = sample ? hiddenDiskCount(sample, server.hiddenDisks) : 0;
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
          {runtime.needsSignIn ? (
            <span className="needs-sign-in-cell">
              <Badge tone="amber" dot>
                Sign-in needed
              </Badge>
              <SignInControl serverId={server.id} />
            </span>
          ) : (
            <HealthBadge state={health} />
          )}
          {!runtime.needsSignIn && (
            <p className="runtime-error__code mono">
              {runtime.lastError?.code ?? "ERROR"}
            </p>
          )}
          <p className="runtime-error__message small">
            {runtime.lastError?.message ?? "Connection failed."}
          </p>
          {!runtime.needsSignIn && needsReview && (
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
            {sample && (
              <div
                className="segmented-control card-metric-seg"
                role="group"
                aria-label={`Focus metric for ${server.name}`}
              >
                {CARD_METRIC_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={metric === opt.value ? "seg seg--active" : "seg"}
                    aria-pressed={metric === opt.value}
                    aria-label={opt.label}
                    title={opt.label}
                    data-testid={`card-metric-${opt.value}-${server.id}`}
                    onClick={() => changeMetric(opt.value)}
                  >
                    {opt.short}
                  </button>
                ))}
              </div>
            )}
          </div>

          {sample ? (
            <>
              <div
                className="server-card__gauges"
                data-testid={`card-gauges-${server.id}`}
              >
                <MiniGauge
                  label="CPU"
                  value={cpu}
                  testId={`card-cpu-${server.id}`}
                  size={44}
                />
                <MiniGauge
                  label="Memory"
                  value={mem}
                  testId={`card-memory-${server.id}`}
                  size={44}
                />
                <MiniGauge
                  label="Disk"
                  value={disk}
                  testId={`card-disk-${server.id}`}
                  size={44}
                />
              </div>
              <div className="card-focus" data-testid={`card-focus-${server.id}`}>
                <CardMetricPanel
                  server={server}
                  metric={metric}
                  sparkValues={sparkValues}
                  testId={`card-metric-panel-${server.id}`}
                />
              </div>
              {hiddenCount > 0 && (
                <div data-testid={`card-hidden-disks-${server.id}`}>
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-expanded={showHiddenDisks}
                    data-testid={`card-hidden-disks-toggle-${server.id}`}
                    onClick={() => setShowHiddenDisks((v) => !v)}
                  >
                    {hiddenCount} hidden
                  </Button>
                  {showHiddenDisks && sample && (
                    <ul className="muted small mono" aria-label="Hidden disks">
                      {sample.disks
                        .filter((d) => isDiskHidden(d, server.hiddenDisks))
                        .map((d) => (
                          <li key={`${d.device}-${d.mount}`}>
                            {d.mount} ({d.device}) — {formatPercent(d.usagePercent, 1)}{" "}
                            used
                          </li>
                        ))}
                    </ul>
                  )}
                </div>
              )}
              <dl className="server-card__facts">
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
  size = 52,
}: {
  label: string;
  value: number | null;
  testId: string;
  size?: number;
}) {
  return (
    <div className="mini-gauge" data-testid={testId}>
      <RingGauge
        value={value === null ? null : value / 100}
        size={size}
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

/* -------------------------------------------------------------------------- */
/* Per-card metric switcher (B14) + load rings (B5)                            */
/* -------------------------------------------------------------------------- */

type CardMetric = "cpu" | "load" | "memory" | "network" | "disk";

const CARD_METRICS: readonly CardMetric[] = [
  "cpu",
  "load",
  "memory",
  "network",
  "disk",
];

const CARD_METRIC_OPTIONS: { value: CardMetric; label: string; short: string }[] = [
  { value: "cpu", label: "CPU", short: "CPU" },
  { value: "load", label: "Load", short: "Load" },
  { value: "memory", label: "Memory + swap", short: "Mem" },
  { value: "network", label: "Network traffic", short: "Net" },
  { value: "disk", label: "Disk totals", short: "Disk" },
];

function readCardMetric(serverId: string): CardMetric {
  try {
    const v = window.localStorage.getItem(`meridian.cardMetric.${serverId}`);
    return (CARD_METRICS as readonly string[]).includes(v ?? "")
      ? (v as CardMetric)
      : "cpu";
  } catch {
    return "cpu";
  }
}

function writeCardMetric(serverId: string, metric: CardMetric): void {
  try {
    window.localStorage.setItem(`meridian.cardMetric.${serverId}`, metric);
  } catch {
    // ignore
  }
}

function FocusBar({
  label,
  value,
  max,
  display,
}: {
  label: string;
  value: number;
  max: number;
  display: string;
}) {
  const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0;
  return (
    <div className="card-focus-bar">
      <span className="card-focus-bar__label">{label}</span>
      <span
        className="card-focus-bar__track"
        role="img"
        aria-label={`${label}: ${display} (${pct.toFixed(1)}%)`}
      >
        <span className="card-focus-bar__fill" style={{ width: `${pct}%` }} />
      </span>
      <span className="mono card-focus-bar__value">{display}</span>
    </div>
  );
}

function CardMetricPanel({
  server,
  metric,
  sparkValues,
  testId,
}: {
  server: ServerSnapshot;
  metric: CardMetric;
  sparkValues: number[];
  testId: string;
}) {
  const runtime = useMetricsStore((s) => s.runtimeById[server.id]);
  const sample = runtime?.lastSample ?? null;
  if (!sample) return null;
  if (metric === "load") {
    return (
      <div data-testid={testId}>
        <LoadRings server={server} />
      </div>
    );
  }
  if (metric === "memory") {
    const m = sample.memory;
    return (
      <div className="card-focus-stack" data-testid={testId}>
        <FocusBar
          label="Used"
          value={m.used}
          max={m.total}
          display={`${formatBytes(m.used)} / ${formatBytes(m.total)}`}
        />
        <FocusBar
          label="Available"
          value={m.available}
          max={m.total}
          display={formatBytes(m.available)}
        />
        <FocusBar
          label="Swap"
          value={m.swapUsed}
          max={m.swapTotal}
          display={`${formatBytes(m.swapUsed)} / ${formatBytes(m.swapTotal)}`}
        />
      </div>
    );
  }
  if (metric === "network") {
    const configured = server.defaultInterface
      ? sample.network.interfaces.find((i) => i.name === server.defaultInterface)
      : undefined;
    const rates = networkRates(sample, server.defaultInterface);
    const rxTotal = configured
      ? configured.rxBytes
      : sample.network.interfaces
          .filter((i) => i.name !== "lo" && i.name !== "lo0")
          .reduce((sum, i) => sum + i.rxBytes, 0);
    const txTotal = configured
      ? configured.txBytes
      : sample.network.interfaces
          .filter((i) => i.name !== "lo" && i.name !== "lo0")
          .reduce((sum, i) => sum + i.txBytes, 0);
    return (
      <dl className="server-card__facts" data-testid={testId}>
        <div>
          <dt>Interface</dt>
          <dd className="mono">
            {configured
              ? configured.name
              : (server.defaultInterface ?? sample.network.defaultInterface ?? "all")}
          </dd>
        </div>
        <div>
          <dt>Down / Up</dt>
          <dd className="mono">
            {formatRate(rates.rx)} / {formatRate(rates.tx)}
          </dd>
        </div>
        <div>
          <dt>Totals</dt>
          <dd className="mono">
            {formatBytes(rxTotal)} / {formatBytes(txTotal)}
          </dd>
        </div>
      </dl>
    );
  }
  if (metric === "disk") {
    const disks = visibleDisks(sample, server.hiddenDisks);
    const total = disks.reduce((s, d) => s + d.total, 0);
    const used = disks.reduce((s, d) => s + d.used, 0);
    const read = disks.reduce((s, d) => s + d.readBytesPerSecond, 0);
    const write = disks.reduce((s, d) => s + d.writeBytesPerSecond, 0);
    const worst = worstDisk(sample, server.hiddenDisks);
    return (
      <dl className="server-card__facts" data-testid={testId}>
        <div>
          <dt>Total</dt>
          <dd className="mono">
            {formatBytes(used)} / {formatBytes(total)}
          </dd>
        </div>
        <div>
          <dt>Worst disk</dt>
          <dd className="mono">
            {worst ? `${worst.mount} · ${formatPercent(worst.usagePercent, 1)}` : "—"}
          </dd>
        </div>
        <div>
          <dt>Read / write</dt>
          <dd className="mono">
            {formatRate(read)} / {formatRate(write)}
          </dd>
        </div>
      </dl>
    );
  }
  // cpu (default): sparkline + cores/model line.
  return (
    <div className="card-focus-stack" data-testid={testId}>
      <Sparkline
        values={sparkValues}
        width={260}
        height={34}
        filled
        label={`${server.name} CPU sparkline, current ${formatPercent(sample.cpu.usagePercent, 1)}`}
      />
      <p className="muted small card-focus-line">
        <span className="mono">
          {formatPercent(sample.cpu.usagePercent, 1)} · {sample.cpu.coreCount} cores
        </span>{" "}
        · {sample.cpu.model || "—"}
      </p>
    </div>
  );
}

/** Three concentric load rings (1m inner, 5m, 15m outer) + text alternative. */
function LoadRings({ server }: { server: ServerSnapshot }) {
  const runtime = useMetricsStore((s) => s.runtimeById[server.id]);
  const sample = runtime?.lastSample ?? null;
  if (!sample) return null;
  const fractions = loadRingFractions(sample.load, sample.cpu.coreCount);
  const size = 72;
  const center = size / 2;
  const rings = [
    {
      key: "one",
      label: "1m",
      value: sample.load.one,
      frac: fractions.one,
      r: 12,
      color: "var(--accent)",
    },
    {
      key: "five",
      label: "5m",
      value: sample.load.five,
      frac: fractions.five,
      r: 21,
      color: "var(--blue)",
    },
    {
      key: "fifteen",
      label: "15m",
      value: sample.load.fifteen,
      frac: fractions.fifteen,
      r: 30,
      color: "var(--amber)",
    },
  ] as const;
  const srText = `Load average: 1 minute ${sample.load.one.toFixed(2)}, 5 minutes ${sample.load.five.toFixed(2)}, 15 minutes ${sample.load.fifteen.toFixed(2)}, on ${sample.cpu.coreCount} cores.`;
  return (
    <div className="load-rings" data-testid={`card-load-rings-${server.id}`}>
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        role="img"
        aria-label={srText}
      >
        {rings.map((ring) => {
          const c = 2 * Math.PI * ring.r;
          return (
            <g key={ring.key}>
              <circle
                cx={center}
                cy={center}
                r={ring.r}
                fill="none"
                stroke="var(--ring-track)"
                strokeWidth={5}
              />
              <circle
                cx={center}
                cy={center}
                r={ring.r}
                fill="none"
                stroke={ring.color}
                strokeWidth={5}
                strokeLinecap="round"
                strokeDasharray={`${c * ring.frac} ${c}`}
                transform={`rotate(-90 ${center} ${center})`}
                data-testid={`card-load-ring-${ring.key}-${server.id}`}
              />
            </g>
          );
        })}
      </svg>
      <dl className="load-rings__values">
        {rings.map((ring) => (
          <div key={ring.key}>
            <dt>{ring.label}</dt>
            <dd
              className="mono"
              data-testid={`card-load-ring-value-${ring.key}-${server.id}`}
            >
              {ring.value.toFixed(2)} ({Math.round(ring.frac * 100)}%)
            </dd>
          </div>
        ))}
      </dl>
      <span className="sr-only">{srText}</span>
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
