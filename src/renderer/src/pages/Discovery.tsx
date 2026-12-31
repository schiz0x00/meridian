import { useEffect, useMemo, useState } from "react";
import { Power, Radio, Search } from "lucide-react";
import type { DiscoveredHost, DiscoveryInterface } from "@shared/types";
import { Page } from "../components/shell/Page";
import { BatchAddDialog } from "../components/BatchAddDialog";
import { ServerForm } from "../components/servers/ServerForm";
import { WakeDialog } from "../components/WakeDialog";
import { Badge } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import { Card } from "../components/ui/Card";
import { Checkbox } from "../components/ui/Checkbox";
import { DataTable, type Column } from "../components/ui/DataTable";
import { EmptyState } from "../components/ui/EmptyState";
import { Field } from "../components/ui/Field";
import { Input } from "../components/ui/Input";
import { PageHeader } from "../components/ui/PageHeader";
import { Select } from "../components/ui/Select";
import { Skeleton } from "../components/ui/Skeleton";
import { parseCidr } from "../lib/networking";
import { useAppStore } from "../state/app";
import { useDiscoveryStore } from "../state/discovery";
import { useUiStore } from "../state/ui";

function prefixFromNetmask(netmask?: string): number {
  if (!netmask) return 24;
  const bits = netmask
    .split(".")
    .reduce(
      (acc, part) => acc + (Number(part) >>> 0).toString(2).split("1").length - 1,
      0,
    );
  return bits >= 8 && bits <= 32 ? bits : 24;
}

function interfaceCidr(iface: DiscoveryInterface): string {
  if (iface.cidr) return iface.cidr;
  return `${iface.address}/${prefixFromNetmask(iface.netmask)}`;
}

function rowKey(h: DiscoveredHost): string {
  return `${h.host}:${h.port}`;
}

