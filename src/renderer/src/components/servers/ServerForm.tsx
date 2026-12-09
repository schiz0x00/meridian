import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, ShieldAlert, ShieldCheck, TriangleAlert } from "lucide-react";
import type {
  Group,
  KeyMeta,
  ProxySnapshot,
  ServerSnapshot,
  ServerTestResult,
} from "@shared/types";
import { api, toMeridianError } from "../../api/client";
import {
  MAX_CUSTOM_METRICS,
  buildServerInput,
  createDefaultServerForm,
  emptyCustomMetricRow,
  firstInvalidServerField,
  isAdvancedServerField,
  serverFormFromSnapshot,
  serverProxyHelpText,
  validateServerForm,
  visibleServerFieldErrors,
  type ServerFormErrors,
  type ServerFormState,
} from "../../lib/server-form";
import { navigate } from "../../lib/router";
import { useAppStore } from "../../state/app";
import { useUiStore } from "../../state/ui";
import { Button } from "../ui/Button";
import { Checkbox } from "../ui/Checkbox";
import { Field } from "../ui/Field";
import { Input } from "../ui/Input";
import { Modal } from "../ui/Modal";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";
import { Textarea } from "../ui/Textarea";

export interface ServerFormProps {
  open: boolean;
  onClose: () => void;
  /** Existing server to edit; null/undefined means create. */
  server?: ServerSnapshot | null;
  servers: ServerSnapshot[];
  groups: Group[];
  keys: KeyMeta[];
  /** Proxy profiles for the Proxy select; falls back to the app snapshot. */
  proxies?: ProxySnapshot[];
  /** Prefilled values for create (e.g. from Discovery "Add"). */
  initialValues?: Partial<ServerFormState> | null;
}

/** Form field -> the data-testid of its focusable control (or select wrapper). */
const FIELD_TESTID: Record<string, string> = {
  name: "server-name",
  username: "server-username",
  host: "server-host",
  port: "server-port",
  authType: "server-auth-type",
  password: "server-password",
  keyId: "server-key-select",
  passphrase: "server-key-passphrase",
  groupIds: "server-groups",
  tagsText: "server-tags",
  notes: "server-notes",
  jumpServerId: "server-jump-select",
  proxyId: "server-proxy-select",
  failoverHost: "server-failover-host",
  failoverPort: "server-failover-port",
  failoverJumpServerId: "server-failover-jump-select",
  startupScript: "server-startup-script",
  sftpDefaultDir: "server-sftp-dir",
  containerRuntime: "server-runtime-select",
  keepaliveSeconds: "server-keepalive",
  wolMac: "server-wol-mac",
  wolBroadcast: "server-wol-broadcast",
  defaultInterface: "server-default-interface",
  hiddenDisks: "server-hidden-disks",
};

const TESTID_FIELD: Record<string, string> = Object.fromEntries(
  Object.entries(FIELD_TESTID).map(([field, testid]) => [testid, field]),
);

/** Fields whose testid is a wrapper div around a Select trigger button. */
const SELECT_FIELDS = new Set([
  "authType",
  "keyId",
  "jumpServerId",
  "proxyId",
  "failoverJumpServerId",
  "containerRuntime",
]);

