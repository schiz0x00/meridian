import { useEffect } from "react";
import { Activity } from "lucide-react";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { EmptyState } from "../components/ui/EmptyState";
import { Skeleton } from "../components/ui/Skeleton";
import { HealthBadge, RuntimeErrorActions } from "../components/HealthBadge";
import { ProcessTable } from "../components/ProcessTable";
import { ServerSelector } from "./ServerSelector";
import { formatBytes } from "@shared/format";
import type { MetricSample } from "@shared/types";
import { DataTable, type Column } from "../components/ui/DataTable";
import { gpuProcesses, type FlatGpuProcess } from "../lib/fleet";
import { Select } from "../components/ui/Select";
import { useMediaMaxWidth } from "../lib/hooks";
import { useAppStore } from "../state/app";
import { useUiStore } from "../state/ui";
import { useMetricsStore } from "../state/metrics";

export function Processes({ serverId }: { serverId?: string }) {
  const snapshot = useAppStore((s) => s.snapshot);
  const navigate = useUiStore((s) => s.navigate);
  const servers = snapshot?.servers ?? [];
  const selected = serverId ?? servers[0]?.id ?? null;
  const runtime = useMetricsStore((s) =>
    selected ? s.runtimeById[selected] : undefined,
  );
  const ensureHistory = useMetricsStore((s) => s.ensureHistory);
  const metricsRefresh = useMetricsStore((s) => s.refresh);
  // Below 1100px the picker column is replaced by a compact select so the
  // process table gets the full width (as the Files page does).
  const narrow = useMediaMaxWidth(1099);

  useEffect(() => {
    if (selected) void ensureHistory(selected);
  }, [selected, ensureHistory]);

  const onSelect = (id: string): void => {
    navigate({ name: "processes", serverId: id });
  };

  const server = servers.find((s) => s.id === selected);
  const sample = runtime?.lastSample ?? null;
  const isError = runtime?.status === "error" || runtime?.health.state === "error";

  return (
    <Page transitionKey="processes">
      <PageHeader
        eyebrow="Operate"
        title="Processes"
        subtitle={
          server ? `Live process table for ${server.name}.` : "Top-style process table."
        }
        actions={
          selected ? (
            <Button
              variant="secondary"
              data-testid="processes-refresh"
              onClick={() => void metricsRefresh(selected)}
            >
              Refresh
            </Button>
          ) : undefined
        }
      />
      <div className="page__body">
        <div className="split-layout">
          {narrow ? null : (
            <ServerSelector
              servers={servers}
              selectedId={selected}
              onSelect={onSelect}
              label="Server"
            />
          )}
          <Card className="feature-panel processes-panel">
            {narrow && servers.length > 0 && (
              <div
                className="files-server-compact"
                data-testid="processes-server-select"
              >
                <Select
                  label="Server"
                  value={selected ?? ""}
                  options={servers.map((s) => ({
                    value: s.id,
                    label: s.name,
                    description: `${s.username}@${s.host}`,
                  }))}
                  placeholder="Choose a server…"
                  onChange={onSelect}
                />
              </div>
            )}
            {!selected || !server ? (
              <EmptyState
                icon={<Activity size={36} />}
                title="Choose a server to inspect processes"
                testId="processes-server-empty"
                body={
                  narrow
                    ? "Pick a server above to see its live process table."
                    : "Pick a server on the left to see its live process table."
                }
              />
            ) : !server.metricsEnabled ? (
              <EmptyState
                icon={<Activity size={36} />}
                title="Monitoring disabled"
                body="Enable metrics for this server to collect its process table."
              />
            ) : isError && runtime ? (
              <div className="runtime-error" role="alert" data-testid="processes-error">
                <HealthBadge state={runtime.health.state} />
                <p className="mono">{runtime.lastError?.code ?? "ERROR"}</p>
                <p className="small">
                  {runtime.lastError?.message ?? "Connection failed."}
                </p>
                <RuntimeErrorActions runtime={runtime} testIdPrefix="processes" />
              </div>
            ) : sample ? (
              <>
                <ProcessTable
                  processes={sample.processes}
                  serverId={selected}
                  serverName={server.name}
                  summarySample={sample}
                />
                <GpuProcesses sample={sample} />
              </>
            ) : (
              <div data-testid="processes-waiting">
                <Skeleton lines={5} />
                <p className="muted small" style={{ marginTop: 8 }}>
                  Waiting for the first sample…
                </p>
              </div>
            )}
          </Card>
        </div>
      </div>
    </Page>
  );
}

function GpuProcesses({ sample }: { sample: MetricSample }) {
  const rows = gpuProcesses(sample);
  if (rows.length === 0) return null;
  const columns: Column<FlatGpuProcess>[] = [
    {
      key: "pid",
      header: "PID",
      numeric: true,
      sortable: true,
      sortValue: (p) => p.pid,
      render: (p) => <span className="mono">{p.pid}</span>,
    },
    {
      key: "name",
      header: "Name",
      sortable: true,
      sortValue: (p) => p.name,
      render: (p) => <span className="mono">{p.name}</span>,
    },
    {
      key: "memory",
      header: "GPU memory",
      numeric: true,
      sortable: true,
      sortValue: (p) => p.memoryUsed,
      render: (p) => <span className="mono">{formatBytes(p.memoryUsed)}</span>,
    },
    {
      key: "gpu",
      header: "GPU",
      numeric: true,
      sortable: true,
      sortValue: (p) => p.gpuIndex,
      render: (p) => (
        <span className="mono">
          {p.gpuIndex} · {p.gpuName}
        </span>
      ),
    },
  ];
  return (
    <section
      aria-label="GPU processes"
      data-testid="gpu-processes"
      style={{ marginTop: 20 }}
    >
      <h3>GPU processes</h3>
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(p) => `${p.gpuIndex}-${p.pid}`}
        caption="GPU processes"
        empty="No GPU processes reported."
      />
    </section>
  );
}
