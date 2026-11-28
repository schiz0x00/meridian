import { useState } from "react";
import {
  ArrowLeft,
  Cable,
  Container,
  Cpu,
  FolderOpen,
  HardDrive,
  KeyRound,
  Lock,
  Network,
  RefreshCw,
  Terminal,
  Unlock,
  Activity,
} from "lucide-react";
import { formatDateTime } from "@shared/format";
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
import { StatTile } from "../components/ui/StatTile";
import { RingGauge } from "../components/ui/RingGauge";
import { NotFound } from "./NotFound";
import { useAppStore } from "../state/app";
import { useUiStore } from "../state/ui";
import {
  authLabel,
  groupNames,
  hostPort,
  keyName,
  sshCommand,
  jumpServerName,
} from "../lib/server";

const TABS: TabItem[] = [
  { id: "overview", label: "Overview" },
  { id: "performance", label: "Performance" },
  { id: "processes", label: "Processes" },
  { id: "containers", label: "Containers" },
  { id: "storage", label: "Storage" },
  { id: "network", label: "Network" },
];

const TAB_EMPTY: Record<string, { title: string; body: string }> = {
  overview: {
    title: "Connect to collect overview",
    body: "CPU breakdown, memory, network and disk will appear once a sample arrives.",
  },
  performance: {
    title: "Connect to collect performance",
    body: "Full charts with range selection appear once monitoring is active.",
  },
  processes: {
    title: "Connect to collect processes",
    body: "Top-style process table appears once a sample arrives.",
  },
  containers: {
    title: "Connect to collect containers",
    body: "Container inventory appears once Docker/Podman is reachable.",
  },
  storage: {
    title: "Connect to collect storage",
    body: "Disk usage and IO appear once a sample arrives.",
  },
  network: {
    title: "Connect to collect network",
    body: "Interface rates and TCP counters appear once a sample arrives.",
  },
};

export function ServerDetail({ id }: { id: string }) {
  const snapshot = useAppStore((s) => s.snapshot);
  const refresh = useAppStore((s) => s.refresh);
  const navigate = useUiStore((s) => s.navigate);
  const pushRecentServer = useUiStore((s) => s.pushRecentServer);
  const [tab, setTab] = useState("overview");

  const server = snapshot?.servers.find((s) => s.id === id);
  if (!snapshot) return null;
  if (!server) return <NotFound />;

  const groups = snapshot.groups;
  const keys = snapshot.keys;
  const servers = snapshot.servers;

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
        subtitle={
          <span className="server-detail__sub">
            <span className="mono">{hostPort(server)}</span> · @{server.username} ·{" "}
            <StatusDot status="offline" label="Not connected" />
          </span>
        }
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
            <CopyButton
              text={sshCommand(server)}
              label="Copy SSH"
              variant="secondary"
            />
            <Button
              variant="ghost"
              leftIcon={<RefreshCw size={15} />}
              onClick={() => void refresh()}
            >
              Refresh
            </Button>
          </>
        }
      />

      <div className="page__body server-detail">
        <div className="server-detail__main">
          {/* Hero metric cards — em dash, awaiting first sample */}
          <section className="hero-metrics" aria-label="Live metrics">
            <Card className="hero-metric">
              <RingGauge
                value={null}
                size={96}
                strokeWidth={8}
                label="CPU usage unknown"
              />
              <div className="hero-metric__meta">
                <span className="micro-label">CPU</span>
                <span className="hero-metric__value mono">—</span>
                <span className="muted small">Awaiting first sample</span>
              </div>
            </Card>
            <Card className="hero-metric">
              <RingGauge
                value={null}
                size={96}
                strokeWidth={8}
                label="Memory usage unknown"
              />
              <div className="hero-metric__meta">
                <span className="micro-label">Memory</span>
                <span className="hero-metric__value mono">—</span>
                <span className="muted small">Awaiting first sample</span>
              </div>
            </Card>
            <Card className="hero-metric">
              <div className="hero-metric__ring-placeholder" aria-hidden="true">
                <HardDrive size={28} />
              </div>
              <div className="hero-metric__meta">
                <span className="micro-label">Disk</span>
                <span className="hero-metric__value mono">—</span>
                <span className="muted small">Awaiting first sample</span>
              </div>
            </Card>
            <Card className="hero-metric">
              <div className="hero-metric__ring-placeholder" aria-hidden="true">
                <Network size={28} />
              </div>
              <div className="hero-metric__meta">
                <span className="micro-label">Network</span>
                <span className="hero-metric__value mono">—</span>
                <span className="muted small">Awaiting first sample</span>
              </div>
            </Card>
          </section>

          <Card>
            <Tabs items={TABS} value={tab} onChange={setTab} label="Server sections" />
            <div className="server-detail__tabbody">
              <TabPanel id={`panel-${tab}`}>
                <EmptyState
                  icon={TAB_ICON[tab] ?? <Activity size={28} />}
                  title={TAB_EMPTY[tab]?.title ?? "Connect to collect data"}
                  body={TAB_EMPTY[tab]?.body ?? "Data appears once a sample arrives."}
                />
              </TabPanel>
            </div>
          </Card>

          {/* quick stats row (honest) */}
          <section className="kpi-grid" aria-label="Server facts">
            <StatTile label="Status" value="Not connected" />
            <StatTile label="Keepalive" value={`${server.keepaliveSeconds}s`} />
            <StatTile
              label="Metrics"
              value={server.metricsEnabled ? "Enabled" : "Disabled"}
            />
            <StatTile
              label="Containers"
              value={server.containersEnabled ? server.containerRuntime : "Disabled"}
            />
          </section>
        </div>

        {/* Right inspector with real facts */}
        <aside className="inspector" aria-label="Server facts">
          <Card>
            <CardHeader eyebrow="Inspector" title="Connection" />
            <dl className="facts">
              <Fact label="User" value={server.username} />
              <Fact label="Host" value={server.host} mono />
              <Fact label="Port" value={String(server.port)} mono />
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
              <Fact label="SFTP default dir" value={server.sftpDefaultDir} mono />
              <Fact label="Created" value={formatDateTime(server.createdAt)} />
              <Fact label="Updated" value={formatDateTime(server.updatedAt)} />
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
        </aside>
      </div>
    </Page>
  );
}

const TAB_ICON: Record<string, React.ReactNode> = {
  overview: <Activity size={28} />,
  performance: <Cpu size={28} />,
  processes: <Activity size={28} />,
  containers: <Container size={28} />,
  storage: <HardDrive size={28} />,
  network: <Network size={28} />,
};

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
