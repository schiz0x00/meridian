import { useEffect, useMemo, useState } from "react";
import {
  Bell,
  BellOff,
  Check,
  Copy,
  Pencil,
  Plus,
  Search,
  Sparkles,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { formatDateTime, formatDuration, relativeTime } from "@shared/format";
import type { AlertEvent, AlertRule } from "@shared/types";
import { Page } from "../components/shell/Page";
import { AlertRuleForm } from "../components/AlertRuleForm";
import { Button } from "../components/ui/Button";
import { Card } from "../components/ui/Card";
import { Badge } from "../components/ui/Badge";
import { DataTable, type Column } from "../components/ui/DataTable";
import { EmptyState } from "../components/ui/EmptyState";
import { IconButton } from "../components/ui/IconButton";
import { Input } from "../components/ui/Input";
import { PageHeader } from "../components/ui/PageHeader";
import { Select } from "../components/ui/Select";
import { Skeleton } from "../components/ui/Skeleton";
import { Switch } from "../components/ui/Switch";
import { Tabs } from "../components/ui/Tabs";
import {
  DEFAULT_ALERT_FILTERS,
  customMetricScope,
  duplicateRuleInput,
  filterAlerts,
  formatValueVsThreshold,
  isAcknowledgedAlert,
  isActiveAlert,
  ruleScopeLabel,
  severityLabel,
  severityTone,
  sortAlerts,
  suggestedRules,
  summarizeRule,
  type AlertFilters,
} from "../lib/alerts";
import { useMediaQuery } from "../lib/hooks";
import { useAppStore } from "../state/app";
import { useAlertsStore } from "../state/alerts";
import { useUiStore } from "../state/ui";

export function Alerts() {
  const snapshot = useAppStore((s) => s.snapshot);
  const servers = useMemo(() => snapshot?.servers ?? [], [snapshot?.servers]);
  const groups = useMemo(() => snapshot?.groups ?? [], [snapshot?.groups]);
  const rules = useAlertsStore((s) => s.rules);
  const alerts = useAlertsStore((s) => s.alerts);
  const activeCount = useAlertsStore((s) => s.activeCount);
  const loading = useAlertsStore((s) => s.loading);
  const loaded = useAlertsStore((s) => s.loaded);
  const error = useAlertsStore((s) => s.error);
  const busy = useAlertsStore((s) => s.busy);
  const load = useAlertsStore((s) => s.load);
  const navigate = useUiStore((s) => s.navigate);
  const pushToast = useUiStore((s) => s.pushToast);
  const requestConfirm = useUiStore((s) => s.requestConfirm);

  const [tab, setTab] = useState("history");
  const [filters, setFilters] = useState<AlertFilters>(DEFAULT_ALERT_FILTERS);
  const [formOpen, setFormOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<AlertRule | null>(null);
  // Below 1100px the Triggered column is dropped so the alert text in the
  // history table keeps its space (duration stays).
  const showTriggered = useMediaQuery("(min-width: 1100px)");
  // Shared 1s ticker for active-alert durations.
  const [now, setNow] = useState(() => Date.now());
  const hasActiveAlert = alerts.some(isActiveAlert);

  useEffect(() => {
    if (!useAlertsStore.getState().loaded) void load();
  }, [load]);

  useEffect(() => {
    if (tab !== "history" || !hasActiveAlert) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [tab, hasActiveAlert]);

  const ruleById = useMemo(() => new Map(rules.map((r) => [r.id, r])), [rules]);
  const serverById = useMemo(() => new Map(servers.map((s) => [s.id, s])), [servers]);

  const filteredAlerts = useMemo(
    () => filterAlerts(alerts, filters, { servers, rules }),
    [alerts, filters, servers, rules],
  );
  const unackedActiveCount = useMemo(
    () => alerts.filter((a) => isActiveAlert(a) && !isAcknowledgedAlert(a)).length,
    [alerts],
  );
  const resolvedCount = useMemo(
    () => alerts.filter((a) => !isActiveAlert(a)).length,
    [alerts],
  );

  const openCreate = (): void => {
    setEditingRule(null);
    setFormOpen(true);
  };
  const openEdit = (rule: AlertRule): void => {
    setEditingRule(rule);
    setFormOpen(true);
  };

  const handleAcknowledge = async (alert: AlertEvent): Promise<void> => {
    const ok = await useAlertsStore.getState().acknowledge(alert.id);
    if (ok) {
      pushToast({
        kind: "success",
        title: "Alert acknowledged",
        message: alert.message,
      });
    }
  };

  const handleAcknowledgeAll = async (): Promise<void> => {
    const ok = await useAlertsStore.getState().acknowledgeAllActive();
    if (ok) {
      pushToast({ kind: "success", title: "All active alerts acknowledged" });
    }
  };

  const handleClearResolved = async (): Promise<void> => {
    const ok = await requestConfirm({
      title: "Clear resolved alerts?",
      message: `This permanently removes ${resolvedCount} resolved alert${resolvedCount === 1 ? "" : "s"} from history. Active alerts are kept.`,
      confirmLabel: "Clear resolved",
      destructive: true,
    });
    if (!ok) return;
    const done = await useAlertsStore.getState().clearResolved();
    if (done) {
      pushToast({ kind: "success", title: "Resolved alerts cleared" });
    }
  };

  const handleToggleRule = async (rule: AlertRule, enabled: boolean): Promise<void> => {
    const ok = await useAlertsStore.getState().setRuleEnabled(rule, enabled);
    if (ok) {
      pushToast({
        kind: "success",
        title: enabled ? "Rule enabled" : "Rule disabled",
        message: rule.name,
      });
    }
  };

  const handleDuplicate = async (rule: AlertRule): Promise<void> => {
    const ok = await useAlertsStore.getState().createRule(duplicateRuleInput(rule));
    if (ok) {
      pushToast({
        kind: "success",
        title: "Rule duplicated",
        message: `${rule.name} copy`,
      });
    }
  };

  const handleDelete = async (rule: AlertRule): Promise<void> => {
    const ok = await requestConfirm({
      title: `Delete rule "${rule.name}"?`,
      message:
        "The rule will be removed and will no longer be evaluated. Existing alert history is kept.",
      confirmLabel: "Delete rule",
      destructive: true,
    });
    if (!ok) return;
    const done = await useAlertsStore.getState().deleteRule(rule.id);
    if (done) {
      pushToast({ kind: "success", title: "Rule deleted", message: rule.name });
    }
  };

  const handleAddSuggested = async (): Promise<void> => {
    let added = 0;
    for (const input of suggestedRules()) {
      if (await useAlertsStore.getState().createRule(input)) added += 1;
    }
    if (added > 0) {
      pushToast({
        kind: "success",
        title: "Suggested rules added",
        message: `${added} rule${added === 1 ? "" : "s"} created for all servers.`,
      });
    }
  };

  const alertColumns: Column<AlertEvent>[] = [
    {
      key: "severity",
      header: "Severity",
      sortable: true,
      sortValue: (a) => a.severity,
      render: (a) => (
        <Badge tone={severityTone(a.severity)} dot>
          {severityLabel(a.severity)}
        </Badge>
      ),
    },
    {
      key: "message",
      header: "Alert",
      sortable: true,
      sortValue: (a) => a.message,
      render: (a) => {
        const server = serverById.get(a.serverId);
        const rule = ruleById.get(a.ruleId);
        return (
          <span className="alert-cell">
            <span className="alert-cell__message">{a.message}</span>
            <span className="alert-cell__meta muted small">
              {server ? (
                <button
                  type="button"
                  className="alert-cell__server-link"
                  data-testid={`alert-server-${a.id}`}
                  onClick={() => navigate({ name: "server", id: a.serverId })}
                >
                  {server.name}
                </button>
              ) : (
                "Unknown server"
              )}
              {rule ? ` · ${rule.name}` : ""}
            </span>
          </span>
        );
      },
    },
    {
      key: "value",
      header: "Value",
      numeric: true,
      render: (a) => (
        <span className="mono alert-value">
          {formatValueVsThreshold(a, ruleById.get(a.ruleId))}
        </span>
      ),
    },
    ...(showTriggered
      ? [
          {
            key: "triggered",
            header: "Triggered",
            sortable: true,
            sortValue: (a: AlertEvent) => a.startedAt,
            render: (a: AlertEvent) => (
              <span title={formatDateTime(a.startedAt)}>
                {relativeTime(a.startedAt)}
              </span>
            ),
          } satisfies Column<AlertEvent>,
        ]
      : []),
    {
      key: "duration",
      header: "Duration / resolved",
      render: (a) => {
        if (a.resolvedAt) {
          return (
            <span title={formatDateTime(a.resolvedAt)}>
              Resolved {relativeTime(a.resolvedAt)}
            </span>
          );
        }
        const seconds = Math.max(0, Math.floor((now - Date.parse(a.startedAt)) / 1000));
        return <span className="mono">{formatDuration(seconds)}</span>;
      },
    },
    {
      key: "state",
      header: "State",
      render: (a) =>
        !isActiveAlert(a) ? (
          <Badge tone="neutral">Resolved</Badge>
        ) : isAcknowledgedAlert(a) ? (
          <Badge tone="blue">Acknowledged</Badge>
        ) : (
          <Badge tone={severityTone(a.severity)}>Active</Badge>
        ),
    },
    {
      key: "actions",
      header: "Actions",
      render: (a) =>
        isActiveAlert(a) && !isAcknowledgedAlert(a) ? (
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<Check size={13} />}
            loading={Boolean(busy[a.id])}
            disabled={Boolean(busy[a.id])}
            data-testid={`alert-acknowledge-${a.id}`}
            onClick={() => void handleAcknowledge(a)}
          >
            Acknowledge
          </Button>
        ) : (
          <span className="muted small">—</span>
        ),
    },
  ];

  const ruleColumns: Column<AlertRule>[] = [
    {
      key: "name",
      header: "Name",
      sortable: true,
      sortValue: (r) => r.name,
      render: (r) => r.name,
    },
    {
      key: "summary",
      header: "Summary",
      render: (r) => {
        const custom =
          r.metric === "custom"
            ? customMetricScope(servers, r.scope, r.scopeId, r.customMetricLabel ?? "")
            : null;
        return (
          <>
            <span data-testid={`rule-summary-${r.id}`}>
              {summarizeRule(r, ruleScopeLabel(r, servers, groups), custom?.unit)}
            </span>
            {snapshot && custom?.matchCount === 0 && (
              <span
                className="alert-rule-warning alert-rule-unmatched small"
                data-testid={`rule-unmatched-${r.id}`}
              >
                <TriangleAlert size={13} aria-hidden="true" />
                No server in scope has this metric
              </span>
            )}
          </>
        );
      },
    },
    {
      key: "scope",
      header: "Scope",
      render: (r) => ruleScopeLabel(r, servers, groups),
    },
    {
      key: "severity",
      header: "Severity",
      sortable: true,
      sortValue: (r) => r.severity,
      render: (r) => (
        <Badge tone={severityTone(r.severity)} dot>
          {severityLabel(r.severity)}
        </Badge>
      ),
    },
    {
      key: "enabled",
      header: "Enabled",
      render: (r) => (
        <span data-testid={`rule-enabled-${r.id}`}>
          <Switch
            checked={r.enabled}
            disabled={Boolean(busy[r.id])}
            aria-label={`Enable rule ${r.name}`}
            onChange={(checked) => void handleToggleRule(r, checked)}
          />
        </span>
      ),
    },
    {
      key: "actions",
      header: "Actions",
      render: (r) => (
        <span className="alert-rule-actions">
          <IconButton
            label={`Edit rule ${r.name}`}
            tooltip="Edit rule"
            icon={<Pencil size={14} />}
            data-testid={`rule-edit-${r.id}`}
            onClick={() => openEdit(r)}
          />
          <IconButton
            label={`Duplicate rule ${r.name}`}
            tooltip="Duplicate rule"
            icon={<Copy size={14} />}
            disabled={Boolean(busy[r.id])}
            data-testid={`rule-duplicate-${r.id}`}
            onClick={() => void handleDuplicate(r)}
          />
          <IconButton
            label={`Delete rule ${r.name}`}
            tooltip="Delete rule"
            icon={<Trash2 size={14} />}
            disabled={Boolean(busy[r.id])}
            data-testid={`rule-delete-${r.id}`}
            onClick={() => void handleDelete(r)}
          />
        </span>
      ),
    },
  ];

  const showInitialLoading = loading && !loaded;

  return (
    <Page transitionKey="alerts">
      <PageHeader
        eyebrow="Fleet"
        title="Alerts"
        subtitle={
          activeCount > 0
            ? `${activeCount} active alert${activeCount === 1 ? "" : "s"} across your fleet.`
            : "Rules and alert history for your fleet."
        }
        actions={
          <Button
            variant="primary"
            leftIcon={<Plus size={15} />}
            data-testid="new-rule-button"
            onClick={openCreate}
          >
            New rule
          </Button>
        }
      />

      <div className="page__body">
        {error && (
          <p className="form-error" role="alert" data-testid="alerts-error">
            {error}
          </p>
        )}

        <Tabs
          label="Alert sections"
          value={tab}
          onChange={setTab}
          idPrefix="alerts-tabs"
          items={[
            {
              id: "history",
              label: "Active & history",
              badge: activeCount > 0 ? activeCount : undefined,
            },
            {
              id: "rules",
              label: "Rules",
              badge: rules.length > 0 ? rules.length : undefined,
            },
          ]}
        />

        {tab === "history" && (
          <div
            className="alerts-tab-panel"
            data-testid="alerts-history-panel"
            role="tabpanel"
            id="alerts-tabs-panel-history"
            aria-labelledby="alerts-tabs-tab-history"
            tabIndex={0}
          >
            <div className="alerts-toolbar">
              <div className="toolbar__search">
                <Search size={14} aria-hidden="true" />
                <Input
                  type="search"
                  placeholder="Search alerts…"
                  value={filters.query}
                  onChange={(e) => setFilters((f) => ({ ...f, query: e.target.value }))}
                  aria-label="Search alerts"
                  data-testid="alerts-search"
                />
              </div>
              <Select
                label="State"
                hideLabel
                testId="alerts-filter-state"
                value={filters.state}
                onChange={(v) =>
                  setFilters((f) => ({ ...f, state: v as AlertFilters["state"] }))
                }
                options={[
                  { value: "all", label: "All states" },
                  { value: "active", label: "Active" },
                  { value: "resolved", label: "Resolved" },
                ]}
              />
              <Select
                label="Severity"
                hideLabel
                testId="alerts-filter-severity"
                value={filters.severity}
                onChange={(v) =>
                  setFilters((f) => ({ ...f, severity: v as AlertFilters["severity"] }))
                }
                options={[
                  { value: "all", label: "All severities" },
                  { value: "critical", label: "Critical" },
                  { value: "warning", label: "Warning" },
                  { value: "info", label: "Info" },
                ]}
              />
              <Select
                label="Server"
                hideLabel
                testId="alerts-filter-server"
                value={filters.serverId}
                onChange={(v) => setFilters((f) => ({ ...f, serverId: v }))}
                options={[
                  { value: "all", label: "All servers" },
                  ...servers.map((s) => ({ value: s.id, label: s.name })),
                ]}
              />
              <span className="alerts-toolbar__spacer" />
              <Button
                variant="secondary"
                size="sm"
                leftIcon={<Check size={14} />}
                loading={Boolean(busy.acknowledgeAll)}
                disabled={unackedActiveCount === 0}
                data-testid="alerts-acknowledge-all"
                onClick={() => void handleAcknowledgeAll()}
              >
                Acknowledge all active
              </Button>
              <Button
                variant="secondary"
                size="sm"
                loading={Boolean(busy.clearResolved)}
                disabled={resolvedCount === 0}
                data-testid="alerts-clear-resolved"
                onClick={() => void handleClearResolved()}
              >
                Clear resolved
              </Button>
            </div>

            <Card>
              {showInitialLoading ? (
                <div data-testid="alerts-loading">
                  <Skeleton lines={4} />
                </div>
              ) : alerts.length === 0 ? (
                <EmptyState
                  icon={<BellOff size={28} />}
                  title="No alerts yet"
                  testId="alerts-empty"
                  body="Alerts appear here when a rule fires. Create a rule to start monitoring thresholds."
                  action={
                    <Button variant="primary" onClick={() => setTab("rules")}>
                      Go to rules
                    </Button>
                  }
                />
              ) : filteredAlerts.length === 0 ? (
                <EmptyState
                  compact
                  icon={<Search size={24} />}
                  title="No alerts match your filters"
                  body="Try a different search or clear the filters."
                  action={
                    <span data-testid="alerts-empty-filter">
                      <Button
                        variant="secondary"
                        onClick={() => setFilters(DEFAULT_ALERT_FILTERS)}
                      >
                        Clear filters
                      </Button>
                    </span>
                  }
                />
              ) : (
                <DataTable
                  columns={alertColumns}
                  rows={filteredAlerts}
                  rowKey={(a) => a.id}
                  caption="Alerts"
                  rowClassName={(a) =>
                    `alert-row${isActiveAlert(a) ? " alert-row--active" : ""}`
                  }
                />
              )}
            </Card>
          </div>
        )}

        {tab === "rules" && (
          <div
            className="alerts-tab-panel"
            data-testid="alerts-rules-panel"
            role="tabpanel"
            id="alerts-tabs-panel-rules"
            aria-labelledby="alerts-tabs-tab-rules"
            tabIndex={0}
          >
            <Card>
              {showInitialLoading ? (
                <div data-testid="rules-loading">
                  <Skeleton lines={4} />
                </div>
              ) : rules.length === 0 ? (
                <EmptyState
                  icon={<Bell size={28} />}
                  title="No alert rules"
                  body="Create a rule to get notified when CPU, memory, disk or load crosses a threshold — or start from a suggested set."
                  action={
                    <span className="alerts-empty-actions">
                      <Button
                        variant="primary"
                        leftIcon={<Plus size={15} />}
                        data-testid="rules-empty-new"
                        onClick={openCreate}
                      >
                        New rule
                      </Button>
                      <Button
                        variant="secondary"
                        leftIcon={<Sparkles size={15} />}
                        loading={Boolean(busy.create)}
                        data-testid="add-suggested-rules"
                        onClick={() => void handleAddSuggested()}
                      >
                        Add suggested rules
                      </Button>
                    </span>
                  }
                />
              ) : (
                <>
                  <div className="alerts-rules-head">
                    <p className="muted small">
                      {rules.length} rule{rules.length === 1 ? "" : "s"} ·{" "}
                      {sortAlerts(alerts).filter(isActiveAlert).length} firing
                    </p>
                    <Button
                      variant="secondary"
                      size="sm"
                      leftIcon={<Sparkles size={14} />}
                      loading={Boolean(busy.create)}
                      data-testid="add-suggested-rules"
                      onClick={() => void handleAddSuggested()}
                    >
                      Add suggested rules
                    </Button>
                  </div>
                  <DataTable
                    columns={ruleColumns}
                    rows={rules}
                    rowKey={(r) => r.id}
                    caption="Alert rules"
                  />
                </>
              )}
            </Card>
            {rules.length === 0 && !showInitialLoading && (
              <p className="muted small">
                <TriangleAlert size={13} aria-hidden="true" /> Suggested rules cover
                CPU, memory, disk and offline for all servers.
              </p>
            )}
          </div>
        )}
      </div>

      <AlertRuleForm
        open={formOpen}
        onClose={() => setFormOpen(false)}
        rule={editingRule}
        servers={servers}
        groups={groups}
      />
    </Page>
  );
}
