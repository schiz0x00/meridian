import { useId, useMemo, useState } from "react";
import type { AlertRule, Group, ServerSnapshot } from "@shared/types";
import {
  COOLDOWN_PRESETS,
  DURATION_PRESETS,
  METRIC_OPTIONS,
  OPERATOR_OPTIONS,
  SCOPE_OPTIONS,
  SEVERITY_OPTIONS,
  alertRuleFormFromRule,
  buildAlertRuleInput,
  createDefaultAlertRuleForm,
  customMetricScope,
  firstInvalidAlertField,
  metricUnit,
  visibleAlertFieldErrors,
  type AlertRuleFormErrors,
  type AlertRuleFormState,
} from "../lib/alerts";
import { useAlertsStore } from "../state/alerts";
import { useUiStore } from "../state/ui";
import { Button } from "./ui/Button";
import { Field } from "./ui/Field";
import { Input } from "./ui/Input";
import { Modal } from "./ui/Modal";
import { Select } from "./ui/Select";
import { Switch } from "./ui/Switch";

/**
 * Create/edit form for an alert rule, following ServerForm conventions:
 * inline per-field errors (shown when touched or after a submit attempt),
 * focus moves to the first invalid field in display order on submit.
 */

const FIELD_TESTID: Record<string, string> = {
  name: "alert-rule-name",
  metric: "alert-rule-metric",
  operator: "alert-rule-operator",
  threshold: "alert-rule-threshold",
  durationSeconds: "alert-rule-duration",
  cooldownSeconds: "alert-rule-cooldown",
  scope: "alert-rule-scope",
  scopeId: "alert-rule-scope-target",
  severity: "alert-rule-severity",
  enabled: "alert-rule-enabled",
  containerName: "alert-rule-container-name",
  customMetricLabel: "alert-rule-custom-metric",
};

const SELECT_FIELDS = new Set(["metric", "operator", "scope", "scopeId", "severity"]);

export interface AlertRuleFormProps {
  open: boolean;
  onClose: () => void;
  /** Existing rule to edit; null/undefined means create. */
  rule?: AlertRule | null;
  servers: ServerSnapshot[];
  groups: Group[];
}

