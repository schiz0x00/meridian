import { useCallback, useEffect, useMemo, useState } from "react";
import { FolderOpen, RefreshCw, ScrollText, Trash2 } from "lucide-react";
import type { LogEntry, LogLevel } from "@shared/types";
import { formatDateTime } from "@shared/format";
import { api, toMeridianError } from "../api/client";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { SectionHeader } from "../components/ui/SectionHeader";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { Select } from "../components/ui/Select";
import { Input } from "../components/ui/Input";
import { Badge, type BadgeTone } from "../components/ui/Badge";
import { EmptyState } from "../components/ui/EmptyState";
import { Skeleton } from "../components/ui/Skeleton";
import { Tabs } from "../components/ui/Tabs";
import { AuditPanel } from "../components/security/AuditPanel";
import { useAuditStore } from "../state/audit";
import { useUiStore } from "../state/ui";

const LEVEL_TONE: Record<LogLevel, BadgeTone> = {
  debug: "neutral",
  info: "blue",
  warn: "amber",
  error: "red",
};

export function Logs({ embedded = false }: { embedded?: boolean }) {
  const pushToast = useUiStore((s) => s.pushToast);
  const requestConfirm = useUiStore((s) => s.requestConfirm);

  const [entries, setEntries] = useState<LogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [level, setLevel] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [tab, setTab] = useState<"app" | "audit">("app");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const list = await api.listLogs(500);
      setEntries(list);
    } catch (error) {
      pushToast({
        kind: "error",
        title: "Couldn't load logs",
        message: toMeridianError(error).message,
      });
    } finally {
      setLoading(false);
    }
  }, [pushToast]);

  useEffect(() => {
    let cancelled = false;
    const run = async (): Promise<void> => {
      try {
        const list = await api.listLogs(500);
        if (!cancelled) setEntries(list);
      } catch (error) {
        if (!cancelled)
          pushToast({
            kind: "error",
            title: "Couldn't load logs",
            message: toMeridianError(error).message,
          });
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [pushToast]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return entries.filter((e) => {
      if (level !== "all" && e.level !== level) return false;
      if (q && !e.message.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [entries, level, search]);

  const clear = async (): Promise<void> => {
    const ok = await requestConfirm({
      title: "Clear logs",
      message: "Delete all log entries? This cannot be undone.",
      confirmLabel: "Clear logs",
      destructive: true,
    });
    if (!ok) return;
    try {
      await api.clearLogs();
      setEntries([]);
      pushToast({ kind: "success", title: "Logs cleared" });
    } catch (error) {
      pushToast({
        kind: "error",
        title: "Couldn't clear logs",
        message: toMeridianError(error).message,
      });
    }
  };

  const openFolder = async (): Promise<void> => {
    try {
      await api.openLogFolder();
    } catch (error) {
      pushToast({
        kind: "error",
        title: "Couldn't open log folder",
        message: toMeridianError(error).message,
      });
    }
  };

  const toggleExpand = (id: string): void => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <LogsView
      entries={filtered}
      total={entries.length}
      loading={loading}
      level={level}
      setLevel={setLevel}
      search={search}
      setSearch={setSearch}
      expanded={expanded}
      toggleExpand={toggleExpand}
      onRefresh={() => {
        setLoading(true);
        void load();
      }}
      onClear={() => void clear()}
      onOpenFolder={() => void openFolder()}
      tab={tab}
      setTab={setTab}
      embedded={embedded}
    />
  );
}

function LogsView(props: {
  embedded: boolean;
  entries: LogEntry[];
  total: number;
  loading: boolean;
  level: string;
  setLevel: (v: string) => void;
  search: string;
  setSearch: (v: string) => void;
  expanded: Set<string>;
  toggleExpand: (id: string) => void;
  onRefresh: () => void;
  onClear: () => void;
  onOpenFolder: () => void;
  tab: "app" | "audit";
  setTab: (tab: "app" | "audit") => void;
}) {
  const auditCount = useAuditStore((s) => s.entries.length);
  const onAuditTab = props.tab === "audit";
  const count = onAuditTab ? auditCount : props.total;
  return (
    <Page transitionKey="logs">
      {props.embedded ? (
        <SectionHeader
          title="Logs"
          subtitle={`${count} entr${count === 1 ? "y" : "ies"}`}
          actions={
            onAuditTab ? undefined : (
              <>
                <Button
                  variant="secondary"
                  leftIcon={<RefreshCw size={15} />}
                  onClick={props.onRefresh}
                >
                  Refresh
                </Button>
                <Button
                  variant="secondary"
                  leftIcon={<FolderOpen size={15} />}
                  onClick={props.onOpenFolder}
                >
                  Open folder
                </Button>
                <Button
                  variant="danger"
                  leftIcon={<Trash2 size={15} />}
                  onClick={props.onClear}
                >
                  Clear
                </Button>
              </>
            )
          }
        />
      ) : (
        <PageHeader
          eyebrow="Tools"
          title="Logs"
          subtitle={`${count} entr${count === 1 ? "y" : "ies"}`}
          actions={
            onAuditTab ? undefined : (
              <>
                <Button
                  variant="secondary"
                  leftIcon={<RefreshCw size={15} />}
                  onClick={props.onRefresh}
                >
                  Refresh
                </Button>
                <Button
                  variant="secondary"
                  leftIcon={<FolderOpen size={15} />}
                  onClick={props.onOpenFolder}
                >
                  Open folder
                </Button>
                <Button
                  variant="danger"
                  leftIcon={<Trash2 size={15} />}
                  onClick={props.onClear}
                >
                  Clear
                </Button>
              </>
            )
          }
        />
      )}
      <div className="page__body">
        <Tabs
          label="Log type"
          value={props.tab}
          onChange={(id) => props.setTab(id as "app" | "audit")}
          items={[
            { id: "app", label: "Application logs" },
            { id: "audit", label: "Audit" },
          ]}
          className="logs-tabs"
          idPrefix="logs-tabs"
        />
        <div
          role="tabpanel"
          id={`logs-tabs-panel-${props.tab}`}
          aria-labelledby={`logs-tabs-tab-${props.tab}`}
          tabIndex={0}
        >
          {props.tab === "audit" ? (
            <AuditPanel />
          ) : (
            <Card padded={false}>
              <div className="toolbar">
                <Select
                  label="Level"
                  hideLabel
                  value={props.level}
                  onChange={props.setLevel}
                  options={[
                    { value: "all", label: "All levels" },
                    { value: "debug", label: "Debug" },
                    { value: "info", label: "Info" },
                    { value: "warn", label: "Warn" },
                    { value: "error", label: "Error" },
                  ]}
                  className="toolbar__select"
                />
                <div className="toolbar__search">
                  <Input
                    type="search"
                    placeholder="Filter messages…"
                    value={props.search}
                    onChange={(e) => props.setSearch(e.target.value)}
                    aria-label="Filter log messages"
                  />
                </div>
              </div>

              {props.loading ? (
                <div className="logs-loading">
                  <Skeleton lines={6} />
                </div>
              ) : props.entries.length === 0 ? (
                <EmptyState
                  icon={<ScrollText size={28} />}
                  title="No log entries"
                  body="Logs from the app will appear here."
                />
              ) : (
                <div className="logs-table-wrap" data-testid="logs-table">
                  <table className="logs-table">
                    <thead>
                      <tr>
                        <th>Time</th>
                        <th>Level</th>
                        <th>Message</th>
                      </tr>
                    </thead>
                    <tbody>
                      {props.entries.map((e) => {
                        const isOpen = props.expanded.has(e.id);
                        const hasContext =
                          e.context && Object.keys(e.context).length > 0;
                        return (
                          <LogRow
                            key={e.id}
                            entry={e}
                            isOpen={isOpen}
                            hasContext={Boolean(hasContext)}
                            onToggle={() => props.toggleExpand(e.id)}
                          />
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          )}
        </div>
      </div>
    </Page>
  );
}

function LogRow({
  entry,
  isOpen,
  hasContext,
  onToggle,
}: {
  entry: LogEntry;
  isOpen: boolean;
  hasContext: boolean;
  onToggle: () => void;
}) {
  return (
    <>
      <tr
        className={hasContext ? "logs-row logs-row--clickable" : "logs-row"}
        onClick={hasContext ? onToggle : undefined}
      >
        <td className="mono small">{formatDateTime(entry.timestamp)}</td>
        <td>
          <Badge tone={LEVEL_TONE[entry.level] ?? "neutral"}>{entry.level}</Badge>
        </td>
        <td className="logs-message">
          {entry.message}
          {hasContext && <span className="logs-expand-hint">{isOpen ? "▾" : "▸"}</span>}
        </td>
      </tr>
      {isOpen && hasContext && (
        <tr className="logs-context-row">
          <td colSpan={3}>
            <pre className="logs-context mono">
              {JSON.stringify(entry.context, null, 2)}
            </pre>
          </td>
        </tr>
      )}
    </>
  );
}
