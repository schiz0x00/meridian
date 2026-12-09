import { useEffect, useMemo, useState } from "react";
import {
  ArrowLeft,
  Cable,
  Container,
  FolderOpen,
  KeyRound,
  Lock,
  RefreshCw,
  Terminal,
  Unlock,
  Activity,
  Sparkles,
} from "lucide-react";
import {
  formatBytes,
  formatDateTime,
  formatPercent,
  formatRate,
  formatDuration,
  relativeTime,
} from "@shared/format";
import type {
  DiskStats,
  MetricSample,
  NetworkInterfaceStats,
  ServerSnapshot,
} from "@shared/types";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Button } from "../components/ui/Button";
import { Card, CardHeader } from "../components/ui/Card";
import { Badge } from "../components/ui/Badge";
import { Chip } from "../components/ui/Chip";
import { StatusDot } from "../components/ui/StatusDot";
import { Tabs, TabPanel, type TabItem } from "../components/ui/Tabs";
import { EmptyState } from "../components/ui/EmptyState";
import { CopyButton } from "../components/ui/CopyButton";
import { RingGauge } from "../components/ui/RingGauge";
import { AreaChart } from "../components/ui/AreaChart";
import { DataTable, type Column } from "../components/ui/DataTable";
import { Skeleton } from "../components/ui/Skeleton";
import { HealthBadge, RuntimeErrorActions } from "../components/HealthBadge";
import { CustomMetricTiles } from "../components/servers/CustomMetricTiles";
import { WakeServerButton } from "../components/WakeServerButton";
import { describeTunnel } from "../lib/networking";
import { useTunnelsStore } from "../state/tunnels";
import { ProcessTable } from "../components/ProcessTable";
import { NotFound } from "./NotFound";
import { isActiveAlert } from "../lib/alerts";
import { useAlertsStore } from "../state/alerts";
import { useAppStore } from "../state/app";
import { useUiStore } from "../state/ui";
import { useMetricsStore } from "../state/metrics";
import {
  authLabel,
  groupNames,
  hostPort,
  keyName,
  sshCommand,
  jumpServerName,
} from "../lib/server";
import {
  HISTORY_RANGES,
  formatCount,
  formatIops,
  formatTemperature,
  hiddenDiskCount,
  interfaceChoices,
  isDiskHidden,
  isHostKeyOrAuthError,
  memoryPercent,
  sliceHistoryByRange,
  visibleDisks,
  worstDisk,
  worstDiskPercent,
  type HistoryRange,
} from "../lib/fleet";
import { api, toMeridianError } from "../api/client";
import { SignInControl } from "../components/security/SignInControl";
import { buildServerInput, serverFormFromSnapshot } from "../lib/server-form";
import { Checkbox } from "../components/ui/Checkbox";
import { Select } from "../components/ui/Select";
import { ContainerPanel } from "../components/containers/ContainerPanel";

const TABS: TabItem[] = [
  { id: "overview", label: "Overview" },
  { id: "performance", label: "Performance" },
  { id: "disks", label: "Disks" },
  { id: "network", label: "Network" },
  { id: "processes", label: "Processes" },
];

