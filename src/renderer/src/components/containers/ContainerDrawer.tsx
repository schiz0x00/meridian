import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import { formatBytes, formatDateTime, formatPercent } from "@shared/format";
import type { DockerContainer } from "@shared/types";
import { api, toMeridianError } from "../../api/client";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { CopyButton } from "../ui/CopyButton";
import { Drawer } from "../ui/Drawer";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import { Skeleton } from "../ui/Skeleton";
import { Switch } from "../ui/Switch";
import { Tabs } from "../ui/Tabs";
import { InspectView } from "./InspectView";
import { snapshotLogKey, useContainersStore } from "../../state/containers";
import {
  filterLogLines,
  findStats,
  stateLabel,
  stateTone,
  stripAnsi,
} from "../../lib/containers";

interface Props {
  serverId: string;
  container: DockerContainer | null;
  onClose: () => void;
}

export function ContainerDrawer({ serverId, container, onClose }: Props) {
  const [tab, setTab] = useState("logs");
  const close = useCallback(() => {
    setTab("logs");
    onClose();
  }, [onClose]);

  return (
    <Drawer
      open={container !== null}
      onClose={close}
      title={container ? container.name : "Container"}
      width={760}
      className="container-drawer-aside"
      ariaLabel={container ? `Container ${container.name}` : "Container detail"}
    >
      {container && (
        <div className="container-drawer-shell" data-testid="container-drawer">
          <div className="container-drawer__head">
            <Badge tone={stateTone(container.state)} dot>
              {stateLabel(container.state)}
            </Badge>
            <span className="mono muted small">{container.image}</span>
            <span className="mono muted small">{container.id.slice(0, 12)}</span>
            <span className="muted small">{container.status}</span>
          </div>
          <Tabs
            items={[
              { id: "logs", label: "Logs" },
              { id: "inspect", label: "Inspect" },
              { id: "stats", label: "Stats" },
            ]}
            value={tab}
            onChange={setTab}
            label="Container detail sections"
            idPrefix="container-drawer-tabs"
          />
          <div
            className="container-drawer__tabbody"
            role="tabpanel"
            id={`container-drawer-tabs-panel-${tab}`}
            aria-labelledby={`container-drawer-tabs-tab-${tab}`}
            tabIndex={0}
          >
            {tab === "logs" && <LogsTab serverId={serverId} container={container} />}
            {tab === "inspect" && (
              <InspectTab serverId={serverId} container={container} />
            )}
            {tab === "stats" && <StatsTab serverId={serverId} container={container} />}
          </div>
        </div>
      )}
    </Drawer>
  );
}

