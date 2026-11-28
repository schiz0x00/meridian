import { Bell, BellOff, TriangleAlert } from "lucide-react";
import type { AlertRule } from "@shared/types";
import { formatDateTime } from "@shared/format";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { SectionHeader } from "../components/ui/SectionHeader";
import { Button } from "../components/ui/Button";
import { Card } from "../components/ui/Card";
import { Badge, type BadgeTone } from "../components/ui/Badge";
import { EmptyState } from "../components/ui/EmptyState";
import { DataTable, type Column } from "../components/ui/DataTable";
import { Tooltip } from "../components/ui/Tooltip";
import { useAppStore } from "../state/app";

const SEVERITY_TONE: Record<string, BadgeTone> = {
  info: "blue",
  warning: "amber",
  critical: "red",
};

export function Alerts() {
  const snapshot = useAppStore((s) => s.snapshot);
  const rules = snapshot?.alertRules ?? [];
  const servers = snapshot?.servers ?? [];
  const groups = snapshot?.groups ?? [];

  const columns: Column<AlertRule>[] = [
    {
      key: "name",
      header: "Name",
      sortable: true,
      sortValue: (r) => r.name,
      render: (r) => r.name,
    },
    {
      key: "severity",
      header: "Severity",
      sortable: true,
      sortValue: (r) => r.severity,
      render: (r) => (
        <Badge tone={SEVERITY_TONE[r.severity] ?? "neutral"}>{r.severity}</Badge>
      ),
    },
    {
      key: "metric",
      header: "Metric",
      render: (r) => `${r.metric} ${operatorLabel(r.operator)} ${r.threshold}`,
    },
    {
      key: "duration",
      header: "Duration",
      numeric: true,
      render: (r) => `${r.durationSeconds}s`,
    },
    { key: "scope", header: "Scope", render: (r) => scopeLabel(r, servers, groups) },
    {
      key: "enabled",
      header: "Enabled",
      render: (r) =>
        r.enabled ? <Badge tone="mint">On</Badge> : <Badge tone="neutral">Off</Badge>,
    },
    {
      key: "updated",
      header: "Updated",
      secondary: true,
      render: (r) => formatDateTime(r.updatedAt),
    },
  ];

  return (
    <Page transitionKey="alerts">
      <PageHeader
        eyebrow="Fleet"
        title="Alerts"
        subtitle="Rules and active alerts. Nothing is firing."
        actions={
          <Tooltip
            content="Alert rule editing is wired in the next slice"
            side="bottom"
          >
            <span>
              <Button variant="primary" leftIcon={<Bell size={15} />} disabled>
                New rule
              </Button>
            </span>
          </Tooltip>
        }
      />

      <div className="page__body">
        <div className="alerts-grid">
          <Card>
            <SectionHeader
              eyebrow="Rules"
              title={`${rules.length} rule${rules.length === 1 ? "" : "s"}`}
            />
            {rules.length === 0 ? (
              <EmptyState
                icon={<BellOff size={28} />}
                title="No alert rules"
                body="Create a rule to get notified when CPU, memory, disk or load crosses a threshold."
                action={
                  <Tooltip
                    content="Alert rule editing is wired in the next slice"
                    side="bottom"
                  >
                    <span>
                      <Button variant="primary" disabled>
                        New rule
                      </Button>
                    </span>
                  </Tooltip>
                }
              />
            ) : (
              <DataTable
                columns={columns}
                rows={rules}
                rowKey={(r) => r.id}
                caption="Alert rules"
              />
            )}
          </Card>

          <Card>
            <SectionHeader eyebrow="Feed" title="Active alerts" />
            <EmptyState
              icon={<TriangleAlert size={28} />}
              title="No active alerts"
              body="Alerts appear here when a rule fires. Nothing is currently alerting."
            />
          </Card>
        </div>
      </div>
    </Page>
  );
}

function operatorLabel(op: string): string {
  switch (op) {
    case "gt":
      return ">";
    case "gte":
      return "≥";
    case "lt":
      return "<";
    case "lte":
      return "≤";
    case "eq":
      return "=";
    case "neq":
      return "≠";
    default:
      return op;
  }
}

function scopeLabel(
  rule: AlertRule,
  servers: { id: string; name: string }[],
  groups: { id: string; name: string }[],
): string {
  if (rule.scope === "all") return "All servers";
  if (rule.scope === "server")
    return servers.find((s) => s.id === rule.scopeId)?.name ?? "Server";
  if (rule.scope === "group")
    return groups.find((g) => g.id === rule.scopeId)?.name ?? "Group";
  return rule.scope;
}