export function ServerDetail({ id }: { id: string }) {
  const snapshot = useAppStore((s) => s.snapshot);
  const navigate = useUiStore((s) => s.navigate);
  const pushRecentServer = useUiStore((s) => s.pushRecentServer);
  const requestEditServer = useUiStore((s) => s.requestEditServer);
  const requestAssistantForServer = useUiStore((s) => s.requestAssistantForServer);
  const runtime = useMetricsStore((s) => s.runtimeById[id]);
  const history = useMetricsStore((s) => s.historyById[id]);
  const ensureHistory = useMetricsStore((s) => s.ensureHistory);
  const metricsRefresh = useMetricsStore((s) => s.refresh);
  const refreshing = useMetricsStore((s) => s.refreshingById[id]);
  const [tab, setTab] = useState("overview");
  const [range, setRange] = useState<HistoryRange>("all");
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const serverAlertCount = useAlertsStore(
    (s) => s.alerts.filter((a) => a.serverId === id && isActiveAlert(a)).length,
  );

  useEffect(() => {
    void ensureHistory(id);
  }, [id, ensureHistory]);

  const server = snapshot?.servers.find((s) => s.id === id);
  const sliced = useMemo(
    () => sliceHistoryByRange(history ?? [], range),
    [history, range],
  );

  if (!snapshot) return null;
  if (!server) return <NotFound />;

  const groups = snapshot.groups;
  const keys = snapshot.keys;
  const servers = snapshot.servers;
  const sample = runtime?.lastSample ?? null;
  const health = runtime?.health.state;
  const isError = runtime?.status === "error" || health === "error";
  const disabled = !server.metricsEnabled;
  const waiting = !disabled && !sample && !isError;
  const tabs: TabItem[] = server.containersEnabled
    ? [...TABS, { id: "containers", label: "Containers" }]
    : TABS;
  const showTabsCard = Boolean(sample) || server.containersEnabled;

  const cpu = sample?.cpu.usagePercent ?? null;
  const mem = sample ? memoryPercent(sample) : null;
  const disk = sample ? worstDiskPercent(sample, server.hiddenDisks) : null;

  const saveProfilePatch = async (patch: {
    hiddenDisks?: string[];
    defaultInterface?: string;
  }): Promise<void> => {
    const form = serverFormFromSnapshot(server);
    if (patch.hiddenDisks) form.hiddenDisks = patch.hiddenDisks;
    if (patch.defaultInterface !== undefined)
      form.defaultInterface = patch.defaultInterface;
    const built = buildServerInput(form, {
      isEdit: true,
      hasPassword: server.hasPassword,
      hasKeyPassphrase: server.hasKeyPassphrase,
    });
    if (!built.input) {
      setProfileError("Couldn't save those settings — check the server form.");
      return;
    }
    setProfileBusy(true);
    setProfileError(null);
    try {
      await api.updateServer(server.id, built.input, built.options);
    } catch (error) {
      setProfileError(toMeridianError(error).message);
    } finally {
      setProfileBusy(false);
    }
  };

  const subtitle = (
    <span className="server-detail__sub">
      <span className="mono">{hostPort(server)}</span> · @{server.username} ·{" "}
      {health ? (
        <HealthBadge state={health} />
      ) : (
        <StatusDot status="offline" label="Not connected" />
      )}
      {runtime?.latencyMs !== null && runtime?.latencyMs !== undefined && (
        <span className="muted"> · {Math.round(runtime.latencyMs)} ms</span>
      )}
      {runtime && (
        <span className="muted"> · updated {relativeTime(runtime.updatedAt)}</span>
      )}
      {serverAlertCount > 0 && (
        <span className="detail-alert-indicator" data-testid="detail-server-alerts">
          {" · "}
          <Badge tone="red">
            {serverAlertCount} active alert{serverAlertCount === 1 ? "" : "s"}
          </Badge>
        </span>
      )}
    </span>
  );

  return (
    <Page transitionKey={`server-${id}`}>
      <div className="detail-toolbar">
        <Button
          variant="ghost"
          leftIcon={<ArrowLeft size={15} />}
          onClick={() => navigate({ name: "servers" })}
        >
          Servers
        </Button>
      </div>

      <PageHeader
        eyebrow="Server"
        title={server.name}
        subtitle={subtitle}
        actions={
          <>
            <Button
              variant="secondary"
              leftIcon={<Terminal size={15} />}
              onClick={() => {
                pushRecentServer(server.id);
                navigate({ name: "terminal", serverId: server.id });
              }}
            >
              Terminal
            </Button>
            <Button
              variant="secondary"
              leftIcon={<FolderOpen size={15} />}
              onClick={() => {
                pushRecentServer(server.id);
                navigate({ name: "files", serverId: server.id });
              }}
            >
              Files
            </Button>
            <WakeServerButton server={server} />
            <Button
              variant="secondary"
              leftIcon={<Sparkles size={15} />}
              onClick={() => requestAssistantForServer(server.id)}
              data-testid="detail-ask-assistant"
            >
              Ask assistant
            </Button>
            <CopyButton
              text={sshCommand(server)}
              label="Copy SSH"
              variant="secondary"
            />
            <Button
              variant="secondary"
              leftIcon={<RefreshCw size={15} />}
              disabled={refreshing}
              data-testid="detail-refresh"
              onClick={() => void metricsRefresh(server.id)}
            >
              {refreshing ? "Refreshing…" : "Refresh"}
            </Button>
          </>
        }
      />

      {runtime?.needsSignIn && !(isError && !server.containersEnabled) && (
        <Card data-testid="detail-needs-sign-in">
          <span className="needs-sign-in-cell">
            <Badge tone="amber" dot>
              Sign-in needed
            </Badge>
            <SignInControl serverId={server.id} />
          </span>
          <p className="muted small">
            This server asked a sign-in question that background monitoring cannot
            answer.
          </p>
        </Card>
      )}

      <div className="page__body server-detail">
        <div className="server-detail__main">
          <section className="hero-metrics" aria-label="Live metrics">
            <MetricCard
              label="CPU"
              value={cpu}
              testId="detail-cpu"
              caption={
                sample
                  ? `${sample.cpu.coreCount} cores · load ${sample.load.one.toFixed(2)}`
                  : disabled
                    ? "Monitoring disabled"
                    : "Awaiting first sample"
              }
            />
            <MetricCard
              label="Memory"
              value={mem}
              testId="detail-memory"
              caption={
                sample
                  ? `${formatBytes(sample.memory.used)} of ${formatBytes(sample.memory.total)}`
                  : disabled
                    ? "Monitoring disabled"
                    : "Awaiting first sample"
              }
            />
            <MetricCard
              label="Disk"
              value={disk}
              testId="detail-disk"
              caption={
                sample
                  ? (() => {
                      const worst = worstDisk(sample, server.hiddenDisks);
                      return worst
                        ? `${worst.mount} · ${formatBytes(worst.used)} / ${formatBytes(worst.total)}`
                        : "no disks reported";
                    })()
                  : disabled
                    ? "Monitoring disabled"
                    : "Awaiting first sample"
              }
            />
            <Card className="hero-metric" data-testid="detail-hostname-card">
              <div className="hero-metric__meta">
                <span className="micro-label">Hostname</span>
                <span className="hero-metric__value mono" data-testid="detail-hostname">
                  {sample?.hostname ?? "—"}
                </span>
                <span className="muted small">
                  {sample ? `${sample.os} · ${sample.kernel}` : "Awaiting first sample"}
                </span>
              </div>
            </Card>
          </section>

          {disabled && !server.containersEnabled ? (
            <Card>
              <EmptyState
                icon={<Activity size={28} />}
                title="Monitoring disabled"
                body="Metrics collection is turned off for this server. Enable it in the server settings to see live telemetry."
                action={
                  <Button
                    variant="secondary"
                    data-testid="detail-edit-server"
                    onClick={() => requestEditServer(server.id)}
                  >
                    Edit server
                  </Button>
                }
              />
            </Card>
          ) : isError && runtime && !server.containersEnabled ? (
            <Card>
              <div
                className="runtime-error runtime-error--panel"
                role="alert"
                data-testid="detail-error"
              >
                {runtime.needsSignIn ? (
                  <span className="needs-sign-in-cell">
                    <Badge tone="amber" dot>
                      Sign-in needed
                    </Badge>
                    <SignInControl serverId={server.id} />
                  </span>
                ) : (
                  <HealthBadge state={runtime.health.state} />
                )}
                {!runtime.needsSignIn && (
                  <p className="runtime-error__code mono">
                    {runtime.lastError?.code ?? "ERROR"}
                  </p>
                )}
                <p>{runtime.lastError?.message ?? "Connection failed."}</p>
                {!runtime.needsSignIn &&
                  isHostKeyOrAuthError(runtime.lastError?.code) && (
                    <p className="muted small">
                      The host key or credentials need attention before monitoring can
                      continue.
                    </p>
                  )}
                <RuntimeErrorActions runtime={runtime} testIdPrefix="detail" />
              </div>
            </Card>
          ) : waiting && !server.containersEnabled ? (
            <Card data-testid="detail-loading">
              <div aria-label="Loading metrics">
                <Skeleton lines={4} />
                <p className="muted small" style={{ marginTop: 8 }}>
                  {runtime?.status === "connecting"
                    ? "Connecting…"
                    : "Waiting for first sample…"}
                </p>
              </div>
            </Card>
          ) : showTabsCard ? (
            <Card>
              <Tabs
                items={tabs}
                value={tab}
                onChange={setTab}
                label="Server sections"
                idPrefix="server-detail-tabs"
              />
              <div className="server-detail__tabbody">
                <TabPanel
                  id={`server-detail-tabs-panel-${tab}`}
                  labelledBy={`server-detail-tabs-tab-${tab}`}
                >
                  {tab === "containers" && server.containersEnabled && (
                    <div data-testid="detail-containers-tab">
                      <ContainerPanel serverId={server.id} />
                    </div>
                  )}
                  {tab !== "containers" && sample && (
                    <>
                      {tab === "overview" && (
                        <OverviewTab
                          sample={sample}
                          sliced={sliced}
                          range={range}
                          setRange={setRange}
                        />
                      )}
                      {tab === "performance" && <PerformanceTab sample={sample} />}
                      {tab === "disks" && (
                        <DisksTab
                          sample={sample}
                          server={server}
                          busy={profileBusy}
                          onToggleHidden={(mount, hidden) =>
                            void saveProfilePatch({
                              hiddenDisks: hidden
                                ? [...new Set([...server.hiddenDisks, mount])]
                                : server.hiddenDisks.filter((m) => m !== mount),
                            })
                          }
                        />
                      )}
                      {tab === "network" && (
                        <NetworkTab
                          sample={sample}
                          server={server}
                          busy={profileBusy}
                          onDefaultInterface={(iface) =>
                            void saveProfilePatch({ defaultInterface: iface })
                          }
                        />
                      )}
                      {profileError && (
                        <p
                          className="form-error"
                          role="alert"
                          data-testid="detail-profile-error"
                        >
                          {profileError}
                        </p>
                      )}
                      {tab === "processes" && (
                        <ProcessTable
                          processes={sample.processes}
                          serverId={server.id}
                        />
                      )}
                    </>
                  )}
                  {tab !== "containers" && !sample && (
                    <p className="muted small" data-testid="detail-no-sample">
                      {disabled
                        ? "Monitoring is disabled for this server."
                        : isError
                          ? "Connection failed — metrics are unavailable, but containers can still be listed when enabled."
                          : "Waiting for the first metrics sample…"}
                    </p>
                  )}
                </TabPanel>
              </div>
            </Card>
          ) : null}
        </div>

        <aside className="inspector" aria-label="Server facts">
          <Card>
            <CardHeader eyebrow="Inspector" title="Connection" />
            <dl className="facts">
              <Fact label="User" value={server.username} />
              <Fact label="Host" value={server.host} mono />
              <Fact label="Port" value={String(server.port)} mono />
              <Fact
                label="Status"
                value={
                  runtime
                    ? `${runtime.status} · ${runtime.health.state}`
                    : "Not connected"
                }
              />
              <Fact
                label="Latency"
                value={
                  runtime?.latencyMs !== null && runtime?.latencyMs !== undefined
                    ? `${Math.round(runtime.latencyMs)} ms`
                    : "—"
                }
                mono
              />
              <Fact
                label="Last updated"
                value={runtime ? formatDateTime(runtime.updatedAt) : "—"}
              />
              <Fact
                label="Auth"
                value={authLabel(server)}
                icon={
                  server.authType === "key" ? (
                    <KeyRound size={12} />
                  ) : (
                    <Lock size={12} />
                  )
                }
              />
              <Fact label="Key" value={keyName(server, keys) ?? "—"} />
              <Fact
                label="Key passphrase"
                value={server.hasKeyPassphrase ? "Set" : "Not set"}
              />
              <Fact label="Password" value={server.hasPassword ? "Saved" : "Not set"} />
              <Fact
                label="Groups"
                value={groupNames(server, groups).join(", ") || "—"}
              />
              <Fact label="Tags" value={server.tags.join(", ") || "—"} />
              <Fact label="Jump host" value={jumpServerName(server, servers) ?? "—"} />
              <Fact
                label="Proxy"
                value={server.proxyId ?? "—"}
                icon={<Cable size={12} />}
              />
              <Fact label="Terminal type" value={server.terminalType} />
              <Fact
                label="Agent forwarding"
                value={server.agentForwarding ? "On" : "Off"}
                icon={
                  server.agentForwarding ? <Unlock size={12} /> : <Lock size={12} />
                }
              />
              <Fact label="Keepalive" value={`${server.keepaliveSeconds}s`} />
              {server.wolMac && (
                <Fact label="Wake-on-LAN MAC" value={server.wolMac} mono />
              )}
              {server.wolBroadcast && (
                <Fact label="Wake-on-LAN broadcast" value={server.wolBroadcast} mono />
              )}
              <Fact
                label="Metrics"
                value={server.metricsEnabled ? "Enabled" : "Disabled"}
                icon={<Activity size={12} />}
              />
              <Fact
                label="Containers"
                value={server.containersEnabled ? server.containerRuntime : "Disabled"}
                icon={<Container size={12} />}
              />
              <Fact
                label="Default interface"
                value={server.defaultInterface ?? "Automatic"}
                mono
              />
              <Fact
                label="Hidden disks"
                value={
                  server.hiddenDisks.length > 0
                    ? `${server.hiddenDisks.length} hidden`
                    : "None"
                }
              />
              <Fact label="SFTP default dir" value={server.sftpDefaultDir} mono />
              <Fact label="Created" value={formatDateTime(server.createdAt)} />
              <Fact label="Updated" value={formatDateTime(server.updatedAt)} />
              {sample && (
                <>
                  <Fact label="Hostname" value={sample.hostname} mono />
                  <Fact label="OS" value={sample.os} />
                  <Fact label="Kernel" value={sample.kernel} mono />
                  <Fact label="Arch" value={sample.arch} mono />
                  <Fact label="Uptime" value={formatDuration(sample.uptimeSeconds)} />
                  <Fact label="CPU model" value={sample.cpu.model || "—"} />
                  <Fact label="Cores" value={String(sample.cpu.coreCount)} mono />
                  {sample.cpu.temperatureC !== undefined && (
                    <Fact
                      label="Temperature"
                      value={formatTemperature(sample.cpu.temperatureC)}
                      mono
                    />
                  )}
                </>
              )}
            </dl>
            {server.tags.length > 0 && (
              <div className="facts__tags">
                {server.tags.map((t) => (
                  <Chip key={t}>{t}</Chip>
                ))}
              </div>
            )}
            {server.notes && <p className="facts__notes">{server.notes}</p>}
            <Badge tone="neutral">{server.terminalType}</Badge>
          </Card>
          <Card>
            <CardHeader eyebrow="SSH" title="Connect" />
            <p className="muted small">
              Copy the SSH command to connect from a terminal.
            </p>
            <div className="ssh-command mono" data-testid="ssh-command">
              {sshCommand(server)}
            </div>
            <CopyButton
              text={sshCommand(server)}
              label="Copy SSH command"
              variant="secondary"
            />
          </Card>
          <ServerTunnels serverId={server.id} serverName={server.name} />
        </aside>
      </div>
    </Page>
  );
}

