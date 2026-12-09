import { useEffect, useMemo, useRef, useState } from "react";
import {
  Cable,
  Globe,
  Loader2,
  MoreHorizontal,
  Play,
  Plus,
  RotateCcw,
  Square,
  TriangleAlert,
} from "lucide-react";
import { formatBytes, formatRate } from "@shared/format";
import type { TunnelSnapshot } from "@shared/types";
import { Page } from "../components/shell/Page";
import { TunnelForm } from "../components/TunnelForm";
import { Badge, type BadgeTone } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import { Card } from "../components/ui/Card";
import { DataTable, type Column } from "../components/ui/DataTable";
import { EmptyState } from "../components/ui/EmptyState";
import { PageHeader } from "../components/ui/PageHeader";
import { Skeleton } from "../components/ui/Skeleton";
import { api, toMeridianError } from "../api/client";
import { copyText, useMediaQuery } from "../lib/hooks";
import {
  createDefaultTunnelForm,
  describeTunnel,
  sshCommandForTunnel,
  TUNNEL_TYPE_INFO,
  tunnelBrowserUrl,
  tunnelCopyAddress,
  type TunnelFormState,
} from "../lib/networking";
import { useAppStore } from "../state/app";
import { useTunnelsStore } from "../state/tunnels";
import { useUiStore } from "../state/ui";

const STATE_TONE: Record<TunnelSnapshot["runtime"]["state"], BadgeTone> = {
  running: "mint",
  starting: "neutral",
  stopped: "neutral",
  error: "red",
};

const STATE_LABEL: Record<TunnelSnapshot["runtime"]["state"], string> = {
  running: "Running",
  starting: "Starting…",
  stopped: "Stopped",
  error: "Error",
};

interface TunnelExample {
  id: string;
  title: string;
  body: string;
  form: (serverId: string) => TunnelFormState;
}

const EXAMPLES: TunnelExample[] = [
  {
    id: "database",
    title: "Database",
    body: "Reach a database on the server's network at localhost:5433.",
    form: (serverId) =>
      createDefaultTunnelForm({
        name: "Production database",
        serverId,
        type: "local",
        bindHost: "127.0.0.1",
        localPort: "5433",
        remoteHost: "db.internal",
        remotePort: "5432",
      }),
  },
  {
    id: "web-admin",
    title: "Web admin UI",
    body: "Open a web interface that only listens on the server.",
    form: (serverId) =>
      createDefaultTunnelForm({
        name: "Web admin UI",
        serverId,
        type: "local",
        bindHost: "127.0.0.1",
        localPort: "8080",
        remoteHost: "127.0.0.1",
        remotePort: "8080",
      }),
  },
  {
    id: "socks",
    title: "SOCKS proxy",
    body: "Route any app's traffic through the server with a local SOCKS5 proxy.",
    form: (serverId) =>
      createDefaultTunnelForm({
        name: "SOCKS proxy",
        serverId,
        type: "dynamic",
        bindHost: "127.0.0.1",
        localPort: "1080",
        remoteHost: "",
        remotePort: "22",
      }),
  },
];

