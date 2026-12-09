import { useEffect, useMemo, useState } from "react";
import {
  Container,
  Download,
  Layers,
  Network,
  Play,
  Plus,
  RefreshCw,
  Search,
  Server,
  Trash2,
} from "lucide-react";
import { formatBytes, formatDateTime } from "@shared/format";
import type {
  ContainerTemplate,
  DockerImage,
  ServerSnapshot,
  TemplateDeployResult,
} from "@shared/types";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Badge } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import { Card, CardHeader } from "../components/ui/Card";
import { Checkbox } from "../components/ui/Checkbox";
import { DataTable, type Column } from "../components/ui/DataTable";
import { EmptyState } from "../components/ui/EmptyState";
import { Input } from "../components/ui/Input";
import { Modal } from "../components/ui/Modal";
import { Skeleton } from "../components/ui/Skeleton";
import { Switch } from "../components/ui/Switch";
import { Tabs } from "../components/ui/Tabs";
import { ContainerPanel } from "../components/containers/ContainerPanel";
import { RunContainerForm } from "../components/containers/RunContainerForm";
import { useAppStore } from "../state/app";
import { useContainersStore, type LazyKey } from "../state/containers";
import { useUiStore } from "../state/ui";
import {
  countRunning,
  emptyRunForm,
  formToTemplateInput,
  templateToForm,
  unavailableInfo,
  validateImageReference,
  type RunFormState,
} from "../lib/containers";

const TABS = [
  { id: "containers", label: "Containers" },
  { id: "images", label: "Images" },
  { id: "volumes", label: "Volumes" },
  { id: "networks", label: "Networks" },
  { id: "compose", label: "Compose" },
  { id: "system", label: "System" },
  { id: "templates", label: "Templates" },
];

export function Containers({ serverId }: { serverId?: string }) {
  const snapshot = useAppStore((s) => s.snapshot);
  const navigate = useUiStore((s) => s.navigate);
  const requestEditServer = useUiStore((s) => s.requestEditServer);
  const servers = useMemo(() => snapshot?.servers ?? [], [snapshot?.servers]);

  const [tab, setTab] = useState("containers");
  const [autoRefresh, setAutoRefresh] = useState(true);

  const selectedServer: ServerSnapshot | null = useMemo(() => {
    if (serverId) return servers.find((s) => s.id === serverId) ?? null;
    return servers.find((s) => s.containersEnabled) ?? servers[0] ?? null;
  }, [serverId, servers]);

  const onSelect = (id: string): void => {
    navigate({ name: "containers", serverId: id });
  };

  return (
    <Page transitionKey="containers">
      <PageHeader
        eyebrow="Operate"
        title="Containers"
        subtitle="Docker / Podman workbench for the selected server."
      />
      <div className="page__body">
        {servers.length === 0 ? (
          <Card>
            <EmptyState
              icon={<Server size={36} />}
              title="No servers yet"
              testId="containers-servers-empty"
              body="Add a server with containers enabled to manage its runtime here."
              action={
                <Button
                  variant="primary"
                  data-testid="containers-add-server"
                  onClick={() => navigate({ name: "servers" })}
                >
                  Add server
                </Button>
              }
            />
          </Card>
        ) : (
          <div className="containers-split">
            <ServerPicker
              servers={servers}
              selectedId={selectedServer?.id ?? null}
              onSelect={onSelect}
            />
            <div className="containers-main">
              {selectedServer ? (
                <ServerWorkbench
                  key={selectedServer.id}
                  server={selectedServer}
                  tab={tab}
                  setTab={setTab}
                  autoRefresh={autoRefresh}
                  setAutoRefresh={setAutoRefresh}
                  onEditServer={() => requestEditServer(selectedServer.id)}
                />
              ) : (
                <Card>
                  <EmptyState
                    icon={<Container size={36} />}
                    title="Choose a server"
                    testId="containers-server-empty"
                    body="Pick a server on the left to inspect its containers."
                  />
                </Card>
              )}
            </div>
          </div>
        )}
      </div>
    </Page>
  );
}