/** Compact tunnels section for this server, with Start/Stop. */
function ServerTunnels({
  serverId,
  serverName,
}: {
  serverId: string;
  serverName: string;
}) {
  const allTunnels = useTunnelsStore((s) => s.tunnels);
  const tunnels = useMemo(
    () => allTunnels.filter((t) => t.serverId === serverId),
    [allTunnels, serverId],
  );
  const busy = useTunnelsStore((s) => s.busy);
  const rowErrors = useTunnelsStore((s) => s.rowErrors);
  const loaded = useTunnelsStore((s) => s.loaded);
  const load = useTunnelsStore((s) => s.load);
  const navigate = useUiStore((s) => s.navigate);
  const requestNewTunnelForServer = useUiStore((s) => s.requestNewTunnelForServer);

  useEffect(() => {
    if (!loaded) void load();
  }, [loaded, load]);

  return (
    <Card data-testid="detail-tunnels">
      <CardHeader
        eyebrow="Operate"
        title="Tunnels"
        actions={
          <>
            <Button
              variant="secondary"
              size="sm"
              data-testid="detail-new-tunnel"
              onClick={() => requestNewTunnelForServer(serverId)}
            >
              New tunnel
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => navigate({ name: "tunnels" })}
            >
              All tunnels
            </Button>
          </>
        }
      />
      {tunnels.length === 0 ? (
        <p className="muted small">No tunnels for this server yet.</p>
      ) : (
        <ul className="detail-tunnels-list">
          {tunnels.map((t) => {
            const isBusy = Boolean(busy[t.id]);
            const running =
              t.runtime.state === "running" || t.runtime.state === "starting";
            const errText =
              rowErrors[t.id] ??
              (t.runtime.state === "error" ? t.runtime.error : undefined);
            return (
              <li
                key={t.id}
                className="detail-tunnel-row"
                data-testid={`detail-tunnel-${t.id}`}
              >
                <span className="detail-tunnel-row__main">
                  <span>
                    {t.name}{" "}
                    <Badge
                      tone={
                        t.runtime.state === "running"
                          ? "mint"
                          : t.runtime.state === "error"
                            ? "red"
                            : t.runtime.state === "starting"
                              ? "blue"
                              : "neutral"
                      }
                      dot
                    >
                      {t.runtime.state}
                    </Badge>{" "}
                    {t.exposed && (
                      <span
                        className="net-exposed-badge"
                        data-testid={`detail-tunnel-exposed-${t.id}`}
                      >
                        Exposed
                      </span>
                    )}
                  </span>
                  <span className="muted small mono">
                    {describeTunnel(t, serverName)}
                  </span>
                  {errText && (
                    <span className="net-row-error" role="alert">
                      {errText}
                    </span>
                  )}
                </span>
                {running ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={isBusy}
                    disabled={isBusy}
                    data-testid={`detail-tunnel-stop-${t.id}`}
                    onClick={() => void useTunnelsStore.getState().stop(t.id)}
                  >
                    Stop
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={isBusy}
                    disabled={isBusy}
                    data-testid={`detail-tunnel-start-${t.id}`}
                    onClick={() => void useTunnelsStore.getState().start(t.id)}
                  >
                    Start
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

function MetricCard({
  label,
  value,
  caption,
  testId,
}: {
  label: string;
  value: number | null;
  caption: string;
  testId: string;
}) {
  return (
    <Card className="hero-metric" data-testid={testId}>
      <RingGauge
        value={value === null ? null : value / 100}
        size={96}
        strokeWidth={8}
        label={`${label} ${value === null ? "unknown" : formatPercent(value, 1)}`}
        color={
          value !== null && value >= 80
            ? "var(--red)"
            : value !== null && value >= 60
              ? "var(--amber)"
              : "var(--accent)"
        }
      />
      <div className="hero-metric__meta">
        <span className="micro-label">{label}</span>
        <span className="hero-metric__value mono">
          {value === null ? "—" : formatPercent(value, 1)}
        </span>
        <span className="muted small">{caption}</span>
      </div>
    </Card>
  );
}

type Sample = MetricSample;

function OverviewTab({
  sample,
  sliced,
  range,
  setRange,
}: {
  sample: Sample;
  sliced: ReturnType<typeof sliceHistoryByRange>;
  range: HistoryRange;
  setRange: (r: HistoryRange) => void;
}) {
  const xLabels = sliced.map((p) => new Date(p.t).toLocaleTimeString());
  const pct = (v: number): string => formatPercent(v, 0);
  return (
    <div data-testid="detail-overview-tab">
      <div className="detail-range" role="group" aria-label="History range">
        {HISTORY_RANGES.map((r) => (
          <button
            key={r.id}
            type="button"
            className={range === r.id ? "seg seg--active" : "seg"}
            aria-pressed={range === r.id}
            data-testid={`history-range-${r.id}`}
            onClick={() => setRange(r.id)}
          >
            {r.label}
          </button>
        ))}
      </div>
      <dl className="facts facts--grid" data-testid="detail-system-info">
        <Fact label="Hostname" value={sample.hostname} mono />
        <Fact label="OS" value={sample.os} />
        <Fact label="Kernel" value={sample.kernel} mono />
        <Fact label="Arch" value={sample.arch} mono />
        <Fact label="Uptime" value={formatDuration(sample.uptimeSeconds)} />
        <Fact label="CPU model" value={sample.cpu.model || "—"} />
        <Fact label="Cores" value={String(sample.cpu.coreCount)} mono />
        {sample.cpu.temperatureC !== undefined && (
          <Fact
            label="Temperature"
            value={formatTemperature(sample.cpu.temperatureC)}
            mono
          />
        )}
      </dl>
      <CustomMetricTiles custom={sample.custom} />
      <ChartBlock
        title="CPU usage"
        testId="chart-cpu"
        series={[
          {
            id: "cpu",
            label: "CPU",
            values: sliced.map((p) => p.cpu),
            color: "var(--accent)",
          },
        ]}
        xLabels={xLabels}
        formatValue={pct}
        domain={[0, 100]}
      />
      <ChartBlock
        title="Memory usage"
        testId="chart-memory"
        series={[
          {
            id: "mem",
            label: "Memory",
            values: sliced.map((p) => p.memory),
            color: "var(--mint)",
          },
        ]}
        xLabels={xLabels}
        formatValue={pct}
        domain={[0, 100]}
      />
      <ChartBlock
        title="Network throughput"
        testId="chart-network"
        series={[
          {
            id: "rx",
            label: "Download",
            values: sliced.map((p) => p.netRx),
            color: "var(--blue)",
          },
          {
            id: "tx",
            label: "Upload",
            values: sliced.map((p) => p.netTx),
            color: "var(--amber)",
          },
        ]}
        xLabels={xLabels}
        formatValue={(v) => formatRate(v)}
      />
      <ChartBlock
        title="Disk throughput"
        testId="chart-disk"
        series={[
          {
            id: "read",
            label: "Read",
            values: sliced.map((p) => p.diskRead),
            color: "var(--violet)",
          },
          {
            id: "write",
            label: "Write",
            values: sliced.map((p) => p.diskWrite),
            color: "var(--accent)",
          },
        ]}
        xLabels={xLabels}
        formatValue={(v) => formatRate(v)}
      />
      {sample.gpus.length > 0 && (
        <section aria-label="GPUs" data-testid="detail-gpus">
          <h3>GPUs</h3>
          {sample.gpus.map((gpu) => (
            <div key={gpu.index} className="gpu-card">
              <strong>
                {gpu.name} <span className="muted small">#{gpu.index}</span>
              </strong>
              <span className="mono">
                {formatPercent(gpu.utilizationPercent, 1)} used
              </span>
              <span className="mono">
                {formatBytes(gpu.memoryUsed)} / {formatBytes(gpu.memoryTotal)}
              </span>
              {gpu.temperatureC !== undefined && (
                <span className="mono">{formatTemperature(gpu.temperatureC)}</span>
              )}
              {gpu.processes.length > 0 && (
                <ul className="muted small">
                  {gpu.processes.map((p) => (
                    <li key={p.pid} className="mono">
                      {p.pid} {p.name} — {formatBytes(p.memoryUsed)}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </section>
      )}
    </div>
  );
}

function ChartBlock({
  title,
  series,
  xLabels,
  formatValue,
  domain,
  testId,
}: {
  title: string;
  series: { id: string; label: string; values: number[]; color: string }[];
  xLabels: string[];
  formatValue: (v: number) => string;
  domain?: [number, number];
  testId: string;
}) {
  const last = series[0]?.values[series[0].values.length - 1];
  return (
    <div className="detail-chart" data-testid={testId}>
      <h2 className="detail-chart__title">{title}</h2>
      <AreaChart
        series={series}
        xLabels={xLabels}
        height={150}
        formatValue={formatValue}
        domain={domain}
        summary={`${title}: last ${last !== undefined ? formatValue(last) : "no data"}, ${series[0]?.values.length ?? 0} samples.`}
        emptyLabel="No history yet"
      />
    </div>
  );
}

function BreakdownBar({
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
    <div className="breakdown-row">
      <span className="breakdown-row__label">{label}</span>
      <div
        className="breakdown-row__track"
        role="img"
        aria-label={`${label}: ${display} (${pct.toFixed(1)}%)`}
      >
        <div className="breakdown-row__fill" style={{ width: `${pct}%` }} />
      </div>
      <span className="mono breakdown-row__value">{display}</span>
    </div>
  );
}

function PerformanceTab({ sample }: { sample: Sample }) {
  const b = sample.cpu.breakdown;
  const mem = sample.memory;
  return (
    <div data-testid="detail-performance-tab">
      <h3>Per-core usage</h3>
      <div data-testid="core-usage" className="core-grid">
        {sample.cpu.cores.map((core, i) => (
          <BreakdownBar
            key={i}
            label={`Core ${i}`}
            value={core}
            max={100}
            display={formatPercent(core, 1)}
          />
        ))}
        {sample.cpu.cores.length === 0 && <p className="muted small">No core data.</p>}
      </div>
      <h3>CPU breakdown</h3>
      <div data-testid="cpu-breakdown">
        {(
          [
            ["User", b.user],
            ["System", b.system],
            ["IO wait", b.iowait],
            ["Nice", b.nice],
            ["IRQ", b.irq],
            ["SoftIRQ", b.softirq],
            ["Steal", b.steal],
            ["Idle", b.idle],
          ] as const
        ).map(([label, v]) => (
          <BreakdownBar
            key={label}
            label={label}
            value={v}
            max={100}
            display={formatPercent(v, 1)}
          />
        ))}
      </div>
      <h3>Memory breakdown</h3>
      <div data-testid="memory-breakdown">
        <BreakdownBar
          label="Used"
          value={mem.used}
          max={mem.total}
          display={formatBytes(mem.used)}
        />
        <BreakdownBar
          label="Buffers"
          value={mem.buffers}
          max={mem.total}
          display={formatBytes(mem.buffers)}
        />
        <BreakdownBar
          label="Cached"
          value={mem.cached}
          max={mem.total}
          display={formatBytes(mem.cached)}
        />
        <BreakdownBar
          label="Free"
          value={mem.free}
          max={mem.total}
          display={formatBytes(mem.free)}
        />
        <BreakdownBar
          label="Swap used"
          value={mem.swapUsed}
          max={mem.swapTotal}
          display={`${formatBytes(mem.swapUsed)} / ${formatBytes(mem.swapTotal)}`}
        />
        <p className="muted small">
          Available {formatBytes(mem.available)} of {formatBytes(mem.total)}
        </p>
      </div>
    </div>
  );
}

function DisksTab({
  sample,
  server,
  busy,
  onToggleHidden,
}: {
  sample: Sample;
  server: ServerSnapshot;
  busy: boolean;
  onToggleHidden: (mount: string, hidden: boolean) => void;
}) {
  const [showHidden, setShowHidden] = useState(false);
  const hiddenCount = hiddenDiskCount(sample, server.hiddenDisks);
  const shownDisks = showHidden
    ? sample.disks
    : visibleDisks(sample, server.hiddenDisks);
  const columns: Column<DiskStats>[] = [
    {
      key: "visible",
      header: "Show",
      width: "52px",
      className: "disk-visible-col",
      render: (d) => {
        const hidden = isDiskHidden(d, server.hiddenDisks);
        return (
          <span data-testid={`disk-visible-${d.mount}`}>
            <Checkbox
              label={<span className="sr-only">Show {d.mount} on cards</span>}
              checked={!hidden}
              disabled={busy}
              onChange={(checked) => onToggleHidden(d.mount, !checked)}
            />
          </span>
        );
      },
    },
    {
      key: "device",
      header: "Device",
      sortable: true,
      sortValue: (d) => d.device,
      render: (d) => <span className="mono">{d.device}</span>,
    },
    {
      key: "mount",
      header: "Mount",
      sortable: true,
      sortValue: (d) => d.mount,
      render: (d) => <span className="mono">{d.mount}</span>,
    },
    {
      key: "filesystem",
      header: "Filesystem",
      render: (d) => d.filesystem || "—",
      secondary: true,
    },
    {
      key: "size",
      header: "Size",
      numeric: true,
      sortable: true,
      sortValue: (d) => d.total,
      render: (d) => <span className="mono">{formatBytes(d.total)}</span>,
    },
    {
      key: "used",
      header: "Used",
      numeric: true,
      sortable: true,
      sortValue: (d) => d.used,
      render: (d) => <span className="mono">{formatBytes(d.used)}</span>,
    },
    {
      key: "usage",
      header: "Usage",
      sortable: true,
      sortValue: (d) => d.usagePercent,
      render: (d) => (
        <span className="disk-usage">
          <span
            className="disk-usage__track"
            role="img"
            aria-label={`${d.device} ${formatPercent(d.usagePercent, 1)} used`}
          >
            <span
              className="disk-usage__fill"
              style={{ width: `${Math.max(0, Math.min(100, d.usagePercent))}%` }}
            />
          </span>
          <span className="mono">{formatPercent(d.usagePercent, 1)}</span>
        </span>
      ),
    },
    {
      key: "read",
      header: "Read",
      numeric: true,
      sortable: true,
      sortValue: (d) => d.readBytesPerSecond,
      render: (d) => <span className="mono">{formatRate(d.readBytesPerSecond)}</span>,
    },
    {
      header: "Write",
      key: "write",
      numeric: true,
      sortable: true,
      sortValue: (d) => d.writeBytesPerSecond,
      render: (d) => <span className="mono">{formatRate(d.writeBytesPerSecond)}</span>,
    },
    {
      key: "iops",
      header: "IOPS",
      numeric: true,
      render: (d) => (
        <span className="mono">
          {formatIops(d.readIops)} / {formatIops(d.writeIops)}
        </span>
      ),
    },
  ];
  return (
    <div data-testid="detail-disks-tab">
      <div className="form-stack" data-testid="disk-visibility-controls">
        <p className="muted small">
          Use the Show column to choose which mounted filesystems appear on cards and in
          disk figures.
        </p>
        {hiddenCount > 0 && (
          <div data-testid="detail-hidden-disks">
            <Button
              variant="secondary"
              size="sm"
              aria-expanded={showHidden}
              data-testid="detail-hidden-disks-toggle"
              onClick={() => setShowHidden((v) => !v)}
            >
              {hiddenCount} hidden — {showHidden ? "hide them" : "show them"}
            </Button>
          </div>
        )}
      </div>
      <DataTable
        columns={columns}
        rows={shownDisks}
        rowKey={(d) => `${d.device}-${d.mount}`}
        rowClassName={(d) =>
          isDiskHidden(d, server.hiddenDisks) ? "disk-row--hidden" : ""
        }
        caption="Disks"
        initialSort={{ key: "usage", direction: "desc" }}
        empty="No disks reported."
      />
    </div>
  );
}

function NetworkTab({
  sample,
  server,
  busy,
  onDefaultInterface,
}: {
  sample: Sample;
  server: ServerSnapshot;
  busy: boolean;
  onDefaultInterface: (iface: string) => void;
}) {
  const columns: Column<NetworkInterfaceStats>[] = [
    {
      key: "name",
      header: "Interface",
      sortable: true,
      sortValue: (i) => i.name,
      render: (i) => (
        <span className="mono">
          {i.name}
          {(server.defaultInterface
            ? server.defaultInterface === i.name
            : sample.network.defaultInterface === i.name) && (
            <Badge tone="blue">default</Badge>
          )}
        </span>
      ),
    },
    {
      key: "addresses",
      header: "Addresses",
      render: (i) => <span className="mono">{i.addresses.join(", ") || "—"}</span>,
    },
    {
      key: "state",
      header: "State",
      sortable: true,
      sortValue: (i) => (i.up ? "up" : "down"),
      render: (i) => (i.up ? "up" : "down"),
    },
    {
      key: "rx",
      header: "Rx rate",
      numeric: true,
      sortable: true,
      sortValue: (i) => i.rxBytesPerSecond,
      render: (i) => <span className="mono">{formatRate(i.rxBytesPerSecond)}</span>,
    },
    {
      key: "tx",
      header: "Tx rate",
      numeric: true,
      sortable: true,
      sortValue: (i) => i.txBytesPerSecond,
      render: (i) => <span className="mono">{formatRate(i.txBytesPerSecond)}</span>,
    },
    {
      key: "totals",
      header: "Totals",
      numeric: true,
      render: (i) => (
        <span className="mono">
          {formatBytes(i.rxBytes)} / {formatBytes(i.txBytes)}
        </span>
      ),
      secondary: true,
    },
    {
      key: "errors",
      header: "Errors",
      numeric: true,
      render: (i) => (
        <span className="mono">
          {i.rxErrors} / {i.txErrors}
        </span>
      ),
      secondary: true,
    },
  ];
  const p = sample.protocols;
  return (
    <div data-testid="detail-network-tab">
      <div className="form-stack" data-testid="network-interface-controls">
        <Select
          label="Default network interface"
          value={server.defaultInterface ?? ""}
          onChange={(v) => onDefaultInterface(v)}
          disabled={busy}
          testId="detail-default-interface"
          options={[
            { value: "", label: "Automatic" },
            ...interfaceChoices(sample).map((name) => ({ value: name, label: name })),
          ]}
        />
        <p className="muted small">
          {busy
            ? "Saving…"
            : server.defaultInterface
              ? `Cards show traffic for ${server.defaultInterface}.`
              : `Automatic uses the route default${sample.network.defaultInterface ? ` (${sample.network.defaultInterface})` : ""}.`}
        </p>
      </div>
      <DataTable
        columns={columns}
        rows={sample.network.interfaces}
        rowKey={(i) => i.name}
        caption="Network interfaces"
        empty="No interfaces reported."
      />
      <h3>Protocol counters</h3>
      <dl className="facts facts--grid" data-testid="protocol-counters">
        <Fact label="TCP established" value={formatCount(p.tcp.established)} mono />
        <Fact label="TCP time-wait" value={formatCount(p.tcp.timeWait)} mono />
        <Fact label="TCP retransmits" value={formatCount(p.tcp.retransmits)} mono />
        <Fact
          label="TCP retransmit %"
          value={formatPercent(p.tcp.retransmitPercent, 2)}
          mono
        />
        <Fact label="UDP in" value={formatCount(p.udp.inDatagrams)} mono />
        <Fact label="UDP out" value={formatCount(p.udp.outDatagrams)} mono />
        <Fact label="IP in" value={formatCount(p.ip.inReceives)} mono />
        <Fact label="IP out" value={formatCount(p.ip.outRequests)} mono />
        <Fact label="ICMP in" value={formatCount(p.icmp.inMsgs)} mono />
        <Fact label="ICMP out" value={formatCount(p.icmp.outMsgs)} mono />
      </dl>
    </div>
  );
}

function Fact({
  label,
  value,
  mono,
  icon,
}: {
  label: string;
  value: string;
  mono?: boolean;
  icon?: React.ReactNode;
}) {
  return (
    <div className="fact">
      <dt className="fact__label">
        {icon}
        {label}
      </dt>
      <dd className={`fact__value ${mono ? "mono" : ""}`}>{value}</dd>
    </div>
  );
}
