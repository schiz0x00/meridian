import { useEffect, useMemo, useState } from "react";
import { Play, Plus, RotateCw, Search, Square } from "lucide-react";
import {
  formatBytes,
  formatDateTime,
  formatPercent,
  relativeTime,
} from "@shared/format";
import type { ContainerAction, DockerContainer } from "@shared/types";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Checkbox } from "../ui/Checkbox";
import { DataTable, type Column } from "../ui/DataTable";
import { EmptyState } from "../ui/EmptyState";
import { IconButton } from "../ui/IconButton";
import { Input } from "../ui/Input";
import { Modal } from "../ui/Modal";
import { Select } from "../ui/Select";
import { Skeleton } from "../ui/Skeleton";
import { ContainerDrawer } from "./ContainerDrawer";
import { RowActionsMenu } from "./RowActionsMenu";
import { RunContainerForm } from "./RunContainerForm";
import { useContainersStore } from "../../state/containers";
import { useUiStore } from "../../state/ui";
import {
  actionLabel,
  countRunning,
  emptyRunForm,
  filterContainers,
  formToRunSpec,
  formatPorts,
  mergeStats,
  requiresConfirm,
  sortContainers,
  stateLabel,
  stateTone,
  validActionsForState,
  type RunFormState,
} from "../../lib/containers";

const STATE_FILTERS = [
  { value: "all", label: "All states" },
  { value: "running", label: "Running" },
  { value: "paused", label: "Paused" },
  { value: "created", label: "Created" },
  { value: "exited", label: "Exited" },
  { value: "restarting", label: "Restarting" },
  { value: "dead", label: "Dead" },
];

/**
 * Container table for one server: search/filter, per-state actions with
 * confirms, run form, and the detail drawer. Shared by the Containers page
 * and the server detail Containers tab.
 */