export function AlertRuleForm({
  open,
  onClose,
  rule,
  servers,
  groups,
}: AlertRuleFormProps) {
  const pushToast = useUiStore((s) => s.pushToast);
  const createRule = useAlertsStore((s) => s.createRule);
  const updateRule = useAlertsStore((s) => s.updateRule);
  const [form, setForm] = useState<AlertRuleFormState>(() =>
    rule ? alertRuleFormFromRule(rule) : createDefaultAlertRuleForm(),
  );
  const [attempted, setAttempted] = useState(false);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Reset whenever the form is (re)opened for a different rule. Adjusting
  // state during render (React's recommended alternative to an effect).
  const suggestionsId = useId();
  const sessionKey = open ? (rule?.id ?? "new") : null;
  const [session, setSession] = useState<string | null>(sessionKey);
  if (session !== sessionKey) {
    setSession(sessionKey);
    if (sessionKey !== null) {
      setForm(rule ? alertRuleFormFromRule(rule) : createDefaultAlertRuleForm());
      setAttempted(false);
      setTouched({});
      setFormError(null);
    }
  }

  const context = useMemo(() => ({ servers, groups }), [servers, groups]);
  const allErrors = useMemo(
    () => buildAlertRuleInput(form, context).errors,
    [form, context],
  );
  const visibleErrors = visibleAlertFieldErrors(allErrors, touched, attempted);

  const update = (patch: Partial<AlertRuleFormState>): void => {
    setForm((prev) => ({ ...prev, ...patch }));
  };
  const touch = (field: string): void => {
    setTouched((prev) => (prev[field] ? prev : { ...prev, [field]: true }));
  };
  const err = (field: string): string | null => visibleErrors[field] ?? null;

  const focusFirstInvalid = (errors: AlertRuleFormErrors): void => {
    const field = firstInvalidAlertField(errors);
    if (!field) return;
    const testid = FIELD_TESTID[field];
    if (!testid) return;
    const root = document.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
    if (!root) return;
    const target = SELECT_FIELDS.has(field)
      ? (root.querySelector<HTMLElement>("button") ?? root)
      : root;
    target.focus();
    target.scrollIntoView({ block: "nearest" });
  };

  const handleSave = async (): Promise<void> => {
    const built = buildAlertRuleInput(form, context);
    if (!built.input) {
      setAttempted(true);
      focusFirstInvalid(built.errors);
      return;
    }
    setSubmitting(true);
    setFormError(null);
    const ok = rule
      ? await updateRule(rule.id, built.input)
      : await createRule(built.input);
    setSubmitting(false);
    if (!ok) {
      setFormError("Couldn't save the rule — see the error above.");
      return;
    }
    pushToast({
      kind: "success",
      title: rule ? "Rule updated" : "Rule created",
      message: built.input.name,
    });
    onClose();
  };

  const metricOptions = METRIC_OPTIONS;
  const unit = metricUnit(form.metric);
  const isOffline = form.metric === "offline";
  const isCustom = form.metric === "custom";
  const custom = customMetricScope(
    servers,
    form.scope,
    form.scopeId,
    form.customMetricLabel,
  );
  // Without a metric name or a chosen target there is nothing to count.
  const showMatches =
    form.customMetricLabel.trim() !== "" &&
    (form.scope === "all" || form.scopeId !== "");
  const matchText =
    custom.matchCount === 0
      ? "No server in scope has this metric. The rule can't fire until one does."
      : custom.matchCount === 1
        ? "1 server in scope has this metric."
        : `${custom.matchCount} servers in scope have this metric.`;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={rule ? `Edit rule — ${rule.name}` : "New alert rule"}
      width={560}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={() => void handleSave()}
            loading={submitting}
            disabled={submitting}
            data-testid="alert-rule-submit"
          >
            {rule ? "Save changes" : "Create rule"}
          </Button>
        </>
      }
    >
      <form
        className="form-stack"
        data-testid="alert-rule-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
        onBlur={(e) => {
          const holder = (e.target as HTMLElement).closest<HTMLElement>(
            "[data-testid]",
          );
          const field = holder
            ? Object.entries(FIELD_TESTID).find(
                ([, v]) => v === holder.dataset.testid,
              )?.[0]
            : undefined;
          if (field) touch(field);
        }}
      >
        {formError && (
          <p className="form-error" role="alert" data-testid="alert-rule-form-error">
            {formError}
          </p>
        )}

        <Field label="Name" required error={err("name")}>
          {(p) => (
            <Input
              {...p}
              data-testid="alert-rule-name"
              value={form.name}
              onChange={(e) => update({ name: e.target.value })}
              placeholder="High memory"
              autoComplete="off"
            />
          )}
        </Field>

        <div className="form-grid-2">
          <div data-testid="alert-rule-metric">
            <Field label="Metric" error={err("metric")}>
              {(p) => (
                <Select
                  {...p}
                  label="Metric"
                  hideLabel
                  value={form.metric}
                  onChange={(v) => {
                    const metric = v as AlertRuleFormState["metric"];
                    // Container value is 1 running / 0 not running: default
                    // to "= 0" (fire when not running).
                    update(
                      metric === "container"
                        ? { metric, operator: "eq", threshold: "0" }
                        : { metric },
                    );
                  }}
                  options={metricOptions}
                />
              )}
            </Field>
          </div>
          <div data-testid="alert-rule-operator">
            <Field label="Condition" error={err("operator")}>
              {(p) => (
                <Select
                  {...p}
                  label="Condition"
                  hideLabel
                  value={form.operator}
                  onChange={(v) =>
                    update({ operator: v as AlertRuleFormState["operator"] })
                  }
                  options={OPERATOR_OPTIONS}
                />
              )}
            </Field>
          </div>
        </div>

        {form.metric === "container" && (
          <Field
            label="Container name"
            required
            error={err("containerName")}
            help="Fires when this container is not running on a matching server with containers enabled."
          >
            {(p) => (
              <Input
                {...p}
                data-testid="alert-rule-container-name"
                value={form.containerName}
                onChange={(e) => update({ containerName: e.target.value })}
                placeholder="e.g. db"
                autoComplete="off"
              />
            )}
          </Field>
        )}

        {isCustom && (
          <Field
            label="Metric name"
            required
            error={err("customMetricLabel")}
            help={
              showMatches ? (
                <span
                  className={custom.matchCount === 0 ? "alert-rule-warning" : undefined}
                  data-testid="alert-rule-custom-match"
                >
                  {matchText}
                </span>
              ) : undefined
            }
          >
            {(p) => (
              <>
                <Input
                  {...p}
                  data-testid="alert-rule-custom-metric"
                  value={form.customMetricLabel}
                  onChange={(e) => update({ customMetricLabel: e.target.value })}
                  list={suggestionsId}
                  placeholder="e.g. Queue depth"
                  autoComplete="off"
                />
                <datalist id={suggestionsId}>
                  {custom.suggestions.map((label) => (
                    <option key={label} value={label} />
                  ))}
                </datalist>
              </>
            )}
          </Field>
        )}

        <div className="form-grid-2">
          <Field
            label={`Threshold${unit ? ` (${unit})` : ""}`}
            required
            error={err("threshold")}
            help={
              isOffline
                ? "Offline is 1 when a server is offline. Use ≥ 1."
                : form.metric === "load"
                  ? "1-minute load average divided by the number of CPU cores. 1.0 means every core is busy."
                  : undefined
            }
          >
            {(p) => (
              <Input
                {...p}
                data-testid="alert-rule-threshold"
                type="number"
                step="any"
                min={isCustom ? undefined : 0}
                value={form.threshold}
                onChange={(e) => update({ threshold: e.target.value })}
              />
            )}
          </Field>
          <Field label="Severity" error={err("severity")}>
            {(p) => (
              <div data-testid="alert-rule-severity">
                <Select
                  {...p}
                  label="Severity"
                  hideLabel
                  value={form.severity}
                  onChange={(v) =>
                    update({ severity: v as AlertRuleFormState["severity"] })
                  }
                  options={SEVERITY_OPTIONS}
                />
              </div>
            )}
          </Field>
        </div>

        <div className="form-grid-2">
          <Field
            label="Duration (seconds)"
            required
            error={err("durationSeconds")}
            help={`Condition must hold this long. Presets: ${DURATION_PRESETS.join(", ")}.`}
          >
            {(p) => (
              <Input
                {...p}
                data-testid="alert-rule-duration"
                type="number"
                min={0}
                max={86400}
                step={1}
                value={form.durationSeconds}
                onChange={(e) => update({ durationSeconds: e.target.value })}
              />
            )}
          </Field>
          <Field
            label="Cooldown (seconds)"
            required
            error={err("cooldownSeconds")}
            help={`Quiet period after resolving. Presets: ${COOLDOWN_PRESETS.join(", ")}.`}
          >
            {(p) => (
              <Input
                {...p}
                data-testid="alert-rule-cooldown"
                type="number"
                min={0}
                max={86400}
                step={1}
                value={form.cooldownSeconds}
                onChange={(e) => update({ cooldownSeconds: e.target.value })}
              />
            )}
          </Field>
        </div>

        <div className="form-grid-2">
          <div data-testid="alert-rule-scope">
            <Field label="Scope" error={err("scope")}>
              {(p) => (
                <Select
                  {...p}
                  label="Scope"
                  hideLabel
                  value={form.scope}
                  onChange={(v) =>
                    update({
                      scope: v as AlertRuleFormState["scope"],
                      scopeId: "",
                    })
                  }
                  options={SCOPE_OPTIONS}
                />
              )}
            </Field>
          </div>
          {form.scope !== "all" && (
            <div data-testid="alert-rule-scope-target">
              <Field
                label={form.scope === "server" ? "Server" : "Group"}
                required
                error={err("scopeId")}
              >
                {(p) => (
                  <Select
                    {...p}
                    label={form.scope === "server" ? "Server" : "Group"}
                    hideLabel
                    value={form.scopeId}
                    onChange={(v) => update({ scopeId: v })}
                    placeholder={
                      form.scope === "server" ? "Select a server…" : "Select a group…"
                    }
                    options={
                      form.scope === "server"
                        ? servers.map((s) => ({ value: s.id, label: s.name }))
                        : groups.map((g) => ({ value: g.id, label: g.name }))
                    }
                  />
                )}
              </Field>
            </div>
          )}
        </div>

        <div data-testid="alert-rule-enabled">
          <Switch
            checked={form.enabled}
            onChange={(enabled) => update({ enabled })}
            label="Rule enabled"
          />
        </div>
      </form>
    </Modal>
  );
}