function ServerPicker({
  servers,
  selectedId,
  onSelect,
}: {
  servers: ServerSnapshot[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return servers;
    return servers.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.host.toLowerCase().includes(q) ||
        s.tags.some((t) => t.toLowerCase().includes(q)),
    );
  }, [servers, query]);

  return (
    <aside
      className="server-picker"
      aria-label="Server"
      data-testid="containers-server-picker"
    >
      <div className="server-picker__search">
        <Search size={14} aria-hidden="true" />
        <Input
          type="search"
          placeholder="Search…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search servers"
        />
      </div>
      <div className="server-picker__section">
        <div className="micro-label">Servers</div>
        {filtered.map((s) => (
          <button
            key={s.id}
            type="button"
            className={`picker-item containers-picker-item ${s.id === selectedId ? "picker-item--active" : ""}`}
            onClick={() => onSelect(s.id)}
            aria-current={s.id === selectedId ? "true" : undefined}
            data-testid={`containers-server-${s.id}`}
            title={`${s.name} · ${s.username}@${s.host}:${s.port}`}
          >
            <span className="containers-picker-item__name" title={s.name}>
              {s.name}
            </span>
            {s.containersEnabled ? (
              <Badge tone="mint" className="containers-picker-item__badge">
                {s.containerRuntime}
              </Badge>
            ) : (
              <Badge tone="neutral" className="containers-picker-item__badge">
                Off
              </Badge>
            )}
          </button>
        ))}
        {filtered.length === 0 && <p className="muted small">No matches</p>}
      </div>
    </aside>
  );
}