function LogsTab({
  serverId,
  container,
}: {
  serverId: string;
  container: DockerContainer;
}) {
  const key = snapshotLogKey(serverId, container.id);
  const snapshot = useContainersStore((s) => s.snapshotLogsByKey[key]);
  const loadSnapshotLogs = useContainersStore((s) => s.loadSnapshotLogs);
  const startFollow = useContainersStore((s) => s.startFollow);
  const stopFollow = useContainersStore((s) => s.stopFollow);
  const clearSnapshotLogs = useContainersStore((s) => s.clearSnapshotLogs);
  const clearStreamLogs = useContainersStore((s) => s.clearStreamLogs);
  const streams = useContainersStore((s) => s.logStreams);

  const [tail, setTail] = useState("500");
  const [timestamps, setTimestamps] = useState(false);
  const [wrap, setWrap] = useState(true);
  const [query, setQuery] = useState("");
  const [following, setFollowing] = useState(false);
  const [streamId, setStreamId] = useState<string | null>(null);
  const [followBusy, setFollowBusy] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const stream = streamId ? streams[streamId] : undefined;
  const activeStream =
    stream && stream.serverId === serverId && stream.containerId === container.id
      ? stream
      : undefined;

  const allLines = useMemo(() => {
    const base = activeStream ? activeStream.lines : (snapshot?.lines ?? []);
    const partial = activeStream ? activeStream.partial : (snapshot?.partial ?? "");
    const withPartial = partial ? [...base, partial] : base;
    return withPartial.map(stripAnsi);
  }, [activeStream, snapshot]);

  const visibleLines = useMemo(
    () => filterLogLines(allLines, query),
    [allLines, query],
  );

  const streamEnded = activeStream?.endedReason ?? null;

  /* Snapshot load; re-runs when tail/timestamps change. */
  useEffect(() => {
    void loadSnapshotLogs(serverId, container.id, {
      tail: Number(tail),
      timestamps,
    });
  }, [serverId, container.id, loadSnapshotLogs, tail, timestamps]);

  /* Stop any stream when the tab/container unmounts. */
  useEffect(() => {
    return () => {
      if (streamId) void stopFollow(streamId);
    };
  }, [streamId, stopFollow]);

  /* Auto-scroll unless the user scrolled up. */
  useEffect(() => {
    if (!autoScroll) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [visibleLines, autoScroll]);

  const onScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    setAutoScroll(nearBottom);
  };

  const reload = (): void => {
    if (following && streamId) {
      void stopFollow(streamId);
      setFollowing(false);
      setStreamId(null);
    }
    void loadSnapshotLogs(serverId, container.id, {
      tail: Number(tail),
      timestamps,
    });
  };

  const toggleFollow = async (next: boolean): Promise<void> => {
    if (next) {
      setFollowBusy(true);
      const id = await startFollow(serverId, container.id, {
        tail: Number(tail),
        timestamps,
      });
      setFollowBusy(false);
      if (id) {
        setStreamId(id);
        setFollowing(true);
        setAutoScroll(true);
      }
    } else {
      if (streamId) await stopFollow(streamId);
      setFollowing(false);
    }
  };

  const clearView = (): void => {
    if (activeStream && streamId) clearStreamLogs(streamId);
    else clearSnapshotLogs(serverId, container.id);
  };

  return (
    <div className="logs-tab" data-testid="drawer-logs">
      <div className="logs-controls">
        <Select
          label="Log tail"
          value={tail}
          onChange={setTail}
          options={[
            { value: "100", label: "Last 100 lines" },
            { value: "500", label: "Last 500 lines" },
            { value: "1000", label: "Last 1000 lines" },
            { value: "5000", label: "Last 5000 lines" },
          ]}
          testId="logs-tail"
          className="logs-controls__tail"
        />
        <Button
          variant="secondary"
          size="sm"
          leftIcon={<RefreshCw size={14} />}
          data-testid="logs-reload"
          onClick={reload}
        >
          Reload
        </Button>
        <button
          type="button"
          className="logs-follow-btn"
          data-testid="logs-follow-toggle"
          aria-pressed={following}
          aria-label={following ? "Stop following logs" : "Follow logs"}
          disabled={followBusy}
          onClick={() => void toggleFollow(!following)}
        >
          {followBusy ? "Following…" : following ? "Stop following" : "Follow"}
        </button>
      </div>
      <div className="logs-controls">
        <Switch
          checked={wrap}
          onChange={setWrap}
          label="Wrap"
          aria-label="Wrap log lines"
        />
        <Switch
          checked={timestamps}
          onChange={setTimestamps}
          label="Timestamps"
          aria-label="Show timestamps"
        />
        <div className="logs-search">
          <Search size={14} aria-hidden="true" />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Filter log lines"
            placeholder="Filter lines…"
            data-testid="logs-search"
          />
        </div>
        <CopyButton
          text={visibleLines.join("\n")}
          label="Copy"
          variant="secondary"
          size="sm"
        />
        <Button
          variant="secondary"
          size="sm"
          data-testid="logs-clear"
          onClick={clearView}
        >
          Clear view
        </Button>
      </div>
      <p className="muted small" data-testid="logs-status">
        {following
          ? "Following — new lines stream in."
          : snapshot?.loading
            ? "Loading logs…"
            : `${visibleLines.length} lines`}
        {!autoScroll && (
          <>
            {" "}
            · auto-scroll paused{" "}
            <button
              type="button"
              className="link-button"
              data-testid="logs-jump-latest"
              onClick={() => {
                setAutoScroll(true);
                const el = scrollRef.current;
                if (el) el.scrollTop = el.scrollHeight;
              }}
            >
              Jump to latest
            </button>
          </>
        )}
      </p>
      {streamEnded && (
        <p className="logs-ended" role="status" data-testid="logs-stream-end">
          Log stream ended ({streamEnded})
          {activeStream?.endMessage ? `: ${activeStream.endMessage}` : ""}
        </p>
      )}
      {snapshot?.error && !activeStream && (
        <p className="form-error" role="alert" data-testid="logs-error">
          {snapshot.error}
        </p>
      )}
      {snapshot?.truncated && (
        <p className="muted small">Log output truncated by the server.</p>
      )}
      <div
        ref={scrollRef}
        onScroll={onScroll}
        className={`logs-view ${wrap ? "logs-view--wrap" : "logs-view--nowrap"}`}
        data-testid="logs-output"
        tabIndex={0}
        aria-label="Container logs"
      >
        {snapshot?.loading && !activeStream && visibleLines.length === 0 ? (
          <Skeleton lines={4} />
        ) : visibleLines.length === 0 ? (
          <p className="muted small logs-empty">No log lines.</p>
        ) : (
          visibleLines.map((line, i) => (
            <div key={i} className="logs-view__line">
              {line || " "}
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function InspectTab({
  serverId,
  container,
}: {
  serverId: string;
  container: DockerContainer;
}) {
  const [state, setState] = useState<{
    text: string | null;
    error: string | null;
    loading: boolean;
  }>({ text: null, error: null, loading: true });
  const [nonce, setNonce] = useState(0);
  const { text, error, loading } = state;

  useEffect(() => {
    let cancelled = false;
    api
      .containersInspect(serverId, container.id)
      .then((result) => {
        if (!cancelled) setState({ text: result, error: null, loading: false });
      })
      .catch((err: unknown) => {
        if (!cancelled)
          setState({
            text: null,
            error: toMeridianError(err).message,
            loading: false,
          });
      });
    return () => {
      cancelled = true;
    };
  }, [serverId, container.id, nonce]);

  return (
    <div data-testid="drawer-inspect">
      <div className="inspect-tab__toolbar">
        <Button
          variant="secondary"
          size="sm"
          leftIcon={<RefreshCw size={14} />}
          loading={loading}
          data-testid="inspect-refresh"
          onClick={() => {
            setState((s) => ({ ...s, loading: true, error: null }));
            setNonce((n) => n + 1);
          }}
        >
          Refresh
        </Button>
      </div>
      {error && (
        <p className="form-error" role="alert" data-testid="inspect-error">
          {error}
        </p>
      )}
      {loading && !text && <Skeleton lines={6} />}
      {text && <InspectView text={text} />}
      {!loading && !text && !error && <p className="muted small">No inspect output.</p>}
    </div>
  );
}

function StatsTab({
  serverId,
  container,
}: {
  serverId: string;
  container: DockerContainer;
}) {
  const stats = useContainersStore((s) => s.statsByServer[serverId]);
  const loading = useContainersStore((s) => s.statsLoadingByServer[serverId]);
  const error = useContainersStore((s) => s.statsErrorByServer[serverId]);
  const sampledAt = useContainersStore((s) => s.statsLoadedAtByServer[serverId]);
  const loadStats = useContainersStore((s) => s.loadStats);

  useEffect(() => {
    void loadStats(serverId);
  }, [serverId, loadStats]);

  const found = stats ? findStats(stats, container) : undefined;

  return (
    <div data-testid="drawer-stats">
      <div className="inspect-tab__toolbar">
        <Button
          variant="secondary"
          size="sm"
          leftIcon={<RefreshCw size={14} />}
          loading={loading}
          data-testid="stats-refresh"
          onClick={() => void loadStats(serverId, { force: true })}
        >
          Refresh stats
        </Button>
      </div>
      {error && (
        <p className="form-error" role="alert" data-testid="stats-error">
          {error}
        </p>
      )}
      {loading && !found && <Skeleton lines={4} />}
      {found ? (
        <dl className="facts facts--grid" data-testid="stats-values">
          <div className="fact">
            <dt className="fact__label">CPU</dt>
            <dd className="fact__value mono" data-testid="stats-cpu">
              {formatPercent(found.cpuPercent, 1)}
            </dd>
          </div>
          <div className="fact">
            <dt className="fact__label">Memory</dt>
            <dd className="fact__value mono" data-testid="stats-memory">
              {formatBytes(found.memoryUsed)} / {formatBytes(found.memoryLimit)} (
              {formatPercent(found.memoryPercent, 1)})
            </dd>
          </div>
          <div className="fact">
            <dt className="fact__label">Network in</dt>
            <dd className="fact__value mono">{formatBytes(found.netRx)}</dd>
          </div>
          <div className="fact">
            <dt className="fact__label">Network out</dt>
            <dd className="fact__value mono">{formatBytes(found.netTx)}</dd>
          </div>
          <div className="fact">
            <dt className="fact__label">Block read</dt>
            <dd className="fact__value mono">{formatBytes(found.blockRead)}</dd>
          </div>
          <div className="fact">
            <dt className="fact__label">Block write</dt>
            <dd className="fact__value mono">{formatBytes(found.blockWrite)}</dd>
          </div>
          <div className="fact">
            <dt className="fact__label">PIDs</dt>
            <dd className="fact__value mono" data-testid="stats-pids">
              {found.pids}
            </dd>
          </div>
        </dl>
      ) : (
        !loading && (
          <p className="muted small" data-testid="stats-empty">
            No stats available — stats are only reported for running containers.
          </p>
        )
      )}
      {found && sampledAt !== undefined && (
        <p className="muted small stats-sampled" data-testid="stats-sampled-at">
          Sampled {formatDateTime(sampledAt)}
        </p>
      )}
    </div>
  );
}
