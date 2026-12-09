import { useEffect, useMemo, useState } from "react";
import { RefreshCw, ScrollText, Trash2 } from "lucide-react";
import { formatDateTime, relativeTime } from "@shared/format";
import { toMeridianError } from "../../api/client";
import {
  AUDIT_GROUPS,
  auditActionGroup,
  auditActionLabel,
  auditOutcomeLabel,
  filterAuditEntries,
  humanizeAuditDetail,
  type AuditGroup,
} from "../../lib/security";
import { useAuditStore } from "../../state/audit";
import { useUiStore } from "../../state/ui";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { EmptyState } from "../ui/EmptyState";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import { Skeleton } from "../ui/Skeleton";

/**
 * Audit tab body (T8d): outcome/group/search filters, relative times with
 * absolute tooltips, load-more paging and live prepend via the audit store.
 * Rendered by the Logs page under its "Audit" tab.
 */
export function AuditPanel() {
  const entries = useAuditStore((s) => s.entries);
  const loading = useAuditStore((s) => s.loading);
  const loadingMore = useAuditStore((s) => s.loadingMore);
  const error = useAuditStore((s) => s.error);
  const hasMore = useAuditStore((s) => s.hasMore);
  const outcomeFilter = useAuditStore((s) => s.outcome);
  const load = useAuditStore((s) => s.load);
  const loadMore = useAuditStore((s) => s.loadMore);
  const clearAudit = useAuditStore((s) => s.clear);
  const pushToast = useUiStore((s) => s.pushToast);
  const requestConfirm = useUiStore((s) => s.requestConfirm);

  const [group, setGroup] = useState<"all" | AuditGroup>("all");
  const [search, setSearch] = useState("");
  const [clearBusy, setClearBusy] = useState(false);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(
    () => filterAuditEntries(entries, { outcome: outcomeFilter, group, search }),
    [entries, outcomeFilter, group, search],
  );

  const onOutcomeChange = (value: string): void => {
    void load(value as "all" | "ok" | "error");
  };

  const onClear = async (): Promise<void> => {
    const ok = await requestConfirm({
      title: "Clear audit log",
      message:
        "Delete every audit entry? This permanently removes the record of past actions and cannot be undone.",
      confirmLabel: "Clear audit log",
      destructive: true,
    });
    if (!ok) return;
    setClearBusy(true);
    try {
      const cleared = await clearAudit();
      if (cleared) {
        pushToast({ kind: "success", title: "Audit log cleared" });
      } else {
        pushToast({
          kind: "error",
          title: "Couldn't clear audit log",
          message: useAuditStore.getState().error ?? "Unknown error",
        });
      }
    } catch (err) {
      pushToast({
        kind: "error",
        title: "Couldn't clear audit log",
        message: toMeridianError(err).message,
      });
    } finally {
      setClearBusy(false);
    }
  };

  return (
    <Card padded={false}>
      <div className="toolbar audit-toolbar">
        <Select
          label="Outcome"
          hideLabel
          testId="audit-outcome-filter"
          value={outcomeFilter}
          onChange={onOutcomeChange}
          options={[
            { value: "all", label: "All outcomes" },
            { value: "ok", label: "Success" },
            { value: "error", label: "Failed" },
          ]}
          className="toolbar__select"
        />
        <Select
          label="Action group"
          hideLabel
          testId="audit-group-filter"
          value={group}
          onChange={(v) => setGroup(v as "all" | AuditGroup)}
          options={[
            { value: "all", label: "All actions" },
            ...AUDIT_GROUPS.map((g) => ({ value: g.id, label: g.label })),
          ]}
          className="toolbar__select"
        />
        <div className="toolbar__search">
          <Input
            type="search"
            placeholder="Search actions, targets, details…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search audit log"
            data-testid="audit-search"
          />
        </div>
        <Button
          variant="secondary"
          leftIcon={<RefreshCw size={15} />}
          onClick={() => void load()}
          data-testid="audit-refresh-button"
        >
          Refresh
        </Button>
        <Button
          variant="danger"
          leftIcon={<Trash2 size={15} />}
          loading={clearBusy}
          onClick={() => void onClear()}
          data-testid="audit-clear-button"
        >
          Clear
        </Button>
      </div>

      {error && (
        <p className="audit-panel__error" role="alert" data-testid="audit-error">
          {error}
        </p>
      )}

      {loading ? (
        <div className="logs-loading">
          <Skeleton lines={6} />
        </div>
      ) : filtered.length === 0 ? (
        <EmptyState
          icon={<ScrollText size={28} />}
          title="No audit entries match"
          body="Destructive and security-relevant actions are recorded here as they happen."
        />
      ) : (
        <>
          <div className="logs-table-wrap" data-testid="audit-table">
            <table className="logs-table audit-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Action</th>
                  <th>Target</th>
                  <th>Outcome</th>
                  <th>Detail</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((entry, i) => (
                  <tr
                    key={`${entry.t}|${entry.action}|${entry.target ?? ""}|${i}`}
                    data-testid="audit-row"
                  >
                    <td className="mono small" title={formatDateTime(entry.t)}>
                      {relativeTime(entry.t)}
                    </td>
                    <td title={entry.action} data-testid="audit-row-action">
                      {auditActionLabel(entry.action)}
                    </td>
                    <td className="mono small">{entry.target ?? "—"}</td>
                    <td>
                      <Badge tone={entry.outcome === "ok" ? "mint" : "red"} dot>
                        {auditOutcomeLabel(entry.outcome)}
                      </Badge>
                      <span className="sr-only">
                        {" "}
                        ({auditActionGroup(entry.action)})
                      </span>
                    </td>
                    <td
                      className="logs-message"
                      title={entry.detail}
                      data-testid="audit-row-detail"
                    >
                      {entry.detail
                        ? humanizeAuditDetail(entry.detail, entry.action)
                        : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {hasMore && (
            <div className="audit-panel__more">
              <Button
                variant="secondary"
                loading={loadingMore}
                onClick={() => void loadMore()}
                data-testid="audit-load-more-button"
              >
                Load more
              </Button>
            </div>
          )}
        </>
      )}
    </Card>
  );
}