export function Discovery() {
  const snapshot = useAppStore((s) => s.snapshot);
  const servers = useMemo(() => snapshot?.servers ?? [], [snapshot?.servers]);
  const groups = useMemo(() => snapshot?.groups ?? [], [snapshot?.groups]);
  const keys = snapshot?.keys ?? [];
  const navigate = useUiStore((s) => s.navigate);

  const interfaces = useDiscoveryStore((s) => s.interfaces);
  const interfacesLoading = useDiscoveryStore((s) => s.interfacesLoading);
  const interfacesError = useDiscoveryStore((s) => s.interfacesError);
  const interfacesLoaded = useDiscoveryStore((s) => s.interfacesLoaded);
  const loadInterfaces = useDiscoveryStore((s) => s.loadInterfaces);
  const scanId = useDiscoveryStore((s) => s.scanId);
  const scanning = useDiscoveryStore((s) => s.scanning);
  const starting = useDiscoveryStore((s) => s.starting);
  const cancelling = useDiscoveryStore((s) => s.cancelling);
  const scanned = useDiscoveryStore((s) => s.scanned);
  const total = useDiscoveryStore((s) => s.total);
  const results = useDiscoveryStore((s) => s.results);
  const done = useDiscoveryStore((s) => s.done);
  const cancelled = useDiscoveryStore((s) => s.cancelled);
  const scanError = useDiscoveryStore((s) => s.error);
  const startScan = useDiscoveryStore((s) => s.startScan);
  const cancelScan = useDiscoveryStore((s) => s.cancelScan);

  const [cidr, setCidr] = useState("");
  const [portText, setPortText] = useState("22");
  const [attempted, setAttempted] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [addTarget, setAddTarget] = useState<DiscoveredHost | null>(null);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchTextSeed, setBatchTextSeed] = useState("");
  const [wakeOpen, setWakeOpen] = useState(false);

  useEffect(() => {
    if (!useDiscoveryStore.getState().interfacesLoaded) void loadInterfaces();
  }, [loadInterfaces]);

  // Default to the first local network once interfaces arrive. Adjusting
  // state during render (React's pattern for reacting to an external value).
  const [didSeedCidr, setDidSeedCidr] = useState(false);
  if (!didSeedCidr && interfaces.length > 0) {
    setDidSeedCidr(true);
    const first = interfaces[0];
    if (first && !cidr) setCidr(interfaceCidr(first));
  }

  const serverById = useMemo(() => new Map(servers.map((s) => [s.id, s])), [servers]);

  const parsed = parseCidr(cidr);
  const portNum = Number(portText);
  const portValid = Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535;
  const cidrError = cidr.trim()
    ? parsed.ok
      ? null
      : parsed.error
    : attempted
      ? "Enter a CIDR range to scan"
      : null;
  const showPortError = !portValid;

  const isScanning = scanning || starting;
  const progressPct =
    total > 0 ? Math.min(100, Math.round((scanned / total) * 100)) : 0;

  const handleScan = async (): Promise<void> => {
    setAttempted(true);
    if (!parsed.ok || !portValid) return;
    setSelected(new Set());
    await startScan(parsed.normalized, portNum);
  };

  const toggleSelected = (key: string, checked: boolean): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const selectedHosts = results.filter(
    (h) => selected.has(rowKey(h)) && !h.knownServerId,
  );

  const openBatchForSelected = (): void => {
    const text = selectedHosts.map((h) => `${h.host},,${h.host},${h.port}`).join("\n");
    // BatchAddDialog reads initialText at mount; remount via key on text.
    setBatchTextSeed(text);
    setBatchOpen(true);
  };

  const columns: Column<DiscoveredHost>[] = [
    {
      key: "select",
      header: "Select",
      render: (h) => {
        if (h.knownServerId) return <span className="muted">—</span>;
        const key = rowKey(h);
        return (
          <Checkbox
            checked={selected.has(key)}
            onChange={(checked) => toggleSelected(key, checked)}
            aria-label={`Select ${h.host}:${h.port}`}
          />
        );
      },
    },
    {
      key: "address",
      header: "Address",
      sortable: true,
      sortValue: (h) => h.host,
      render: (h) => (
        <span className="mono" data-testid={`discovery-result-${h.host}`}>
          {h.host}:{h.port}
        </span>
      ),
    },
    {
      key: "banner",
      header: "SSH banner",
      render: (h) =>
        h.banner ? (
          <span className="net-banner">{h.banner.trim()}</span>
        ) : (
          <span className="muted">open, no SSH banner</span>
        ),
    },
    {
      key: "latency",
      header: "Latency",
      numeric: true,
      render: (h) => <span className="mono">{Math.round(h.latencyMs)} ms</span>,
    },
    {
      key: "action",
      header: "Server",
      render: (h) => {
        if (h.knownServerId) {
          const server = serverById.get(h.knownServerId);
          return (
            <span data-testid={`discovery-known-${h.host}`}>
              <Badge tone="blue">Already added</Badge>{" "}
              {server ? (
                <button
                  type="button"
                  className="net-known-link"
                  onClick={() => navigate({ name: "server", id: server.id })}
                >
                  {server.name}
                </button>
              ) : (
                <span className="muted">known server</span>
              )}
            </span>
          );
        }
        const isSsh = Boolean(h.banner?.startsWith("SSH-"));
        return (
          <span className="net-row-actions">
            {isSsh && <Badge tone="mint">SSH</Badge>}
            <Button
              variant="secondary"
              size="sm"
              data-testid={`discovery-add-${h.host}`}
              onClick={() => setAddTarget(h)}
            >
              Add
            </Button>
          </span>
        );
      },
    },
  ];

  return (
    <Page transitionKey="discovery">
      <PageHeader
        eyebrow="Tools"
        title="Discovery"
        subtitle="Find SSH servers on your local network."
        actions={
          <Button
            variant="secondary"
            leftIcon={<Power size={15} />}
            data-testid="wol-open-dialog"
            onClick={() => setWakeOpen(true)}
          >
            Wake a device
          </Button>
        }
      />

      <div className="page__body">
        {scanError && (
          <p className="form-error" role="alert" data-testid="discovery-error">
            {scanError}
          </p>
        )}

        <Card>
          <div className="form-stack">
            {interfacesError ? (
              <p
                className="net-warning"
                role="alert"
                data-testid="discovery-interfaces-error"
              >
                Couldn’t list local networks: {interfacesError}{" "}
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="discovery-interfaces-retry"
                  onClick={() => void loadInterfaces()}
                >
                  Retry
                </Button>
              </p>
            ) : interfacesLoading && !interfacesLoaded ? (
              <div data-testid="discovery-interfaces-loading">
                <Skeleton lines={2} />
              </div>
            ) : (
              <>
                {interfacesLoaded && interfaces.length === 0 && (
                  <p className="net-help" data-testid="discovery-no-networks">
                    No local IPv4 networks found — enter a CIDR range manually below.
                  </p>
                )}
                <div className="net-scan-controls">
                  <div data-testid="discovery-network-select">
                    <Field
                      label="Local network"
                      help="Ranges are limited to private or loopback networks, /22 or smaller (at most 1024 hosts)."
                    >
                      {(p) => (
                        <Select
                          {...p}
                          label="Local network"
                          hideLabel
                          value={cidr}
                          onChange={(v) => setCidr(v)}
                          placeholder="Select a network…"
                          disabled={isScanning}
                          options={interfaces.map((iface) => ({
                            value: interfaceCidr(iface),
                            label: `${iface.name} — ${interfaceCidr(iface)}`,
                          }))}
                        />
                      )}
                    </Field>
                  </div>
                  <Field
                    label="CIDR range"
                    error={cidrError}
                    help={
                      parsed.ok
                        ? `${parsed.total} addresses (${parsed.normalized})`
                        : "Private or loopback only, /22 or smaller."
                    }
                  >
                    {(p) => (
                      <Input
                        {...p}
                        data-testid="discovery-cidr"
                        mono
                        value={cidr}
                        onChange={(e) => setCidr(e.target.value)}
                        placeholder="192.168.1.0/24"
                        autoComplete="off"
                        disabled={isScanning}
                      />
                    )}
                  </Field>
                  <Field
                    label="Port"
                    error={
                      showPortError && attempted
                        ? "Port must be between 1 and 65535"
                        : null
                    }
                    help="Default 22."
                  >
                    {(p) => (
                      <Input
                        {...p}
                        data-testid="discovery-port"
                        type="number"
                        min={1}
                        max={65535}
                        value={portText}
                        onChange={(e) => setPortText(e.target.value)}
                        disabled={isScanning}
                      />
                    )}
                  </Field>
                  {isScanning ? (
                    <Button
                      variant="danger"
                      loading={cancelling}
                      disabled={cancelling || !scanId}
                      data-testid="discovery-cancel"
                      onClick={() => void cancelScan()}
                    >
                      Cancel scan
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      leftIcon={<Search size={14} />}
                      data-testid="discovery-scan"
                      disabled={!parsed.ok || !portValid || isScanning}
                      onClick={() => void handleScan()}
                    >
                      Scan
                    </Button>
                  )}
                </div>
              </>
            )}

            {isScanning && (
              <div data-testid="discovery-progress-region">
                <p
                  className="net-help"
                  data-testid="discovery-progress-text"
                  role="status"
                >
                  {total > 0
                    ? `Scanning… ${scanned} of ${total} hosts scanned`
                    : "Starting scan…"}
                </p>
                <div
                  className="net-progress"
                  role="progressbar"
                  aria-label="Scan progress"
                  aria-valuemin={0}
                  aria-valuemax={total}
                  aria-valuenow={scanned}
                  data-testid="discovery-progress"
                >
                  <div
                    className="net-progress__fill"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
              </div>
            )}

            {done && cancelled && (
              <p className="net-help" role="status" data-testid="discovery-cancelled">
                Scan cancelled
                {results.length > 0
                  ? ` — ${results.length} result${results.length === 1 ? "" : "s"} so far`
                  : ""}
                .
              </p>
            )}
          </div>
        </Card>

        <Card>
          {results.length === 0 ? (
            done && !cancelled ? (
              <EmptyState
                icon={<Radio size={28} />}
                title="Nothing found"
                body="No hosts responded on that port in the scanned range. Check the CIDR and port, then scan again."
              />
            ) : (
              <EmptyState
                icon={<Radio size={28} />}
                title="No scan results yet"
                testId="discovery-empty"
                body="Pick a local network (or type a CIDR) and start a scan. Results appear here as hosts respond."
              />
            )
          ) : (
            <>
              <div className="net-toolbar">
                <p className="net-help" data-testid="discovery-results-count">
                  {results.length} host{results.length === 1 ? "" : "s"} found
                </p>
                <span className="net-toolbar__spacer" />
                <Button
                  variant="primary"
                  disabled={selectedHosts.length === 0}
                  data-testid="discovery-add-selected"
                  onClick={openBatchForSelected}
                >
                  Add selected ({selectedHosts.length})
                </Button>
              </div>
              <DataTable
                columns={columns}
                rows={results}
                rowKey={rowKey}
                caption="Discovered hosts"
              />
            </>
          )}
        </Card>
      </div>

      {addTarget && (
        <ServerForm
          open
          onClose={() => setAddTarget(null)}
          server={null}
          servers={servers}
          groups={groups}
          keys={keys}
          initialValues={{
            host: addTarget.host,
            port: String(addTarget.port),
            name: addTarget.host,
          }}
        />
      )}
      {batchOpen && (
        <BatchAddDialog
          key={batchTextSeed}
          open={batchOpen}
          onClose={() => setBatchOpen(false)}
          keys={keys}
          servers={servers}
          initialText={batchTextSeed}
        />
      )}
      {wakeOpen && <WakeDialog open={wakeOpen} onClose={() => setWakeOpen(false)} />}
    </Page>
  );
}