export function Tunnels() {
  const snapshot = useAppStore((s) => s.snapshot);
  const servers = useMemo(() => snapshot?.servers ?? [], [snapshot?.servers]);
  const tunnels = useTunnelsStore((s) => s.tunnels);
  const loading = useTunnelsStore((s) => s.loading);
  const loaded = useTunnelsStore((s) => s.loaded);
  const error = useTunnelsStore((s) => s.error);
  const busy = useTunnelsStore((s) => s.busy);
  const rowErrors = useTunnelsStore((s) => s.rowErrors);
  const rates = useTunnelsStore((s) => s.rates);
  const load = useTunnelsStore((s) => s.load);
  const pushToast = useUiStore((s) => s.pushToast);
  const requestConfirm = useUiStore((s) => s.requestConfirm);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<TunnelSnapshot | null>(null);
  const [initial, setInitial] = useState<TunnelFormState | null>(null);

  useEffect(() => {
    if (!useTunnelsStore.getState().loaded) void load();
  }, [load]);

  const pendingTunnelServerId = useUiStore((s) => s.pendingTunnelServerId);
  const clearPendingTunnelServer = useUiStore((s) => s.clearPendingTunnelServer);
  // Open a new-tunnel form preselected for a server (from its detail page).
  // Adjusting state during render, as in Servers.tsx.
  const [handledTunnelServerId, setHandledTunnelServerId] = useState<string | null>(
    null,
  );
  if (pendingTunnelServerId && pendingTunnelServerId !== handledTunnelServerId) {
    setHandledTunnelServerId(pendingTunnelServerId);
    setEditing(null);
    setInitial(createDefaultTunnelForm({ serverId: pendingTunnelServerId }));
    setFormOpen(true);
  }
  useEffect(() => {
    if (pendingTunnelServerId && pendingTunnelServerId === handledTunnelServerId) {
      clearPendingTunnelServer();
    }
  }, [pendingTunnelServerId, handledTunnelServerId, clearPendingTunnelServer]);

  const serverById = useMemo(() => new Map(servers.map((s) => [s.id, s])), [servers]);
  const runningCount = tunnels.filter((t) => t.runtime.state === "running").length;

  const openCreate = (prefill?: TunnelFormState): void => {
    setEditing(null);
    setInitial(prefill ?? null);
    setFormOpen(true);
  };
  const openExample = (example: TunnelExample): void => {
    openCreate(example.form(servers[0]?.id ?? ""));
  };
  const openEdit = (tunnel: TunnelSnapshot): void => {
    setEditing(tunnel);
    setInitial(null);
    setFormOpen(true);
  };

  const handleStart = async (t: TunnelSnapshot): Promise<void> => {
    await useTunnelsStore.getState().start(t.id);
  };
  const handleStop = async (t: TunnelSnapshot): Promise<void> => {
    await useTunnelsStore.getState().stop(t.id);
  };
  const handleDuplicate = async (t: TunnelSnapshot): Promise<void> => {
    const ok = await useTunnelsStore.getState().duplicate(t);
    if (ok) pushToast({ kind: "success", title: "Tunnel duplicated", message: t.name });
  };
  const handleDelete = async (t: TunnelSnapshot): Promise<void> => {
    const ok = await requestConfirm({
      title: `Delete tunnel "${t.name}"?`,
      message:
        "The tunnel definition will be removed. If it is running it will be stopped first.",
      confirmLabel: "Delete tunnel",
      destructive: true,
    });
    if (!ok) return;
    const done = await useTunnelsStore.getState().remove(t.id);
    if (done) pushToast({ kind: "success", title: "Tunnel deleted", message: t.name });
  };
  const handleCopy = async (text: string): Promise<void> => {
    const ok = await copyText(text);
    if (ok) {
      pushToast({ kind: "success", title: "Copied to clipboard" });
    } else {
      pushToast({
        kind: "error",
        title: "Couldn't copy",
        message: "Clipboard unavailable.",
      });
    }
  };
  const handleOpenBrowser = async (url: string): Promise<void> => {
    try {
      await api.openExternal(url);
    } catch (e) {
      pushToast({
        kind: "error",
        title: "Couldn't open browser",
        message: toMeridianError(e).message,
      });
    }
  };

  // Responsive columns: below 1200px Type/Auto-start leave the DOM entirely
  // (no hidden-column slivers); below 1025px Server also leaves so the
  // flexible Description column keeps at least ~120px.
  const narrow = useMediaQuery("(max-width: 1199px)");
  const veryNarrow = useMediaQuery("(max-width: 1024px)");

  // Width budget (px): fixed columns total ~818, leaving Description the
  // remainder (>=260px at 1440 wide) under the table's fixed layout.
  const columns: Column<TunnelSnapshot>[] = [
    {
      key: "name",
      header: "Name",
      width: "160px",
      sortable: true,
      sortValue: (t) => t.name,
      render: (t) => (
        <span className="net-name-cell" data-testid={`tunnel-row-${t.id}`}>
          <span className="net-name-cell__name" title={t.name}>
            {t.name}
          </span>
          {t.exposed && (
            <span className="net-exposed-badge" data-testid={`tunnel-exposed-${t.id}`}>
              <TriangleAlert size={11} aria-hidden="true" /> Exposed
            </span>
          )}
        </span>
      ),
    },
    {
      key: "type",
      header: "Type",
      width: "76px",
      render: (t) => {
        const fullLabel = TUNNEL_TYPE_INFO[t.type].label;
        const shortLabel = t.type === "dynamic" ? "SOCKS5" : fullLabel;
        return (
          <span className="net-nowrap" title={fullLabel}>
            {shortLabel}
          </span>
        );
      },
    },
    {
      key: "description",
      header: "Description",
      // No width: the flexible column taking the remaining table width.
      render: (t) => {
        // The server has its own column; name it here only when that
        // column is dropped on narrow windows.
        const description = describeTunnel(
          t,
          veryNarrow ? serverById.get(t.serverId)?.name : undefined,
        );
        return (
          <span
            className="mono small net-nowrap"
            title={description}
            data-testid={`tunnel-description-${t.id}`}
          >
            {description}
          </span>
        );
      },
    },
    {
      key: "server",
      header: "Server",
      width: "120px",
      render: (t) => {
        const name = serverById.get(t.serverId)?.name ?? "Unknown server";
        return (
          <span className="net-nowrap" title={name}>
            {name}
          </span>
        );
      },
    },
    {
      key: "state",
      header: "State",
      width: "100px",
      render: (t) => {
        const rowError = rowErrors[t.id];
        const runtimeError = t.runtime.state === "error" ? t.runtime.error : undefined;
        const shown = rowError || runtimeError;
        const isStarting = t.runtime.state === "starting";
        return (
          <span className="net-state-cell" data-testid={`tunnel-state-${t.id}`}>
            <Badge tone={STATE_TONE[t.runtime.state]} dot={!isStarting}>
              {isStarting && (
                <Loader2 size={11} className="btn__spinner" aria-hidden="true" />
              )}
              {STATE_LABEL[t.runtime.state]}
            </Badge>
            {shown && (
              <span
                className="net-state-error"
                role="alert"
                data-testid={`tunnel-error-${t.id}`}
              >
                <span className="net-state-error__text" title={shown}>
                  {shown}
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  leftIcon={<RotateCcw size={12} />}
                  loading={Boolean(busy[t.id])}
                  disabled={Boolean(busy[t.id])}
                  data-testid={`tunnel-retry-${t.id}`}
                  onClick={() => void handleStart(t)}
                >
                  Retry
                </Button>
              </span>
            )}
          </span>
        );
      },
    },
    {
      key: "connections",
      header: <span title="Connections">Conns</span>,
      width: "66px",
      numeric: true,
      render: (t) => (
        <span className="mono" data-testid={`tunnel-connections-${t.id}`}>
          {t.runtime.connections}
        </span>
      ),
    },
    {
      key: "traffic",
      header: "Traffic",
      width: "128px",
      render: (t) => {
        const r = rates[t.id] ?? { inPerSec: 0, outPerSec: 0 };
        return (
          <span className="net-traffic mono small" data-testid={`tunnel-bytes-${t.id}`}>
            <span>
              ↓ {formatBytes(t.runtime.bytesOut)} ↑ {formatBytes(t.runtime.bytesIn)}
            </span>
            <span className="net-traffic__rates">
              {formatRate(r.inPerSec)} · {formatRate(r.outPerSec)}
            </span>
          </span>
        );
      },
    },
    {
      key: "autoStart",
      header: <span title="Auto-start">Auto</span>,
      width: "64px",
      render: (t) => (t.autoStart ? "On" : "Off"),
    },
    {
      key: "actions",
      header: "Actions",
      width: "130px",
      render: (t) => {
        const isBusy = Boolean(busy[t.id]);
        const state = t.runtime.state;
        const server = serverById.get(t.serverId);
        return (
          <span className="net-row-actions" onClick={(e) => e.stopPropagation()}>
            {state === "starting" ? (
              <Button
                variant="secondary"
                size="sm"
                loading
                disabled
                data-testid={`tunnel-starting-${t.id}`}
                aria-label={`Starting tunnel ${t.name}`}
              >
                Starting…
              </Button>
            ) : state === "running" ? (
              <Button
                variant="secondary"
                size="sm"
                leftIcon={<Square size={12} />}
                loading={isBusy}
                disabled={isBusy}
                data-testid={`tunnel-stop-${t.id}`}
                onClick={() => void handleStop(t)}
              >
                Stop
              </Button>
            ) : (
              <Button
                variant="secondary"
                size="sm"
                leftIcon={<Play size={12} />}
                loading={isBusy}
                disabled={isBusy}
                data-testid={`tunnel-start-${t.id}`}
                onClick={() => void handleStart(t)}
              >
                Start
              </Button>
            )}
            <TunnelMoreMenu
              tunnel={t}
              server={
                server
                  ? { host: server.host, username: server.username, port: server.port }
                  : undefined
              }
              busy={isBusy}
              onEdit={() => openEdit(t)}
              onDuplicate={() => void handleDuplicate(t)}
              onDelete={() => void handleDelete(t)}
              onCopy={(text) => void handleCopy(text)}
              onOpenBrowser={(url) => void handleOpenBrowser(url)}
            />
          </span>
        );
      },
    },
  ];

  const showLoading = loading && !loaded;

  return (
    <Page transitionKey="tunnels">
      <PageHeader
        eyebrow="Operate"
        title="Tunnels"
        subtitle={
          tunnels.length === 0
            ? "Forward ports through your servers."
            : `${tunnels.length} tunnel${tunnels.length === 1 ? "" : "s"} · ${runningCount} running`
        }
        actions={
          <Button
            variant="primary"
            leftIcon={<Plus size={15} />}
            data-testid="new-tunnel-button"
            onClick={() => openCreate()}
          >
            New tunnel
          </Button>
        }
      />

      <div className="page__body">
        {error && tunnels.length === 0 && (
          <p className="form-error" role="alert" data-testid="tunnels-error">
            {error}
          </p>
        )}
        <Card>
          {showLoading ? (
            <div data-testid="tunnels-loading">
              <Skeleton lines={4} />
            </div>
          ) : tunnels.length === 0 ? (
            <>
              <EmptyState
                icon={<Cable size={32} />}
                title="No tunnels"
                testId="tunnels-empty"
                body="Create a tunnel to forward ports through a server — reach a database, open a web admin UI, or run a local SOCKS proxy."
                action={
                  <Button
                    variant="primary"
                    leftIcon={<Plus size={15} />}
                    data-testid="new-tunnel-empty"
                    onClick={() => openCreate()}
                  >
                    New tunnel
                  </Button>
                }
              />
              <div className="net-examples" data-testid="tunnel-examples">
                {EXAMPLES.map((example) => (
                  <button
                    key={example.id}
                    type="button"
                    className="net-example"
                    data-testid={`tunnel-example-${example.id}`}
                    onClick={() => openExample(example)}
                  >
                    <span className="net-example__title">{example.title}</span>
                    <span className="net-example__body">{example.body}</span>
                    <span className="net-example__body">
                      {describeTunnel(
                        {
                          name: example.title,
                          type: example.form("").type,
                          bindHost: example.form("").bindHost,
                          localPort: Number(example.form("").localPort),
                          remoteHost: example.form("").remoteHost,
                          remotePort: Number(example.form("").remotePort),
                        },
                        servers[0]?.name,
                      )}
                    </span>
                  </button>
                ))}
              </div>
            </>
          ) : (
            <DataTable
              columns={columns.filter(
                (c) =>
                  !(narrow && (c.key === "type" || c.key === "autoStart")) &&
                  !(veryNarrow && c.key === "server"),
              )}
              rows={tunnels}
              rowKey={(t) => t.id}
              caption="Tunnels"
              className="tunnels-table"
            />
          )}
        </Card>
        <p className="net-help">
          <Globe size={13} aria-hidden="true" /> Tunnels bound to 0.0.0.0 are reachable
          from your network and marked <strong>Exposed</strong>.
        </p>
      </div>

      {formOpen && (
        <TunnelForm
          open={formOpen}
          onClose={() => setFormOpen(false)}
          tunnel={editing}
          initial={initial}
          servers={servers}
        />
      )}
    </Page>
  );
}