export function ContainerPanel({
  serverId,
  showRunButton = true,
}: {
  serverId: string;
  showRunButton?: boolean;
}) {
  const overview = useContainersStore((s) => s.overviewByServer[serverId]);
  const loading = useContainersStore((s) => s.overviewLoadingByServer[serverId]);
  const error = useContainersStore((s) => s.overviewErrorByServer[serverId]);
  const stats = useContainersStore((s) => s.statsByServer[serverId]);
  const actionBusy = useContainersStore((s) => s.actionBusy);
  const highlighted = useContainersStore((s) => s.highlightedByServer[serverId]);
  const loadOverview = useContainersStore((s) => s.loadOverview);
  const loadStats = useContainersStore((s) => s.loadStats);
  const runAction = useContainersStore((s) => s.runAction);
  const runContainer = useContainersStore((s) => s.runContainer);
  const requestConfirm = useUiStore((s) => s.requestConfirm);

  const [query, setQuery] = useState("");
  const [stateFilter, setStateFilter] = useState("all");
  const [selected, setSelected] = useState<DockerContainer | null>(null);
  const [runOpen, setRunOpen] = useState(false);
  const [runBusy, setRunBusy] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<DockerContainer | null>(null);
  const [removeForce, setRemoveForce] = useState(false);
  const [removeVolumes, setRemoveVolumes] = useState(false);

  useEffect(() => {
    void loadOverview(serverId);
    void loadStats(serverId);
  }, [serverId, loadOverview, loadStats]);

  const containers = useMemo(() => {
    const raw = overview?.containers ?? [];
    const merged = stats ? mergeStats(raw, stats) : raw;
    return sortContainers(filterContainers(merged, { query, state: stateFilter }));
  }, [overview, stats, query, stateFilter]);

  /* Keep the drawer pointing at the freshest row after refreshes. */
  const selectedFresh = useMemo(() => {
    if (!selected) return null;
    return (
      (overview?.containers ?? []).find(
        (c) => c.id === selected.id || c.name === selected.name,
      ) ?? selected
    );
  }, [selected, overview]);

  const runningCount = overview ? countRunning(overview.containers) : 0;

  const doAction = async (
    container: DockerContainer,
    action: ContainerAction,
  ): Promise<void> => {
    if (action === "remove") {
      setRemoveTarget(container);
      setRemoveForce(false);
      setRemoveVolumes(false);
      return;
    }
    if (requiresConfirm(action)) {
      const ok = await requestConfirm({
        title: `${actionLabel(action)} container ${container.name}?`,
        message:
          action === "kill"
            ? `Kill ${container.name}? The container process will be terminated immediately.`
            : `Stop container ${container.name}? Running processes inside it will be stopped.`,
        confirmLabel: actionLabel(action),
        destructive: true,
      });
      if (!ok) return;
    }
    await runAction(serverId, container.id, container.name, action);
  };

  const confirmRemove = async (): Promise<void> => {
    if (!removeTarget) return;
    const target = removeTarget;
    setRemoveTarget(null);
    await runAction(serverId, target.id, target.name, "remove", {
      force: removeForce,
      removeVolumes,
    });
    if (selected?.id === target.id) setSelected(null);
  };

  const submitRun = async (form: RunFormState): Promise<void> => {
    setRunBusy(true);
    const result = await runContainer(serverId, formToRunSpec(form));
    setRunBusy(false);
    if (result) setRunOpen(false);
  };

  const columns: Column<DockerContainer>[] = [
    {
      key: "state",
      header: "State",
      sortable: true,
      sortValue: (c) => c.state,
      width: "90px",
      className: "containers-col-state",
      render: (c) => (
        <Badge tone={stateTone(c.state)} dot>
          {stateLabel(c.state)}
        </Badge>
      ),
    },
    {
      key: "name",
      header: "Name",
      sortable: true,
      sortValue: (c) => c.name,
      /* No fixed width: the name column takes the flexible remainder. */
      render: (c) => (
        <span className="mono containers-cell-name" title={c.name}>
          {c.name}
        </span>
      ),
    },
    {
      key: "image",
      header: "Image",
      sortable: true,
      sortValue: (c) => c.image,
      width: "125px",
      render: (c) => (
        <span className="mono containers-cell-image" title={c.image}>
          {c.image}
        </span>
      ),
    },
    {
      key: "ports",
      header: "Ports",
      width: "100px",
      className: "containers-col-ports",
      render: (c) => (
        <span className="mono containers-cell-ports">{formatPorts(c.ports)}</span>
      ),
    },
    {
      key: "status",
      header: "Status",
      secondary: true,
      width: "105px",
      className: "containers-col-status",
      render: (c) => <span className="containers-cell-status">{c.status}</span>,
    },
    {
      key: "created",
      header: "Created",
      sortable: true,
      sortValue: (c) => c.createdAt,
      secondary: true,
      width: "88px",
      className: "containers-col-created",
      render: (c) => (
        <span className="containers-cell-created" title={formatDateTime(c.createdAt)}>
          {relativeTime(c.createdAt)}
        </span>
      ),
    },
    {
      key: "cpu",
      header: "CPU %",
      numeric: true,
      width: "60px",
      sortable: true,
      sortValue: (c) => c.cpuPercent ?? null,
      render: (c) => (
        <span className="mono containers-cell-num">
          {c.cpuPercent !== undefined ? formatPercent(c.cpuPercent, 1) : "—"}
        </span>
      ),
    },
    {
      key: "memory",
      header: "Memory",
      numeric: true,
      width: "85px",
      sortable: true,
      sortValue: (c) => c.memoryUsed ?? null,
      render: (c) => {
        if (c.memoryUsed === undefined) {
          return <span className="mono containers-cell-num">—</span>;
        }
        const pct =
          c.memoryLimit !== undefined && c.memoryLimit > 0
            ? (c.memoryUsed / c.memoryLimit) * 100
            : null;
        const tip =
          c.memoryLimit !== undefined
            ? `of ${formatBytes(c.memoryLimit)}${pct !== null ? ` (${formatPercent(pct, 1)})` : ""}`
            : undefined;
        return (
          <span className="mono containers-cell-num" title={tip}>
            {formatBytes(c.memoryUsed)}
          </span>
        );
      },
    },
    {
      key: "actions",
      header: "Actions",
      width: "118px",
      className: "containers-col-actions",
      render: (c) => {
        const busyAction = actionBusy[`${serverId}:${c.id}`];
        const valid = validActionsForState(c.state);
        const primary: ContainerAction | null =
          c.state === "running" || c.state === "restarting"
            ? "stop"
            : c.state === "exited" || c.state === "created"
              ? "start"
              : null;
        const showRestart = valid.includes("restart");
        const moreActions = valid.filter((a) => a !== primary && a !== "restart");
        const busy = busyAction !== undefined;
        return (
          <div className="container-row-actions">
            {primary && (
              <IconButton
                size="sm"
                label={`${actionLabel(primary)} container ${c.name}`}
                tooltip={actionLabel(primary)}
                icon={primary === "start" ? <Play size={15} /> : <Square size={15} />}
                disabled={busy}
                data-testid={`container-action-${primary}-${c.name}`}
                aria-label={`${actionLabel(primary)} container ${c.name}`}
                onClick={() => void doAction(c, primary)}
              />
            )}
            {showRestart && (
              <IconButton
                size="sm"
                label={`Restart container ${c.name}`}
                tooltip="Restart"
                icon={<RotateCw size={15} />}
                disabled={busy}
                data-testid={`container-action-restart-${c.name}`}
                aria-label={`Restart container ${c.name}`}
                onClick={() => void doAction(c, "restart")}
              />
            )}
            <RowActionsMenu
              containerName={c.name}
              actions={moreActions}
              disabled={busy}
              busyAction={busyAction}
              onAction={(action) => void doAction(c, action)}
            />
          </div>
        );
      },
    },
  ];

  if (error && !overview) {
    return (
      <div data-testid="containers-panel-error">
        <EmptyState
          icon={<Play size={28} />}
          title="Couldn't load containers"
          body={error}
          action={
            <Button
              variant="secondary"
              data-testid="containers-retry"
              onClick={() => void loadOverview(serverId, { force: true })}
            >
              Retry
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <div data-testid="containers-panel">
      <div
        className="filter-bar containers-toolbar"
        role="group"
        aria-label="Container filters"
      >
        <div className="filter-bar__search">
          <Search size={14} aria-hidden="true" />
          <Input
            type="search"
            placeholder="Search containers…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search containers"
            data-testid="containers-search"
          />
        </div>
        <Select
          label="State filter"
          hideLabel
          value={stateFilter}
          onChange={setStateFilter}
          options={STATE_FILTERS}
          testId="containers-state-filter"
          className="toolbar__select"
        />
        <span className="muted small" data-testid="containers-count">
          {runningCount} running / {overview?.containers.length ?? 0} total
        </span>
        <div className="filter-bar__spacer" />
        {showRunButton && (
          <Button
            variant="primary"
            leftIcon={<Plus size={15} />}
            data-testid="run-container-button"
            onClick={() => setRunOpen(true)}
          >
            Run container
          </Button>
        )}
      </div>

      {loading && !overview ? (
        <div aria-label="Loading containers">
          <Skeleton lines={4} />
        </div>
      ) : (
        <div data-testid="containers-table">
          <DataTable
            className="containers-data-table"
            columns={columns}
            rows={containers}
            rowKey={(c) => c.id}
            caption="Containers"
            onRowClick={(c) => setSelected(c)}
            selectedKey={selectedFresh?.id ?? null}
            rowClassName={(c) =>
              highlighted && (c.id === highlighted || c.name === highlighted)
                ? "containers-row--highlight"
                : ""
            }
            empty={
              (overview?.containers.length ?? 0) === 0
                ? "No containers on this server yet. Run one to get started."
                : "No containers match the current search and filter."
            }
          />
        </div>
      )}

      <ContainerDrawer
        serverId={serverId}
        container={selectedFresh}
        onClose={() => setSelected(null)}
      />

      <Modal
        open={runOpen}
        onClose={() => setRunOpen(false)}
        title="Run container"
        width={640}
        ariaLabel="Run container"
      >
        <RunContainerForm
          mode="run"
          initial={emptyRunForm()}
          submitLabel="Run container"
          busy={runBusy}
          testIdPrefix="run"
          onSubmit={(form) => void submitRun(form)}
          onCancel={() => setRunOpen(false)}
        />
      </Modal>

      <Modal
        open={removeTarget !== null}
        onClose={() => setRemoveTarget(null)}
        title={
          removeTarget ? `Remove container ${removeTarget.name}?` : "Remove container"
        }
        width={460}
        ariaLabel="Remove container"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRemoveTarget(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              data-testid="container-remove-confirm"
              onClick={() => void confirmRemove()}
            >
              Remove container
            </Button>
          </>
        }
      >
        <p className="confirm__message">
          Remove container {removeTarget?.name}? This cannot be undone.
        </p>
        <div className="container-remove-options">
          <div data-testid="container-remove-force">
            <Checkbox
              checked={removeForce}
              onChange={setRemoveForce}
              label="Force remove (needed for running containers)"
            />
          </div>
          <div data-testid="container-remove-volumes">
            <Checkbox
              checked={removeVolumes}
              onChange={setRemoveVolumes}
              label="Also remove attached volumes"
            />
          </div>
        </div>
      </Modal>
    </div>
  );
}