export function ServerForm({
  open,
  onClose,
  server,
  servers,
  groups,
  keys,
  proxies: proxiesProp,
  initialValues,
}: ServerFormProps) {
  const pushToast = useUiStore((s) => s.pushToast);
  const requestConfirm = useUiStore((s) => s.requestConfirm);
  const [form, setForm] = useState<ServerFormState>(() =>
    server
      ? serverFormFromSnapshot(server)
      : { ...createDefaultServerForm(), ...(initialValues ?? {}) },
  );
  const [attempted, setAttempted] = useState(false);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const resultRegionRef = useRef<HTMLDivElement | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [trusting, setTrusting] = useState(false);
  const [testResult, setTestResult] = useState<ServerTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const isEdit = Boolean(server);
  const context = useMemo(
    () => ({
      isEdit,
      hasPassword: server?.hasPassword ?? false,
      hasKeyPassphrase: server?.hasKeyPassphrase ?? false,
    }),
    [isEdit, server],
  );
  const allErrors = useMemo(() => validateServerForm(form, context), [form, context]);
  const visibleErrors = visibleServerFieldErrors(allErrors, touched, attempted);

  const update = (patch: Partial<ServerFormState>): void => {
    setForm((prev) => ({ ...prev, ...patch }));
  };
  const touch = (field: string): void => {
    setTouched((prev) => (prev[field] ? prev : { ...prev, [field]: true }));
  };
  const err = (field: string): string | null => visibleErrors[field] ?? null;

  const scrollResultIntoView = (): void => {
    window.setTimeout(() => {
      resultRegionRef.current?.scrollIntoView({ block: "nearest" });
    }, 0);
  };

  // Scroll the settled result into view after it has committed to the DOM
  // (scrolling earlier could hit the still-empty/hidden live region).
  useEffect(() => {
    if (!testing && (testResult || testError)) scrollResultIntoView();
  }, [testing, testResult, testError]);

  /** Open Advanced if needed and focus the first invalid field in display order. */
  const focusFirstInvalid = (errors: ServerFormErrors): void => {
    const field = firstInvalidServerField(errors);
    if (!field) return;
    const advanced = isAdvancedServerField(field);
    if (advanced) setAdvancedOpen(true);
    const focus = (): void => {
      const root = document.querySelector<HTMLElement>(
        `[data-testid="${FIELD_TESTID[field] ?? ""}"]`,
      );
      if (!root) return;
      const target = SELECT_FIELDS.has(field)
        ? (root.querySelector<HTMLElement>("button") ?? root)
        : root;
      target.focus();
      target.scrollIntoView({ block: "nearest" });
    };
    if (advanced) {
      window.setTimeout(focus, 60);
    } else {
      focus();
    }
  };

  const storeProxies = useAppStore((s) => s.snapshot?.proxyProfiles);
  const applyProxies = useAppStore((s) => s.applyProxies);
  const [proxyLoadError, setProxyLoadError] = useState<string | null>(null);
  useEffect(() => {
    if (!open || proxiesProp !== undefined) return;
    let cancelled = false;
    (async () => {
      try {
        const list = await api.listProxies();
        if (!cancelled) applyProxies(list);
      } catch (error) {
        if (!cancelled) setProxyLoadError(toMeridianError(error).message);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, proxiesProp, applyProxies]);

  const proxyOptions = useMemo(
    () => [
      { value: "", label: "None" },
      ...(proxiesProp ?? storeProxies ?? []).map((p) => ({
        value: p.id,
        label: p.name,
        description: `${p.host}:${p.port}`,
      })),
    ],
    [proxiesProp, storeProxies],
  );

  const jumpOptions = useMemo(
    () => [
      { value: "", label: "None" },
      ...servers
        .filter((s) => s.id !== server?.id)
        .map((s) => ({ value: s.id, label: s.name })),
    ],
    [servers, server],
  );

  const runTest = async (
    input: NonNullable<ReturnType<typeof buildServerInput>["input"]>,
  ): Promise<void> => {
    setTesting(true);
    setTestError(null);
    try {
      const result = await api.testServer({
        ...input,
        ...(server ? { serverId: server.id } : {}),
      });
      setTestResult(result);
    } catch (error) {
      const e = toMeridianError(error);
      setTestResult(null);
      setTestError(e.message);
    } finally {
      setTesting(false);
    }
  };

  const handleTest = async (): Promise<void> => {
    const built = buildServerInput(form, context);
    if (!built.input) {
      setAttempted(true);
      focusFirstInvalid(built.errors);
      return;
    }
    setTestResult(null);
    await runTest(built.input);
  };

  const handleTrust = async (replace: boolean): Promise<void> => {
    const hostKey = testResult?.hostKey;
    if (!hostKey) return;
    if (replace) {
      const ok = await requestConfirm({
        title: "Replace saved host key?",
        message: `The host key for ${hostKey.host}:${hostKey.port} has changed (fingerprint ${hostKey.fingerprint}). Only replace it if you verified this change out of band.`,
        confirmLabel: "Replace saved key",
        destructive: true,
      });
      if (!ok) return;
    }
    setTrusting(true);
    try {
      await api.acceptHostKey(hostKey, replace);
      pushToast({
        kind: "success",
        title: replace ? "Saved host key replaced" : "Host key trusted",
        message: `${hostKey.host}:${hostKey.port} · ${hostKey.fingerprint}`,
      });
      const built = buildServerInput(form, context);
      if (built.input) await runTest(built.input);
    } catch (error) {
      const e = toMeridianError(error);
      pushToast({ kind: "error", title: "Couldn't save host key", message: e.message });
      setTestError(e.message);
    } finally {
      setTrusting(false);
    }
  };

  const handleSave = async (): Promise<void> => {
    const built = buildServerInput(form, context);
    if (!built.input) {
      setAttempted(true);
      focusFirstInvalid(built.errors);
      return;
    }
    setSubmitting(true);
    setFormError(null);
    try {
      if (server) {
        await api.updateServer(server.id, built.input, built.options);
        pushToast({
          kind: "success",
          title: "Server updated",
          message: built.input.name,
        });
      } else {
        await api.createServer(built.input);
        pushToast({
          kind: "success",
          title: "Server added",
          message: built.input.name,
        });
      }
      onClose();
    } catch (error) {
      const e = toMeridianError(error);
      setFormError(e.message);
      pushToast({ kind: "error", title: "Couldn't save server", message: e.message });
    } finally {
      setSubmitting(false);
    }
  };

  const showTrustPrompt =
    testResult?.hostKey &&
    !testResult.hostKeyTrusted &&
    (!testResult.error || testResult.error.code === "HOST_KEY_UNKNOWN");
  const showMismatch =
    testResult?.hostKey && testResult.error?.code === "HOST_KEY_MISMATCH";

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={server ? `Edit server — ${server.name}` : "Add server"}
      width={720}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button
            variant="secondary"
            onClick={() => void handleTest()}
            loading={testing}
            disabled={testing || submitting}
            data-testid="server-test-connection"
          >
            Test connection
          </Button>
          <Button
            variant="primary"
            onClick={() => void handleSave()}
            loading={submitting}
            disabled={submitting}
            data-testid="server-save"
          >
            {server ? "Save changes" : "Add server"}
          </Button>
        </>
      }
    >
      <div
        className="form-stack"
        data-testid="server-form"
        onBlur={(e) => {
          // Track touched fields on blur (delegated: React onBlur bubbles).
          const holder = (e.target as HTMLElement).closest<HTMLElement>(
            "[data-testid]",
          );
          const field = holder ? TESTID_FIELD[holder.dataset.testid ?? ""] : undefined;
          if (field) touch(field);
        }}
      >
        {formError && (
          <p className="form-error" role="alert" data-testid="server-form-error">
            {formError}
          </p>
        )}

        <div className="form-grid-2">
          <Field label="Name" required error={err("name")}>
            {(p) => (
              <Input
                {...p}
                data-testid="server-name"
                value={form.name}
                onChange={(e) => update({ name: e.target.value })}
                placeholder="Production web"
                autoComplete="off"
              />
            )}
          </Field>
          <Field label="Username" required error={err("username")}>
            {(p) => (
              <Input
                {...p}
                data-testid="server-username"
                value={form.username}
                onChange={(e) => update({ username: e.target.value })}
                placeholder="deploy"
                autoComplete="username"
              />
            )}
          </Field>
        </div>

        <div className="form-grid-2">
          <Field label="Host" required error={err("host")}>
            {(p) => (
              <Input
                {...p}
                data-testid="server-host"
                value={form.host}
                onChange={(e) => update({ host: e.target.value })}
                placeholder="example.com or 203.0.113.10"
                autoComplete="off"
              />
            )}
          </Field>
          <Field label="Port" required error={err("port")}>
            {(p) => (
              <Input
                {...p}
                data-testid="server-port"
                type="number"
                min={1}
                max={65535}
                value={form.port}
                onChange={(e) => update({ port: e.target.value })}
              />
            )}
          </Field>
        </div>

        <div data-testid="server-auth-type">
          <Field label="Authentication" error={err("authType")}>
            {(p) => (
              <Select
                {...p}
                label="Authentication"
                hideLabel
                value={form.authType}
                onChange={(v) => update({ authType: v as ServerFormState["authType"] })}
                options={[
                  { value: "password", label: "Password" },
                  { value: "key", label: "Key" },
                ]}
              />
            )}
          </Field>
        </div>

        {form.authType === "password" ? (
          <Field
            label="Password"
            required={!isEdit}
            error={err("password")}
            help={
              form.clearPassword
                ? "The stored password will be cleared. Enter a new password to replace it (required for password auth)."
                : server?.hasPassword
                  ? "A password is stored. Leave blank to keep it."
                  : undefined
            }
          >
            {(p) => (
              <div className="secret-row">
                <Input
                  {...p}
                  data-testid="server-password"
                  type="password"
                  value={form.password}
                  onChange={(e) =>
                    update({ password: e.target.value, clearPassword: false })
                  }
                  placeholder={
                    server?.hasPassword && !form.password
                      ? "Stored password — leave blank to keep"
                      : "Password"
                  }
                  autoComplete="new-password"
                />
                {server?.hasPassword && (
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid="server-clear-password"
                    onClick={() =>
                      update({
                        clearPassword: !form.clearPassword,
                        password: "",
                      })
                    }
                  >
                    {form.clearPassword ? "Undo clear" : "Clear"}
                  </Button>
                )}
              </div>
            )}
          </Field>
        ) : (
          <>
            <div data-testid="server-key-select">
              <Field
                label="Key"
                required
                error={err("keyId")}
                help={
                  keys.length === 0
                    ? "No keys yet — generate or import one on the Keys page."
                    : undefined
                }
              >
                {(p) => (
                  <Select
                    {...p}
                    label="Key"
                    hideLabel
                    value={form.keyId}
                    onChange={(v) => update({ keyId: v })}
                    placeholder="Select a key…"
                    options={[
                      { value: "", label: "Select a key…" },
                      ...keys.map((k) => ({
                        value: k.id,
                        label: k.name,
                        description: k.algorithm,
                      })),
                    ]}
                  />
                )}
              </Field>
            </div>
            <Field
              label="Key passphrase"
              error={err("passphrase")}
              help={
                form.clearPassphrase
                  ? "The stored passphrase will be cleared. Enter a new one to replace it."
                  : server?.hasKeyPassphrase
                    ? "A passphrase is stored. Leave blank to keep it."
                    : "Only if this key is passphrase-protected."
              }
            >
              {(p) => (
                <div className="secret-row">
                  <Input
                    {...p}
                    data-testid="server-key-passphrase"
                    type="password"
                    value={form.passphrase}
                    onChange={(e) =>
                      update({ passphrase: e.target.value, clearPassphrase: false })
                    }
                    placeholder={
                      server?.hasKeyPassphrase && !form.passphrase
                        ? "Stored passphrase — leave blank to keep"
                        : "Key passphrase (optional)"
                    }
                    autoComplete="new-password"
                  />
                  {server?.hasKeyPassphrase && (
                    <Button
                      variant="ghost"
                      size="sm"
                      data-testid="server-clear-passphrase"
                      onClick={() =>
                        update({
                          clearPassphrase: !form.clearPassphrase,
                          passphrase: "",
                        })
                      }
                    >
                      {form.clearPassphrase ? "Undo clear" : "Clear"}
                    </Button>
                  )}
                </div>
              )}
            </Field>
          </>
        )}

        <Field label="Groups">
          {(p) => (
            <div
              id={p.id}
              className="checkbox-list"
              data-testid="server-groups"
              tabIndex={-1}
            >
              {groups.length === 0 ? (
                <span className="muted small">
                  No groups yet — create one with “Manage groups”.
                </span>
              ) : (
                groups.map((g) => (
                  <Checkbox
                    key={g.id}
                    label={g.name}
                    checked={form.groupIds.includes(g.id)}
                    onChange={(checked) =>
                      update({
                        groupIds: checked
                          ? [...form.groupIds, g.id]
                          : form.groupIds.filter((id) => id !== g.id),
                      })
                    }
                  />
                ))
              )}
            </div>
          )}
        </Field>

        <Field label="Tags" help="Comma separated." error={err("tagsText")}>
          {(p) => (
            <Input
              {...p}
              data-testid="server-tags"
              value={form.tagsText}
              onChange={(e) => update({ tagsText: e.target.value })}
              placeholder="web, production"
              autoComplete="off"
            />
          )}
        </Field>

        <Field label="Notes" error={err("notes")}>
          {(p) => (
            <Textarea
              {...p}
              data-testid="server-notes"
              rows={3}
              value={form.notes}
              onChange={(e) => update({ notes: e.target.value })}
            />
          )}
        </Field>

        <details
          className="form-section"
          open={advancedOpen}
          onToggle={(e) =>
            setAdvancedOpen((e.currentTarget as HTMLDetailsElement).open)
          }
        >
          <summary className="form-section__title" tabIndex={0}>
            Advanced
          </summary>
          <div className="form-stack">
            <div data-testid="server-jump-select">
              <Field label="Jump server" error={err("jumpServerId")}>
                {(p) => (
                  <Select
                    {...p}
                    label="Jump server"
                    hideLabel
                    value={form.jumpServerId}
                    onChange={(v) => update({ jumpServerId: v })}
                    options={jumpOptions}
                  />
                )}
              </Field>
            </div>
            <div data-testid="server-proxy-select">
              <Field
                label="Proxy"
                error={err("proxyId")}
                help={
                  proxyLoadError
                    ? `Couldn’t load proxy profiles: ${proxyLoadError}`
                    : serverProxyHelpText(form)
                }
              >
                {(p) => (
                  <Select
                    {...p}
                    label="Proxy"
                    hideLabel
                    value={form.proxyId}
                    onChange={(v) => update({ proxyId: v })}
                    options={proxyOptions}
                  />
                )}
              </Field>
              <p className="small">
                <button
                  type="button"
                  className="link-button"
                  data-testid="server-manage-proxies"
                  onClick={() => {
                    onClose();
                    navigate({ name: "settings", section: "network" });
                  }}
                >
                  Manage proxies…
                </button>
              </p>
              {form.jumpServerId && form.proxyId && (
                <p
                  className="muted small"
                  role="status"
                  data-testid="server-proxy-precedence"
                >
                  Both a jump server and a proxy are set — the jump server will be used;
                  the proxy will not apply to this hop.
                </p>
              )}
            </div>
            <div className="form-grid-2">
              <Field label="Failover host" error={err("failoverHost")}>
                {(p) => (
                  <Input
                    {...p}
                    data-testid="server-failover-host"
                    value={form.failoverHost}
                    onChange={(e) => update({ failoverHost: e.target.value })}
                    placeholder="Optional"
                    autoComplete="off"
                  />
                )}
              </Field>
              <Field label="Failover port" error={err("failoverPort")}>
                {(p) => (
                  <Input
                    {...p}
                    data-testid="server-failover-port"
                    type="number"
                    min={1}
                    max={65535}
                    value={form.failoverPort}
                    onChange={(e) => update({ failoverPort: e.target.value })}
                    placeholder="22"
                  />
                )}
              </Field>
            </div>
            <div data-testid="server-failover-jump-select">
              <Field label="Failover jump server" error={err("failoverJumpServerId")}>
                {(p) => (
                  <Select
                    {...p}
                    label="Failover jump server"
                    hideLabel
                    value={form.failoverJumpServerId}
                    onChange={(v) => update({ failoverJumpServerId: v })}
                    options={jumpOptions}
                  />
                )}
              </Field>
            </div>
            <Field label="Startup script" error={err("startupScript")}>
              {(p) => (
                <Textarea
                  {...p}
                  data-testid="server-startup-script"
                  rows={3}
                  mono
                  value={form.startupScript}
                  onChange={(e) => update({ startupScript: e.target.value })}
                  placeholder="Runs after connecting (optional)"
                />
              )}
            </Field>
            <div data-testid="server-session-mode">
              <Field label="Terminal session" error={err("terminalSessionMode")}>
                {(p) => (
                  <Select
                    {...p}
                    label="Terminal session"
                    hideLabel
                    value={form.terminalSessionMode}
                    onChange={(v) =>
                      update({
                        terminalSessionMode: v as typeof form.terminalSessionMode,
                      })
                    }
                    options={[
                      { value: "plain", label: "Plain shell" },
                      { value: "tmux", label: "tmux (attach or create)" },
                      { value: "zellij", label: "zellij (attach or create)" },
                    ]}
                  />
                )}
              </Field>
            </div>
            {form.terminalSessionMode !== "plain" && (
              <Field
                label="Session name"
                help="Letters, digits, '_' or '-', up to 32 characters (default: meridian)."
                error={err("terminalSessionName")}
              >
                {(p) => (
                  <Input
                    {...p}
                    data-testid="server-session-name"
                    mono
                    value={form.terminalSessionName}
                    onChange={(e) => update({ terminalSessionName: e.target.value })}
                    placeholder="meridian"
                  />
                )}
              </Field>
            )}
            <Field
              label="SFTP default directory"
              required
              error={err("sftpDefaultDir")}
            >
              {(p) => (
                <Input
                  {...p}
                  data-testid="server-sftp-dir"
                  mono
                  value={form.sftpDefaultDir}
                  onChange={(e) => update({ sftpDefaultDir: e.target.value })}
                />
              )}
            </Field>
            <div className="switch-row">
              <span>Metrics enabled</span>
              <Switch
                checked={form.metricsEnabled}
                onChange={(v) => update({ metricsEnabled: v })}
                aria-label="Metrics enabled"
              />
            </div>
            <Field
              label="Hidden disks"
              help="Mount points or devices to exclude from cards and disk figures, comma separated. You can also pick them on the server's Disks tab."
            >
              {(p) => (
                <Input
                  {...p}
                  data-testid="server-hidden-disks"
                  value={form.hiddenDisks.join(", ")}
                  onChange={(e) =>
                    update({
                      hiddenDisks: e.target.value
                        .split(",")
                        .map((v) => v.trim())
                        .filter(Boolean),
                    })
                  }
                  placeholder="/data, /dev/sdb1"
                  autoComplete="off"
                />
              )}
            </Field>
            <Field
              label="Default network interface"
              help="Used for the network traffic figure on this server's card. Leave blank for Automatic (the route default)."
              error={err("defaultInterface")}
            >
              {(p) => (
                <Input
                  {...p}
                  data-testid="server-default-interface"
                  value={form.defaultInterface}
                  onChange={(e) => update({ defaultInterface: e.target.value })}
                  placeholder="Automatic"
                  autoComplete="off"
                />
              )}
            </Field>
            <div data-testid="server-custom-metrics">
              <div className="field__label">Custom metrics (up to 8)</div>
              <p className="field__help">
                Each command runs on this server with your SSH user&apos;s rights,
                during the normal metrics collection (2s timeout each). The first number
                in its output — or a JSON {"{value, unit}"} object — becomes the tile
                value.
              </p>
              {form.customMetrics.map((row, i) => (
                <div key={i} className="custom-metric-row">
                  <Field label="Label" error={err(`customMetrics.${i}.label`)}>
                    {(p) => (
                      <Input
                        {...p}
                        data-testid={`custom-metric-label-${i}`}
                        value={row.label}
                        onChange={(e) =>
                          update({
                            customMetrics: form.customMetrics.map((r, j) =>
                              j === i ? { ...r, label: e.target.value } : r,
                            ),
                          })
                        }
                        placeholder="e.g. Queue depth"
                        autoComplete="off"
                      />
                    )}
                  </Field>
                  <Field label="Command" error={err(`customMetrics.${i}.command`)}>
                    {(p) => (
                      <Input
                        {...p}
                        data-testid={`custom-metric-command-${i}`}
                        mono
                        value={row.command}
                        onChange={(e) =>
                          update({
                            customMetrics: form.customMetrics.map((r, j) =>
                              j === i ? { ...r, command: e.target.value } : r,
                            ),
                          })
                        }
                        placeholder="e.g. wc -l < /var/spool/jobs"
                        autoComplete="off"
                      />
                    )}
                  </Field>
                  <div className="form-grid-2">
                    <Field label="Unit" error={err(`customMetrics.${i}.unit`)}>
                      {(p) => (
                        <Input
                          {...p}
                          data-testid={`custom-metric-unit-${i}`}
                          value={row.unit}
                          onChange={(e) =>
                            update({
                              customMetrics: form.customMetrics.map((r, j) =>
                                j === i ? { ...r, unit: e.target.value } : r,
                              ),
                            })
                          }
                          placeholder="Optional"
                          autoComplete="off"
                        />
                      )}
                    </Field>
                    <Field
                      label="Warn at"
                      error={err(`customMetrics.${i}.warnThreshold`)}
                    >
                      {(p) => (
                        <Input
                          {...p}
                          data-testid={`custom-metric-warn-${i}`}
                          type="number"
                          step="any"
                          value={row.warnThreshold}
                          onChange={(e) =>
                            update({
                              customMetrics: form.customMetrics.map((r, j) =>
                                j === i ? { ...r, warnThreshold: e.target.value } : r,
                              ),
                            })
                          }
                          placeholder="Optional"
                        />
                      )}
                    </Field>
                  </div>
                  <Field
                    label="Critical at"
                    error={err(`customMetrics.${i}.criticalThreshold`)}
                  >
                    {(p) => (
                      <Input
                        {...p}
                        data-testid={`custom-metric-critical-${i}`}
                        type="number"
                        step="any"
                        value={row.criticalThreshold}
                        onChange={(e) =>
                          update({
                            customMetrics: form.customMetrics.map((r, j) =>
                              j === i ? { ...r, criticalThreshold: e.target.value } : r,
                            ),
                          })
                        }
                        placeholder="Optional"
                      />
                    )}
                  </Field>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={`Remove custom metric ${i + 1}`}
                    onClick={() =>
                      update({
                        customMetrics: form.customMetrics.filter((_, j) => j !== i),
                      })
                    }
                  >
                    Remove
                  </Button>
                </div>
              ))}
              {err("customMetrics") && (
                <p className="field__error" role="alert">
                  {err("customMetrics")}
                </p>
              )}
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={form.customMetrics.length >= MAX_CUSTOM_METRICS}
                onClick={() =>
                  update({
                    customMetrics: [...form.customMetrics, emptyCustomMetricRow()],
                  })
                }
              >
                Add custom metric
              </Button>
            </div>
            <div className="switch-row" data-testid="server-containers-enabled">
              <span>Containers enabled</span>
              <Switch
                checked={form.containersEnabled}
                onChange={(v) => update({ containersEnabled: v })}
                aria-label="Containers enabled"
              />
            </div>
            <div data-testid="server-runtime-select">
              <Field label="Container runtime" error={err("containerRuntime")}>
                {(p) => (
                  <Select
                    {...p}
                    label="Container runtime"
                    hideLabel
                    value={form.containerRuntime}
                    onChange={(v) =>
                      update({
                        containerRuntime: v as ServerFormState["containerRuntime"],
                      })
                    }
                    options={[
                      { value: "docker", label: "Docker" },
                      { value: "podman", label: "Podman" },
                    ]}
                  />
                )}
              </Field>
            </div>
            <div className="switch-row">
              <span>Agent forwarding</span>
              <Switch
                checked={form.agentForwarding}
                onChange={(v) => update({ agentForwarding: v })}
                aria-label="Agent forwarding"
              />
            </div>
            <div className="form-grid-2">
              <Field label="Keepalive seconds" required error={err("keepaliveSeconds")}>
                {(p) => (
                  <Input
                    {...p}
                    data-testid="server-keepalive"
                    type="number"
                    min={0}
                    max={3600}
                    value={form.keepaliveSeconds}
                    onChange={(e) => update({ keepaliveSeconds: e.target.value })}
                  />
                )}
              </Field>
              <Field
                label="Wake-on-LAN MAC"
                error={err("wolMac")}
                help="Enables the Wake action for this server."
              >
                {(p) => (
                  <Input
                    {...p}
                    data-testid="server-wol-mac"
                    mono
                    value={form.wolMac}
                    onChange={(e) => update({ wolMac: e.target.value })}
                    placeholder="AA:BB:CC:DD:EE:FF"
                    autoComplete="off"
                  />
                )}
              </Field>
            </div>
            <Field
              label="Wake-on-LAN broadcast"
              error={err("wolBroadcast")}
              help="Optional. Defaults to 255.255.255.255."
            >
              {(p) => (
                <Input
                  {...p}
                  data-testid="server-wol-broadcast"
                  mono
                  value={form.wolBroadcast}
                  onChange={(e) => update({ wolBroadcast: e.target.value })}
                  placeholder="255.255.255.255"
                  autoComplete="off"
                />
              )}
            </Field>
          </div>
        </details>

        <div
          ref={resultRegionRef}
          className="test-result-region"
          aria-live="polite"
          data-testid="test-result-region"
        >
          {testing && (
            <div className="test-result" role="status" data-testid="test-in-progress">
              <span className="test-result__head">
                <Loader2 size={15} className="btn__spinner" aria-hidden="true" />{" "}
                Testing connection…
              </span>
            </div>
          )}

          {testError && (
            <div
              className="test-result test-result--error"
              role="alert"
              data-testid="test-result-error"
            >
              <span className="test-result__head">
                <TriangleAlert size={15} aria-hidden="true" /> Connection test failed
              </span>
              <span>{testError}</span>
            </div>
          )}

          {testResult && showTrustPrompt && (
            <div
              className="hostkey-prompt"
              data-testid="hostkey-trust-prompt"
              role="alert"
            >
              <span className="test-result__head">
                <ShieldCheck size={15} aria-hidden="true" /> Verify host key before
                trusting
              </span>
              <span className="mono small">
                {testResult.hostKey!.host}:{testResult.hostKey!.port} ·{" "}
                {testResult.hostKey!.keyType}
              </span>
              <span className="mono small" data-testid="hostkey-fingerprint">
                {testResult.hostKey!.fingerprint}
              </span>
              <span className="muted small">
                Only trust this key if you verified the fingerprint out of band.
              </span>
              <div>
                <Button
                  variant="primary"
                  size="sm"
                  loading={trusting}
                  disabled={trusting || testing}
                  onClick={() => void handleTrust(false)}
                  data-testid="trust-host-key"
                >
                  Trust host key
                </Button>
              </div>
            </div>
          )}

          {testResult && showMismatch && (
            <div
              className="hostkey-warning"
              data-testid="hostkey-mismatch-warning"
              role="alert"
            >
              <span className="test-result__head">
                <ShieldAlert size={15} aria-hidden="true" /> Host key mismatch — blocked
              </span>
              <span>
                The host key presented by {testResult.hostKey!.host}:
                {testResult.hostKey!.port} does not match the saved key. This can mean
                the server was rebuilt or someone is impersonating it. Connection was
                blocked; the key was not accepted automatically.
              </span>
              <span className="mono small">
                Presented: {testResult.hostKey!.fingerprint} ·{" "}
                {testResult.hostKey!.keyType}
              </span>
              {testResult.error && (
                <span className="small">{testResult.error.message}</span>
              )}
              <div>
                <Button
                  variant="danger"
                  size="sm"
                  loading={trusting}
                  disabled={trusting || testing}
                  onClick={() => void handleTrust(true)}
                  data-testid="replace-host-key"
                >
                  Replace saved key…
                </Button>
              </div>
            </div>
          )}

          {testResult && testResult.authenticated && (
            <div
              className="test-result test-result--success"
              data-testid="test-result-success"
            >
              <span className="test-result__head">
                <ShieldCheck size={15} aria-hidden="true" /> Authenticated
              </span>
              <div className="test-result__details">
                <span>Reachable · {Math.round(testResult.latencyMs)} ms</span>
                {testResult.hostname && <span>Hostname: {testResult.hostname}</span>}
                {testResult.os && <span>OS: {testResult.os}</span>}
                {testResult.kernel && <span>Kernel: {testResult.kernel}</span>}
                {testResult.hostKey && (
                  <span>Host key trusted: {testResult.hostKey.fingerprint}</span>
                )}
              </div>
            </div>
          )}

          {testResult &&
            !testResult.authenticated &&
            !showTrustPrompt &&
            !showMismatch &&
            testResult.error && (
              <div
                className="test-result test-result--error"
                role="alert"
                data-testid="test-result-error"
              >
                <span className="test-result__head">
                  <TriangleAlert size={15} aria-hidden="true" /> Couldn’t connect (
                  {testResult.error.code})
                </span>
                <span>{testResult.error.message}</span>
                <span className="muted small">
                  Latency {Math.round(testResult.latencyMs)} ms
                </span>
              </div>
            )}
        </div>
      </div>
    </Modal>
  );
}