/* -------------------------------------------------------------------------- */
/* "More" menu: text-labelled secondary actions, keyboard accessible           */
/* -------------------------------------------------------------------------- */

interface TunnelMenuItem {
  id: string;
  label: string;
  testId: string;
  disabled?: boolean;
  /** Why the item is disabled, shown beside the label. */
  reason?: string;
  destructive?: boolean;
  run: () => void;
}

function TunnelMoreMenu({
  tunnel: t,
  server,
  busy,
  onEdit,
  onDuplicate,
  onDelete,
  onCopy,
  onOpenBrowser,
}: {
  tunnel: TunnelSnapshot;
  server?: { host: string; username: string; port: number };
  busy: boolean;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onCopy: (text: string) => void;
  onOpenBrowser: (url: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const itemRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const state = t.runtime.state;
  const isRunning = state === "running";
  const browserUrl = tunnelBrowserUrl(t);

  const items: TunnelMenuItem[] = [
    {
      id: "edit",
      label: "Edit",
      testId: `tunnel-edit-${t.id}`,
      disabled: state !== "stopped" || busy,
      reason: state !== "stopped" ? "stop to edit" : undefined,
      run: onEdit,
    },
    {
      id: "duplicate",
      label: "Duplicate",
      testId: `tunnel-duplicate-${t.id}`,
      disabled: busy,
      run: onDuplicate,
    },
    {
      id: "copy-address",
      label: "Copy address",
      testId: `tunnel-copy-address-${t.id}`,
      disabled: !isRunning || busy,
      reason: !isRunning ? "available when running" : undefined,
      run: () => onCopy(tunnelCopyAddress(t)),
    },
    {
      id: "copy-ssh",
      label: "Copy ssh command",
      testId: `tunnel-copy-ssh-${t.id}`,
      disabled: busy,
      run: () => onCopy(sshCommandForTunnel(t, server)),
    },
    ...(browserUrl
      ? [
          {
            id: "open-browser",
            label: "Open in browser",
            testId: `tunnel-open-browser-${t.id}`,
            disabled: !isRunning || busy,
            reason: !isRunning ? "available when running" : undefined,
            run: () => onOpenBrowser(browserUrl),
          } satisfies TunnelMenuItem,
        ]
      : []),
    {
      id: "delete",
      label: "Delete",
      testId: `tunnel-delete-${t.id}`,
      disabled: busy,
      destructive: true,
      run: onDelete,
    },
  ];

  const enabledItems = items.filter((i) => !i.disabled);
  const firstEnabledId = enabledItems[0]?.id ?? null;

  // Close on outside click / Escape (Escape returns focus to the trigger).
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => {
      const el = event.target as HTMLElement;
      if (!el.closest(".tunnel-menu-wrap")) setOpen(false);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    // Move focus to the first enabled item when the menu opens.
    if (firstEnabledId) itemRefs.current.get(firstEnabledId)?.focus();
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, firstEnabledId]);

  const focusItemAt = (index: number): void => {
    const item = enabledItems[index];
    if (item) itemRefs.current.get(item.id)?.focus();
  };

  const onItemKeyDown = (event: React.KeyboardEvent, item: TunnelMenuItem): void => {
    const enabledIndex = enabledItems.findIndex((i) => i.id === item.id);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusItemAt((enabledIndex + 1) % enabledItems.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusItemAt((enabledIndex - 1 + enabledItems.length) % enabledItems.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusItemAt(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusItemAt(enabledItems.length - 1);
    } else if (event.key === "Tab") {
      setOpen(false);
    }
    // Enter/Space activate the focused button natively.
  };

  const runItem = (item: TunnelMenuItem): void => {
    if (item.disabled) return;
    setOpen(false);
    triggerRef.current?.focus();
    item.run();
  };

  return (
    <span
      className="tunnel-menu-wrap"
      onClick={(e) => e.stopPropagation()}
      data-testid={`tunnel-menu-${t.id}`}
    >
      <button
        type="button"
        ref={triggerRef}
        className="icon-btn"
        aria-label={`More actions for tunnel ${t.name}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title="More actions"
        data-testid={`tunnel-menu-trigger-${t.id}`}
        onClick={() => setOpen((v) => !v)}
      >
        <MoreHorizontal size={15} aria-hidden="true" />
      </button>
      {open && (
        <span
          className="tunnel-menu"
          role="menu"
          aria-label={`Actions for tunnel ${t.name}`}
          data-testid={`tunnel-menu-list-${t.id}`}
        >
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              ref={(el) => {
                itemRefs.current.set(item.id, el);
              }}
              className={`tunnel-menu__item${item.destructive ? " tunnel-menu__item--danger" : ""}`}
              disabled={item.disabled}
              title={item.reason}
              data-testid={item.testId}
              onClick={() => runItem(item)}
              onKeyDown={(e) => onItemKeyDown(e, item)}
            >
              <span>{item.label}</span>
              {item.reason && (
                <span className="tunnel-menu__reason">{item.reason}</span>
              )}
            </button>
          ))}
        </span>
      )}
    </span>
  );
}