function ServerWorkbench({
  server,
  tab,
  setTab,
  autoRefresh,
  setAutoRefresh,
  onEditServer,
}: {
  server: ServerSnapshot;
  tab: string;
  setTab: (t: string) => void;
  autoRefresh: boolean;
  setAutoRefresh: (v: boolean) => void;
  onEditServer: () => void;
}) {
  const overview = useContainersStore((s) => s.overviewByServer[server.id]);
  const loading = useContainersStore((s) => s.overviewLoadingByServer[server.id]);
  const error = useContainersStore((s) => s.overviewErrorByServer[server.id]);
  const loadOverview = useContainersStore((s) => s.loadOverview);
  const loadTab = useContainersStore((s) => s.loadTab);
  const uiModal = useUiStore((s) => s.modal);
  const confirmRequest = useUiStore((s) => s.confirmRequest);

  const [dialogOpenLocal, setDialogOpenLocal] = useState(false);

  useEffect(() => {
    void loadOverview(server.id, { force: true });
  }, [server.id, loadOverview]);

  /* Lazy-load tab data. */
  useEffect(() => {
    if (
      tab === "images" ||
      tab === "volumes" ||
      tab === "networks" ||
      tab === "compose" ||
      tab === "system"
    ) {
      void loadTab(server.id, tab as LazyKey);
    }
  }, [tab, server.id, loadTab]);

  /* Auto-refresh every 10s while visible and no dialog is open. Dialogs in
     this page are local Modals (run form, remove confirm); the global
     confirm also pauses refresh. The drawer is a non-modal detail view. */
  const anyDialogOpen = dialogOpenLocal || uiModal !== null || confirmRequest !== null;
  useEffect(() => {
    if (!autoRefresh || anyDialogOpen) return;
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      /* Local page Modals (run form, remove confirm) render role=dialog. */
      if (document.querySelector('[role="dialog"]')) return;
      void loadOverview(server.id, { force: true });
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [autoRefresh, anyDialogOpen, server.id, loadOverview]);

  const disabled = !server.containersEnabled;
  const runtimeLabel = server.containerRuntime;

  const headerCounts = overview?.available
    ? `${countRunning(overview.containers)} running / ${overview.containers.length} total`
    : "—";

  return (
    <div className="containers-workbench" data-testid="containers-workbench">
      <div className="containers-header">
        <div>
          <h2 className="containers-header__title">{server.name}</h2>
          <p
            className="muted small containers-header__sub"
            data-testid="containers-runtime"
          >
            {runtimeLabel}
            {overview?.version ? ` · version ${overview.version}` : ""}
            {overview?.available ? ` · ${headerCounts}` : ""}
          </p>
        </div>
        {!disabled && (
          <div className="containers-header__actions">
            <Switch
              checked={autoRefresh}
              onChange={setAutoRefresh}
              label="Auto-refresh"
              aria-label="Auto-refresh containers"
            />
            <Button
              variant="secondary"
              leftIcon={<RefreshCw size={15} />}
              loading={loading}
              data-testid="containers-refresh"
              onClick={() => void loadOverview(server.id, { force: true })}
            >
              Refresh
            </Button>
          </div>
        )}
      </div>

      {disabled ? (
        <UnavailablePanel
          reason="disabled"
          runtime={runtimeLabel}
          username={server.username}
          message={overview?.message}
          onRetry={() => void loadOverview(server.id, { force: true })}
          onEditServer={onEditServer}
        />
      ) : error && !overview ? (
        <UnavailablePanel
          connectionError={error}
          runtime={runtimeLabel}
          onRetry={() => void loadOverview(server.id, { force: true })}
          onEditServer={onEditServer}
        />
      ) : overview && !overview.available ? (
        <UnavailablePanel
          reason={overview.unavailableReason ?? "daemon-unavailable"}
          runtime={runtimeLabel}
          username={server.username}
          message={overview.message}
          onRetry={() => void loadOverview(server.id, { force: true })}
          onEditServer={onEditServer}
        />
      ) : loading && !overview ? (
        <Card>
          <div aria-label="Loading containers">
            <Skeleton lines={5} />
          </div>
        </Card>
      ) : (
        <Card>
          <Tabs
            items={TABS}
            value={tab}
            onChange={setTab}
            label="Container sections"
            idPrefix="containers-tabs"
          />
          <div
            className="containers-tabbody"
            role="tabpanel"
            id={`containers-tabs-panel-${tab}`}
            aria-labelledby={`containers-tabs-tab-${tab}`}
            tabIndex={0}
          >
            {tab === "containers" && <ContainerPanel serverId={server.id} />}
            {tab === "images" && (
              <ImagesTab serverId={server.id} setDialogOpen={setDialogOpenLocal} />
            )}
            {tab === "volumes" && <VolumesTab serverId={server.id} />}
            {tab === "networks" && <NetworksTab serverId={server.id} />}
            {tab === "compose" && <ComposeTab serverId={server.id} />}
            {tab === "system" && <SystemTab serverId={server.id} />}
            {tab === "templates" && <TemplatesTab setDialogOpen={setDialogOpenLocal} />}
          </div>
        </Card>
      )}
    </div>
  );
}

function UnavailablePanel({
  reason,
  runtime,
  username,
  message,
  connectionError,
  onRetry,
  onEditServer,
}: {
  reason?: "disabled" | "not-installed" | "permission-denied" | "daemon-unavailable";
  runtime: string;
  username?: string;
  message?: string;
  connectionError?: string;
  onRetry: () => void;
  onEditServer: () => void;
}) {
  const testSuffix = connectionError
    ? "connection-error"
    : (reason ?? "daemon-unavailable");
  const info = connectionError
    ? {
        title: "Couldn't load containers",
        body: connectionError,
      }
    : unavailableInfo(reason ?? "daemon-unavailable", runtime, username);

  return (
    <Card data-testid={`containers-unavailable-${testSuffix}`}>
      <EmptyState
        icon={<Container size={36} />}
        title={info.title}
        body={
          <span data-testid="containers-unavailable-message">
            {/* The backend message adds detail for runtime failures; for a
                disabled server it only repeats the title. */}
            {message && !connectionError && reason !== "disabled"
              ? `${info.body} ${message}`
              : info.body}
          </span>
        }
        action={
          <>
            {reason === "disabled" ? (
              <Button
                variant="primary"
                data-testid="containers-edit-server"
                onClick={onEditServer}
              >
                Edit server
              </Button>
            ) : (
              <Button
                variant="primary"
                data-testid="containers-retry"
                onClick={onRetry}
              >
                Retry
              </Button>
            )}
            {reason !== "disabled" && (
              <Button
                variant="secondary"
                data-testid="containers-edit-server"
                onClick={onEditServer}
              >
                Edit server
              </Button>
            )}
          </>
        }
      />
    </Card>
  );
}

/* -------------------------------------------------------------------------- */
/* Images                                                                      */
/* -------------------------------------------------------------------------- */

function ImagesTab({
  serverId,
  setDialogOpen,
}: {
  serverId: string;
  setDialogOpen: (v: boolean) => void;
}) {
  const images = useContainersStore((s) => s.imagesByServer[serverId]);
  const loading = useContainersStore((s) => s.imagesLoadingByServer[serverId]);
  const error = useContainersStore((s) => s.imagesErrorByServer[serverId]);
  const loadTab = useContainersStore((s) => s.loadTab);
  const pullBusy = useContainersStore((s) => s.pullBusyByServer[serverId]);
  const pullOutput = useContainersStore((s) => s.pullOutputByServer[serverId]);
  const pullImage = useContainersStore((s) => s.pullImage);
  const removeImage = useContainersStore((s) => s.removeImage);

  const [reference, setReference] = useState("");
  const [refError, setRefError] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<DockerImage | null>(null);
  const [removeForce, setRemoveForce] = useState(false);

  useEffect(() => setDialogOpen(removeTarget !== null), [removeTarget, setDialogOpen]);

  const doPull = async (): Promise<void> => {
    const ref = reference.trim();
    const err =
      ref.length === 0 ? "Image reference is required" : validateImageReference(ref);
    setRefError(err);
    if (err) return;
    await pullImage(serverId, ref);
  };

  const confirmRemove = async (): Promise<void> => {
    if (!removeTarget) return;
    const target = removeTarget;
    setRemoveTarget(null);
    await removeImage(serverId, target.id, removeForce);
  };

  const columns: Column<DockerImage>[] = [
    {
      key: "repository",
      header: "Repository",
      sortable: true,
      sortValue: (i) => i.repository,
      render: (i) => <span className="mono">{i.repository}</span>,
    },
    {
      key: "tag",
      header: "Tag",
      sortable: true,
      sortValue: (i) => i.tag,
      render: (i) => <span className="mono">{i.tag}</span>,
    },
    {
      key: "id",
      header: "ID",
      render: (i) => <span className="mono muted">{i.id.slice(0, 19)}</span>,
    },
    {
      key: "size",
      header: "Size",
      numeric: true,
      sortable: true,
      sortValue: (i) => i.size,
      render: (i) => <span className="mono">{formatBytes(i.size)}</span>,
    },
    {
      key: "created",
      header: "Created",
      sortable: true,
      sortValue: (i) => i.createdAt,
      secondary: true,
      render: (i) => formatDateTime(i.createdAt),
    },
    {
      key: "actions",
      header: "Actions",
      render: (i) => (
        <Button
          size="sm"
          variant="ghost"
          leftIcon={<Trash2 size={14} />}
          data-testid={`image-remove-${i.repository}-${i.tag}`}
          aria-label={`Remove image ${i.repository}:${i.tag}`}
          onClick={() => {
            setRemoveTarget(i);
            setRemoveForce(false);
          }}
        >
          Remove
        </Button>
      ),
    },
  ];

  return (
    <div data-testid="images-tab">
      <CardHeader eyebrow="Images" title="Images" />
      {error && (
        <p className="form-error" role="alert" data-testid="images-error">
          {error}{" "}
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void loadTab(serverId, "images", { force: true })}
          >
            Retry
          </Button>
        </p>
      )}
      <div className="containers-pull">
        <label className="sr-only" htmlFor="pull-ref">
          Image reference to pull
        </label>
        <Input
          id="pull-ref"
          data-testid="images-pull-ref"
          mono
          value={reference}
          onChange={(e) => setReference(e.target.value)}
          placeholder="busybox:1.36"
          aria-invalid={refError ? true : undefined}
          onKeyDown={(e) => {
            if (e.key === "Enter") void doPull();
          }}
        />
        <Button
          variant="primary"
          leftIcon={<Download size={15} />}
          loading={pullBusy}
          data-testid="images-pull-button"
          onClick={() => void doPull()}
        >
          {pullBusy ? "Pulling…" : "Pull"}
        </Button>
        {refError && (
          <p className="field__error" role="alert" data-testid="images-pull-error">
            {refError}
          </p>
        )}
      </div>
      {pullBusy && (
        <p className="muted small" role="status" data-testid="images-pull-status">
          Pulling {reference.trim()} — this can take a few minutes…
        </p>
      )}
      {pullOutput !== undefined && pullOutput.length > 0 && !pullBusy && (
        <pre className="containers-output" data-testid="images-pull-output">
          {pullOutput}
        </pre>
      )}
      <div data-testid="images-table">
        <DataTable
          columns={columns}
          rows={images ?? []}
          rowKey={(i) => `${i.id}-${i.repository}-${i.tag}`}
          caption="Images"
          loading={loading}
          empty="No images on this server. Pull one above."
        />
      </div>
      <Modal
        open={removeTarget !== null}
        onClose={() => setRemoveTarget(null)}
        title={
          removeTarget
            ? `Remove image ${removeTarget.repository}:${removeTarget.tag}?`
            : "Remove image"
        }
        width={440}
        ariaLabel="Remove image"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRemoveTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              data-testid="image-remove-confirm"
              onClick={() => void confirmRemove()}
            >
              Remove image
            </Button>
          </>
        }
      >
        <p className="confirm__message">
          Remove image {removeTarget?.repository}:{removeTarget?.tag}?
        </p>
        <div data-testid="image-remove-force">
          <Checkbox
            checked={removeForce}
            onChange={setRemoveForce}
            label="Force remove"
          />
        </div>
      </Modal>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Volumes / Networks                                                          */
/* -------------------------------------------------------------------------- */

function VolumesTab({ serverId }: { serverId: string }) {
  const volumes = useContainersStore((s) => s.volumesByServer[serverId]);
  const loading = useContainersStore((s) => s.volumesLoadingByServer[serverId]);
  const error = useContainersStore((s) => s.volumesErrorByServer[serverId]);
  const loadTab = useContainersStore((s) => s.loadTab);
  return (
    <div data-testid="volumes-tab">
      <CardHeader eyebrow="Volumes" title="Volumes" />
      {error && (
        <ErrorRetry
          message={error}
          onRetry={() => void loadTab(serverId, "volumes", { force: true })}
        />
      )}
      <DataTable
        columns={[
          {
            key: "name",
            header: "Name",
            sortable: true,
            sortValue: (v) => v.name,
            render: (v) => <span className="mono">{v.name}</span>,
          },
          {
            key: "driver",
            header: "Driver",
            sortable: true,
            sortValue: (v) => v.driver,
            render: (v) => v.driver,
          },
          {
            key: "mountpoint",
            header: "Mountpoint",
            render: (v) => <span className="mono">{v.mountpoint}</span>,
            secondary: true,
          },
          {
            key: "size",
            header: "Size",
            numeric: true,
            render: (v) => (
              <span className="mono">
                {v.size !== undefined ? formatBytes(v.size) : "—"}
              </span>
            ),
          },
        ]}
        rows={volumes ?? []}
        rowKey={(v) => v.name}
        caption="Volumes"
        loading={loading}
        empty="No volumes on this server."
      />
    </div>
  );
}

function NetworksTab({ serverId }: { serverId: string }) {
  const networks = useContainersStore((s) => s.networksByServer[serverId]);
  const loading = useContainersStore((s) => s.networksLoadingByServer[serverId]);
  const error = useContainersStore((s) => s.networksErrorByServer[serverId]);
  const loadTab = useContainersStore((s) => s.loadTab);
  return (
    <div data-testid="networks-tab">
      <CardHeader eyebrow="Networks" title="Networks" />
      {error && (
        <ErrorRetry
          message={error}
          onRetry={() => void loadTab(serverId, "networks", { force: true })}
        />
      )}
      <DataTable
        columns={[
          {
            key: "name",
            header: "Name",
            sortable: true,
            sortValue: (n) => n.name,
            render: (n) => <span className="mono">{n.name}</span>,
          },
          {
            key: "driver",
            header: "Driver",
            sortable: true,
            sortValue: (n) => n.driver,
            render: (n) => n.driver,
          },
          {
            key: "scope",
            header: "Scope",
            sortable: true,
            sortValue: (n) => n.scope,
            render: (n) => n.scope,
          },
          {
            key: "id",
            header: "ID",
            secondary: true,
            render: (n) => <span className="mono muted">{n.id.slice(0, 19)}</span>,
          },
        ]}
        rows={networks ?? []}
        rowKey={(n) => n.id}
        caption="Networks"
        loading={loading}
        empty="No networks on this server."
      />
    </div>
  );
}

function ErrorRetry({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <p className="form-error" role="alert">
      {message}{" "}
      <Button variant="ghost" size="sm" onClick={onRetry}>
        Retry
      </Button>
    </p>
  );
}

/* -------------------------------------------------------------------------- */
/* Compose                                                                     */
/* -------------------------------------------------------------------------- */

function ComposeTab({ serverId }: { serverId: string }) {
  const projects = useContainersStore((s) => s.composeByServer[serverId]);
  const loading = useContainersStore((s) => s.composeLoadingByServer[serverId]);
  const error = useContainersStore((s) => s.composeErrorByServer[serverId]);
  const loadTab = useContainersStore((s) => s.loadTab);
  const composeBusy = useContainersStore((s) => s.composeBusy);
  const composeAction = useContainersStore((s) => s.composeAction);
  const output = useContainersStore((s) => s.composeOutputByServer[serverId]);
  const requestConfirm = useUiStore((s) => s.requestConfirm);

  const act = async (
    project: string,
    action: "up" | "down" | "restart" | "stop",
  ): Promise<void> => {
    const ok = await requestConfirm({
      title: `${action === "up" ? "Up" : action === "down" ? "Down" : action === "restart" ? "Restart" : "Stop"} compose project ${project}?`,
      message:
        action === "down"
          ? `Bring down project ${project}? Its containers will be stopped and removed.`
          : `Run '${action}' for compose project ${project}?`,
      confirmLabel:
        action === "up"
          ? "Up"
          : action === "down"
            ? "Down"
            : action === "restart"
              ? "Restart"
              : "Stop",
      destructive: action === "down",
    });
    if (!ok) return;
    await composeAction(serverId, project, action);
  };

  return (
    <div data-testid="compose-tab">
      <CardHeader
        eyebrow="Compose"
        title="Compose projects"
        actions={
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<RefreshCw size={14} />}
            onClick={() => void loadTab(serverId, "compose", { force: true })}
          >
            Refresh
          </Button>
        }
      />
      {error && (
        <ErrorRetry
          message={error}
          onRetry={() => void loadTab(serverId, "compose", { force: true })}
        />
      )}
      <div data-testid="compose-table">
        <DataTable
          columns={[
            {
              key: "name",
              header: "Project",
              sortable: true,
              sortValue: (p) => p.name,
              render: (p) => <span className="mono">{p.name}</span>,
            },
            {
              key: "status",
              header: "Status",
              sortable: true,
              sortValue: (p) => p.status,
              render: (p) => p.status,
            },
            {
              key: "files",
              header: "Config files",
              secondary: true,
              render: (p) => (
                <span className="mono">{p.configFiles.join(", ") || "—"}</span>
              ),
            },
            {
              key: "actions",
              header: "Actions",
              render: (p) => (
                <div className="container-row-actions">
                  {(["up", "down", "restart", "stop"] as const).map((a) => (
                    <Button
                      key={a}
                      size="sm"
                      variant="secondary"
                      loading={composeBusy[`${serverId}:${p.name}`] === a}
                      disabled={composeBusy[`${serverId}:${p.name}`] !== undefined}
                      data-testid={`compose-${a}-${p.name}`}
                      aria-label={`${a} compose project ${p.name}`}
                      onClick={() => void act(p.name, a)}
                    >
                      {a === "up"
                        ? "Up"
                        : a === "down"
                          ? "Down"
                          : a === "restart"
                            ? "Restart"
                            : "Stop"}
                    </Button>
                  ))}
                </div>
              ),
            },
          ]}
          rows={projects ?? []}
          rowKey={(p) => p.name}
          caption="Compose projects"
          loading={loading}
          empty="No compose projects on this server."
        />
      </div>
      {output !== undefined && output.length > 0 && (
        <pre className="containers-output" data-testid="compose-output">
          {output}
        </pre>
      )}
      <p className="muted small">
        <Layers size={12} aria-hidden="true" /> Compose actions run{" "}
        <span className="mono">docker compose</span> on the server.
      </p>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* System                                                                      */
/* -------------------------------------------------------------------------- */

function SystemTab({ serverId }: { serverId: string }) {
  const system = useContainersStore((s) => s.systemByServer[serverId]);
  const loading = useContainersStore((s) => s.systemLoadingByServer[serverId]);
  const error = useContainersStore((s) => s.systemErrorByServer[serverId]);
  const loadTab = useContainersStore((s) => s.loadTab);

  return (
    <div data-testid="system-tab">
      <CardHeader
        eyebrow="System"
        title="Runtime system"
        actions={
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<RefreshCw size={14} />}
            onClick={() => void loadTab(serverId, "system", { force: true })}
          >
            Refresh
          </Button>
        }
      />
      {error && (
        <ErrorRetry
          message={error}
          onRetry={() => void loadTab(serverId, "system", { force: true })}
        />
      )}
      {loading && !system && <Skeleton lines={4} />}
      {system && (
        <dl className="facts facts--grid" data-testid="system-values">
          <div className="fact">
            <dt className="fact__label">Runtime</dt>
            <dd className="fact__value mono">{system.runtime}</dd>
          </div>
          <div className="fact">
            <dt className="fact__label">Version</dt>
            <dd className="fact__value mono" data-testid="system-version">
              {system.version || "—"}
            </dd>
          </div>
          <div className="fact">
            <dt className="fact__label">Containers</dt>
            <dd className="fact__value mono">
              {system.containersRunning} running / {system.containers} total
            </dd>
          </div>
          <div className="fact">
            <dt className="fact__label">Images</dt>
            <dd className="fact__value mono">{system.images}</dd>
          </div>
          <div className="fact">
            <dt className="fact__label">Volumes</dt>
            <dd className="fact__value mono">{system.volumes}</dd>
          </div>
          <div className="fact">
            <dt className="fact__label">Networks</dt>
            <dd className="fact__value mono">{system.networks}</dd>
          </div>
          <div className="fact">
            <dt className="fact__label">Disk used</dt>
            <dd className="fact__value mono" data-testid="system-disk">
              {formatBytes(system.diskUsed)}
            </dd>
          </div>
        </dl>
      )}
      {!loading && !system && !error && (
        <p className="muted small">No system information loaded yet.</p>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Templates                                                                   */
/* -------------------------------------------------------------------------- */

function TemplatesTab({ setDialogOpen }: { setDialogOpen: (v: boolean) => void }) {
  const snapshot = useAppStore((s) => s.snapshot);
  const allServers = snapshot?.servers ?? [];
  const templates = useContainersStore((s) => s.templates);
  const loading = useContainersStore((s) => s.templatesLoading);
  const templatesError = useContainersStore((s) => s.templatesError);
  const loadTemplates = useContainersStore((s) => s.loadTemplates);
  const saveTemplate = useContainersStore((s) => s.saveTemplate);
  const deleteTemplate = useContainersStore((s) => s.deleteTemplate);
  const deployTemplate = useContainersStore((s) => s.deployTemplate);
  const requestConfirm = useUiStore((s) => s.requestConfirm);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<ContainerTemplate | null>(null);
  const [busy, setBusy] = useState(false);
  const [deployTarget, setDeployTarget] = useState<ContainerTemplate | null>(null);
  const [deployServers, setDeployServers] = useState<string[]>([]);
  const [deployResults, setDeployResults] = useState<TemplateDeployResult[] | null>(
    null,
  );
  const [deployBusy, setDeployBusy] = useState(false);

  useEffect(() => {
    void loadTemplates();
  }, [loadTemplates]);

  useEffect(() => {
    setDialogOpen(formOpen || deployTarget !== null);
  }, [formOpen, deployTarget, setDialogOpen]);

  const serverName = (id: string): string =>
    allServers.find((s) => s.id === id)?.name ?? id;

  const openCreate = (): void => {
    setEditing(null);
    setFormOpen(true);
  };

  const openEdit = (t: ContainerTemplate): void => {
    setEditing(t);
    setFormOpen(true);
  };

  const submitTemplateForm = async (form: RunFormState): Promise<void> => {
    setBusy(true);
    /* servers are picked in the deploy step; creation keeps editing target
       servers when editing, otherwise defaults to containers-enabled servers
       checked in the form footer via deployServers state. */
    const targetIds = editing ? editing.serverIds : deployServers;
    const saved = await saveTemplate(formToTemplateInput(form, targetIds), editing?.id);
    setBusy(false);
    if (saved) setFormOpen(false);
  };

  const remove = async (t: ContainerTemplate): Promise<void> => {
    const ok = await requestConfirm({
      title: `Delete template ${t.name}?`,
      message: `Delete container template ${t.name}? Deployed containers are not affected.`,
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!ok) return;
    await deleteTemplate(t.id);
  };

  const openDeploy = (t: ContainerTemplate): void => {
    setDeployTarget(t);
    setDeployServers(t.serverIds);
    setDeployResults(null);
  };

  const doDeploy = async (): Promise<void> => {
    if (!deployTarget) return;
    setDeployBusy(true);
    const results = await deployTemplate(deployTarget.id, deployServers);
    setDeployBusy(false);
    if (results) setDeployResults(results);
  };

  return (
    <div data-testid="templates-tab">
      <CardHeader
        eyebrow="Templates"
        title="Container templates"
        actions={
          <Button
            variant="primary"
            size="sm"
            leftIcon={<Plus size={14} />}
            data-testid="templates-create-button"
            onClick={openCreate}
          >
            New template
          </Button>
        }
      />
      {templatesError && (
        <ErrorRetry
          message={templatesError}
          onRetry={() => void loadTemplates({ force: true })}
        />
      )}
      {loading && templates.length === 0 ? (
        <Skeleton lines={3} />
      ) : templates.length === 0 ? (
        <EmptyState
          compact
          icon={<Container size={28} />}
          title="No templates yet"
          body="Create a template from a run specification, then deploy it to one or more servers."
          action={
            <Button
              variant="primary"
              data-testid="templates-create-empty"
              onClick={openCreate}
            >
              Create template
            </Button>
          }
        />
      ) : (
        <div className="templates-list" data-testid="templates-list">
          {templates.map((t) => (
            <Card
              key={t.id}
              className="template-card"
              data-testid={`template-card-${t.id}`}
            >
              <div className="template-card__head">
                <strong>{t.name}</strong>
                <span className="mono muted small">{t.image}</span>
              </div>
              <p className="muted small mono">
                {t.command || "default command"}
                {t.network ? ` · network ${t.network}` : ""}
                {t.restartPolicy ? ` · restart ${t.restartPolicy}` : ""}
              </p>
              <p className="muted small">
                Ports: {t.ports.join(", ") || "—"} · Env: {t.env.length} · Mounts:{" "}
                {t.mounts.length} · Labels: {t.labels.join(", ") || "—"}
              </p>
              <p className="muted small">
                Servers: {t.serverIds.map(serverName).join(", ") || "none yet"}
              </p>
              <div className="container-row-actions">
                <Button
                  size="sm"
                  variant="primary"
                  leftIcon={<Play size={14} />}
                  data-testid={`template-deploy-${t.id}`}
                  onClick={() => openDeploy(t)}
                >
                  Deploy
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  data-testid={`template-edit-${t.id}`}
                  onClick={() => openEdit(t)}
                >
                  Edit
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  leftIcon={<Trash2 size={14} />}
                  data-testid={`template-delete-${t.id}`}
                  onClick={() => void remove(t)}
                >
                  Delete
                </Button>
              </div>
            </Card>
          ))}
        </div>
      )}

      <Modal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        title={editing ? `Edit template ${editing.name}` : "New template"}
        width={680}
        ariaLabel={editing ? "Edit template" : "New template"}
      >
        <TemplateServerPicker
          servers={allServers}
          selected={editing ? editing.serverIds : deployServers}
          onChange={(ids) => {
            setDeployServers(ids);
            if (editing) {
              setEditing({ ...editing, serverIds: ids });
            }
          }}
        />
        <RunContainerForm
          mode="template"
          initial={editing ? templateToForm(editing) : emptyRunForm()}
          submitLabel={editing ? "Save template" : "Create template"}
          busy={busy}
          testIdPrefix="template"
          onSubmit={(form) => void submitTemplateForm(form)}
          onCancel={() => setFormOpen(false)}
        />
      </Modal>

      <Modal
        open={deployTarget !== null}
        onClose={() => setDeployTarget(null)}
        title={deployTarget ? `Deploy ${deployTarget.name}` : "Deploy template"}
        width={540}
        ariaLabel="Deploy template"
      >
        <p className="muted small">
          Choose servers to deploy this template to. Containers are created with the
          template&apos;s image and settings.
        </p>
        <div className="template-servers" data-testid="deploy-servers">
          {allServers.map((s) => (
            <div key={s.id} data-testid={`deploy-server-${s.id}`}>
              <Checkbox
                checked={deployServers.includes(s.id)}
                onChange={(v) =>
                  setDeployServers((prev) =>
                    v ? [...prev, s.id] : prev.filter((x) => x !== s.id),
                  )
                }
                label={`${s.name} (${s.host})${s.containersEnabled ? "" : " — containers off"}`}
              />
            </div>
          ))}
        </div>
        {deployResults && (
          <div data-testid="deploy-results" className="deploy-results">
            <h3>Deploy results</h3>
            <ul>
              {deployResults.map((r) => (
                <li key={r.serverId} data-testid={`deploy-result-${r.serverId}`}>
                  <strong>{serverName(r.serverId)}</strong>:{" "}
                  {r.ok ? (
                    <span className="mono">
                      Success — container {r.containerId ?? "created"}
                    </span>
                  ) : (
                    <span className="form-error">{r.error?.message ?? "Failed"}</span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="container-form__actions">
          <Button variant="ghost" onClick={() => setDeployTarget(null)}>
            Close
          </Button>
          <Button
            variant="primary"
            loading={deployBusy}
            disabled={deployServers.length === 0}
            data-testid="deploy-confirm"
            onClick={() => void doDeploy()}
          >
            Deploy to selected servers
          </Button>
        </div>
      </Modal>
    </div>
  );
}

function TemplateServerPicker({
  servers,
  selected,
  onChange,
}: {
  servers: ServerSnapshot[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  return (
    <fieldset className="template-servers-field">
      <legend>Target servers</legend>
      <div className="template-servers" data-testid="template-servers">
        {servers.map((s) => (
          <div key={s.id} data-testid={`template-server-${s.id}`}>
            <Checkbox
              checked={selected.includes(s.id)}
              onChange={(v) =>
                onChange(v ? [...selected, s.id] : selected.filter((x) => x !== s.id))
              }
              label={`${s.name} (${s.host})`}
            />
          </div>
        ))}
      </div>
      <p className="muted small">
        <Network size={12} aria-hidden="true" /> Servers with containers off will report
        an error when this template is deployed to them.
      </p>
    </fieldset>
  );
}
