import { useEffect, useMemo, useState } from "react";
import {
  Check,
  Network,
  Pencil,
  PlugZap,
  Plus,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import type { ProxyProfileInput, ProxyTestInput } from "@shared/schemas";
import type { ProxySnapshot, ProxyTestResult, ServerSnapshot } from "@shared/types";
import { api, toMeridianError } from "../../api/client";
import { useAppStore } from "../../state/app";
import { useUiStore } from "../../state/ui";
import { Button } from "../ui/Button";
import { EmptyState } from "../ui/EmptyState";
import { Field } from "../ui/Field";
import { Input } from "../ui/Input";
import { Modal } from "../ui/Modal";
import { SectionHeader } from "../ui/SectionHeader";
import { Select } from "../ui/Select";
import { Card } from "../ui/Card";

interface ProxyFormState {
  name: string;
  host: string;
  port: string;
  username: string;
  password: string;
  clearPassword: boolean;
}

const EMPTY_FORM: ProxyFormState = {
  name: "",
  host: "",
  port: "1080",
  username: "",
  password: "",
  clearPassword: false,
};

type FormErrors = Partial<Record<keyof ProxyFormState, string>>;

function validateProxyForm(form: ProxyFormState): FormErrors {
  const errors: FormErrors = {};
  const name = form.name.trim();
  if (!name) errors.name = "Name is required";
  else if (name.length > 64) errors.name = "Name must be 64 characters or fewer";
  const host = form.host.trim();
  if (!host) errors.host = "Host is required";
  else if (/\s/.test(host)) errors.host = "Host must not contain spaces";
  const port = Number(form.port.trim());
  if (!form.port.trim() || !Number.isInteger(port) || port < 1 || port > 65535) {
    errors.port = "Port must be a whole number between 1 and 65535";
  }
  if (form.password && !form.username.trim()) {
    errors.password =
      "Enter a username for password authentication, or clear the password";
  }
  return errors;
}

function formToInput(form: ProxyFormState): ProxyProfileInput {
  const username = form.username.trim();
  return {
    name: form.name.trim(),
    host: form.host.trim(),
    port: Number(form.port),
    ...(username ? { username, authType: "password" as const } : {}),
    ...(form.password ? { password: form.password } : {}),
  };
}

/** Build a ServerInput from a snapshot with the proxy cleared (update keeps secrets). */
function clearedProxyInput(server: ServerSnapshot) {
  return {
    name: server.name,
    host: server.host,
    port: server.port,
    username: server.username,
    authType: server.authType,
    ...(server.keyId !== undefined ? { keyId: server.keyId } : {}),
    groupIds: [...server.groupIds],
    tags: [...server.tags],
    notes: server.notes,
    terminalType: server.terminalType,
    ...(server.jumpServerId !== undefined ? { jumpServerId: server.jumpServerId } : {}),
    ...(server.failover !== undefined ? { failover: { ...server.failover } } : {}),
    ...(server.startupScript !== undefined
      ? { startupScript: server.startupScript }
      : {}),
    sftpDefaultDir: server.sftpDefaultDir,
    metricsEnabled: server.metricsEnabled,
    containersEnabled: server.containersEnabled,
    containerRuntime: server.containerRuntime,
    agentForwarding: server.agentForwarding,
    keepaliveSeconds: server.keepaliveSeconds,
    ...(server.wolMac !== undefined ? { wolMac: server.wolMac } : {}),
    ...(server.wolBroadcast !== undefined ? { wolBroadcast: server.wolBroadcast } : {}),
    ...(server.defaultInterface !== undefined
      ? { defaultInterface: server.defaultInterface }
      : {}),
    hiddenDisks: [...server.hiddenDisks],
  };
}

interface TestContext {
  /** Saved profile id, when testing a stored profile. */
  id?: string;
  /** Unsaved form input, when testing from the edit form. */
  input?: ProxyProfileInput;
  clearPassword?: boolean;
  label: string;
}

export function ProxyProfiles() {
  const snapshot = useAppStore((s) => s.snapshot);
  const applyProxies = useAppStore((s) => s.applyProxies);
  const pushToast = useUiStore((s) => s.pushToast);
  const proxies = useMemo(
    () => snapshot?.proxyProfiles ?? [],
    [snapshot?.proxyProfiles],
  );
  const servers = useMemo(() => snapshot?.servers ?? [], [snapshot?.servers]);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<ProxySnapshot | null>(null);
  const [form, setForm] = useState<ProxyFormState>(EMPTY_FORM);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [testContext, setTestContext] = useState<TestContext | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ProxySnapshot | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteInUse, setDeleteInUse] = useState<string[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const list = await api.listProxies();
        if (!cancelled) applyProxies(list);
      } catch (error) {
        if (!cancelled) setLoadError(toMeridianError(error).message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applyProxies]);

  const serversUsing = (proxyId: string): ServerSnapshot[] =>
    servers.filter((s) => s.proxyId === proxyId);

  const errors = validateProxyForm(form);
  const visibleErrors: FormErrors = {};
  if (attempted) {
    Object.assign(visibleErrors, errors);
  }

  const openAdd = (): void => {
    setEditing(null);
    setForm(EMPTY_FORM);
    setAttempted(false);
    setFormError(null);
    setFormOpen(true);
  };

  const openEdit = (proxy: ProxySnapshot): void => {
    setEditing(proxy);
    setForm({
      name: proxy.name,
      host: proxy.host,
      port: String(proxy.port),
      username: proxy.username,
      password: "",
      clearPassword: false,
    });
    setAttempted(false);
    setFormError(null);
    setFormOpen(true);
  };

  const update = (patch: Partial<ProxyFormState>): void => {
    setForm((prev) => ({ ...prev, ...patch }));
  };

  const handleSave = async (): Promise<void> => {
    const currentErrors = validateProxyForm(form);
    if (Object.keys(currentErrors).length > 0) {
      setAttempted(true);
      return;
    }
    setSaving(true);
    setFormError(null);
    try {
      const saved = await api.saveProxy(formToInput(form), editing?.id, {
        clearPassword: form.clearPassword,
      });
      applyProxies(await api.listProxies());
      pushToast({
        kind: "success",
        title: editing ? "Proxy updated" : "Proxy added",
        message: saved.name,
      });
      setFormOpen(false);
    } catch (error) {
      const e = toMeridianError(error);
      setFormError(e.message);
    } finally {
      setSaving(false);
    }
  };

  const openTestForSaved = (proxy: ProxySnapshot): void => {
    setTestContext({ id: proxy.id, label: proxy.name });
  };

  const openTestForForm = (): void => {
    const currentErrors = validateProxyForm(form);
    if (Object.keys(currentErrors).length > 0) {
      setAttempted(true);
      return;
    }
    setTestContext({
      ...(editing ? { id: editing.id } : {}),
      input: formToInput(form),
      clearPassword: form.clearPassword,
      label: form.name.trim() || "Unsaved proxy",
    });
  };

  const handleDelete = async (): Promise<void> => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.removeProxy(deleteTarget.id);
      applyProxies(await api.listProxies());
      pushToast({
        kind: "success",
        title: "Proxy deleted",
        message: deleteTarget.name,
      });
      setDeleteTarget(null);
      setDeleteInUse(null);
    } catch (error) {
      const e = toMeridianError(error);
      if (e.code === "CONFLICT") {
        setDeleteInUse(serversUsing(deleteTarget.id).map((s) => s.name));
      } else {
        setDeleteError(e.message);
      }
    } finally {
      setDeleteBusy(false);
    }
  };

  const handleClearAndDelete = async (): Promise<void> => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      for (const server of serversUsing(deleteTarget.id)) {
        await api.updateServer(server.id, clearedProxyInput(server));
      }
      await api.removeProxy(deleteTarget.id);
      applyProxies(await api.listProxies());
      pushToast({
        kind: "success",
        title: "Proxy deleted",
        message: `${deleteTarget.name} cleared from its servers and deleted`,
      });
      setDeleteTarget(null);
      setDeleteInUse(null);
    } catch (error) {
      setDeleteError(toMeridianError(error).message);
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <Card>
      <SectionHeader
        eyebrow="Network"
        title="Proxy profiles"
        actions={
          <Button
            variant="primary"
            size="sm"
            leftIcon={<Plus size={15} />}
            onClick={openAdd}
            data-testid="proxy-add-button"
          >
            Add proxy
          </Button>
        }
      />
      {loading ? (
        <p className="muted small" role="status" data-testid="proxy-loading">
          Loading proxy profiles…
        </p>
      ) : loadError ? (
        <div
          className="test-result test-result--error"
          role="alert"
          data-testid="proxy-load-error"
        >
          <span className="test-result__head">
            <TriangleAlert size={15} aria-hidden="true" /> Couldn’t load proxy profiles
          </span>
          <span>{loadError}</span>
        </div>
      ) : proxies.length === 0 ? (
        <EmptyState
          icon={<Network size={28} />}
          title="No proxy profiles"
          body="A proxy profile is a SOCKS5 server that Meridian routes connections through, so servers behind firewalls or on private networks become reachable."
        />
      ) : (
        <ul className="proxy-list" data-testid="proxy-list">
          {proxies.map((proxy) => {
            const usedBy = serversUsing(proxy.id);
            const hasAuth = Boolean(proxy.username.trim()) || proxy.hasPassword;
            return (
              <li
                key={proxy.id}
                className="proxy-row"
                data-testid={`proxy-row-${proxy.id}`}
              >
                <div className="proxy-row__main">
                  <span className="proxy-row__name">{proxy.name}</span>
                  <span className="mono small muted">
                    {proxy.host}:{proxy.port}
                  </span>
                  <span className="small muted">
                    Auth: {hasAuth ? "Yes" : "No"}
                    {proxy.username.trim() ? ` (${proxy.username})` : ""}
                  </span>
                  <span
                    className="small muted"
                    data-testid={`proxy-used-by-${proxy.id}`}
                  >
                    Used by {usedBy.length} server{usedBy.length === 1 ? "" : "s"}
                  </span>
                </div>
                <div className="proxy-row__actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    leftIcon={<PlugZap size={14} />}
                    onClick={() => openTestForSaved(proxy)}
                    data-testid={`proxy-test-${proxy.id}`}
                  >
                    Test
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    leftIcon={<Pencil size={14} />}
                    onClick={() => openEdit(proxy)}
                    data-testid={`proxy-edit-${proxy.id}`}
                  >
                    Edit
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    leftIcon={<Trash2 size={14} />}
                    onClick={() => {
                      setDeleteTarget(proxy);
                      setDeleteError(null);
                      setDeleteInUse(null);
                    }}
                    data-testid={`proxy-delete-${proxy.id}`}
                  >
                    Delete
                  </Button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <Modal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        title={editing ? `Edit proxy — ${editing.name}` : "Add proxy profile"}
        width={560}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setFormOpen(false)}
              disabled={saving}
            >
              Cancel
            </Button>
            <Button
              variant="secondary"
              onClick={openTestForForm}
              data-testid="proxy-form-test"
            >
              Test proxy
            </Button>
            <Button
              variant="primary"
              onClick={() => void handleSave()}
              loading={saving}
              data-testid="proxy-save"
            >
              {editing ? "Save changes" : "Add proxy"}
            </Button>
          </>
        }
      >
        <div className="form-stack" data-testid="proxy-form">
          {formError && (
            <p className="form-error" role="alert" data-testid="proxy-form-error">
              {formError}
            </p>
          )}
          <Field label="Name" required error={visibleErrors.name}>
            {(p) => (
              <Input
                {...p}
                data-testid="proxy-name"
                value={form.name}
                onChange={(e) => update({ name: e.target.value })}
                placeholder="Office SOCKS"
                autoComplete="off"
              />
            )}
          </Field>
          <div className="form-grid-2">
            <Field label="Host" required error={visibleErrors.host}>
              {(p) => (
                <Input
                  {...p}
                  data-testid="proxy-host"
                  value={form.host}
                  onChange={(e) => update({ host: e.target.value })}
                  placeholder="127.0.0.1"
                  autoComplete="off"
                />
              )}
            </Field>
            <Field label="Port" required error={visibleErrors.port}>
              {(p) => (
                <Input
                  {...p}
                  data-testid="proxy-port"
                  type="number"
                  min={1}
                  max={65535}
                  value={form.port}
                  onChange={(e) => update({ port: e.target.value })}
                />
              )}
            </Field>
          </div>
          <Field label="Username" help="Optional. Required when a password is set.">
            {(p) => (
              <Input
                {...p}
                data-testid="proxy-username"
                value={form.username}
                onChange={(e) => update({ username: e.target.value })}
                placeholder="Optional"
                autoComplete="off"
              />
            )}
          </Field>
          <Field
            label="Password"
            error={visibleErrors.password}
            help={
              form.clearPassword
                ? "The stored password will be cleared."
                : editing?.hasPassword
                  ? "A password is stored. Leave blank to keep it."
                  : "Optional. Stored encrypted; never shown again."
            }
          >
            {(p) => (
              <div className="secret-row">
                <Input
                  {...p}
                  data-testid="proxy-password"
                  type="password"
                  value={form.password}
                  onChange={(e) =>
                    update({ password: e.target.value, clearPassword: false })
                  }
                  placeholder={
                    editing?.hasPassword && !form.password
                      ? "Stored password — leave blank to keep"
                      : "Password (optional)"
                  }
                  autoComplete="new-password"
                />
                {editing?.hasPassword && (
                  <Button
                    variant="ghost"
                    size="sm"
                    data-testid="proxy-clear-password"
                    onClick={() =>
                      update({ clearPassword: !form.clearPassword, password: "" })
                    }
                  >
                    {form.clearPassword ? "Undo clear" : "Clear"}
                  </Button>
                )}
              </div>
            )}
          </Field>
        </div>
      </Modal>

      {testContext && (
        <ProxyTestDialog
          context={testContext}
          servers={servers}
          onClose={() => setTestContext(null)}
        />
      )}

      <Modal
        open={deleteTarget !== null}
        onClose={() => {
          setDeleteTarget(null);
          setDeleteInUse(null);
        }}
        title={deleteTarget ? `Delete proxy “${deleteTarget.name}”?` : "Delete proxy"}
        width={520}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setDeleteTarget(null);
                setDeleteInUse(null);
              }}
              disabled={deleteBusy}
            >
              Cancel
            </Button>
            {deleteInUse ? (
              <Button
                variant="danger"
                loading={deleteBusy}
                onClick={() => void handleClearAndDelete()}
                data-testid="proxy-delete-clear-and-delete"
              >
                Clear proxy on those servers and delete
              </Button>
            ) : (
              <Button
                variant="danger"
                loading={deleteBusy}
                onClick={() => void handleDelete()}
                data-testid="proxy-delete-confirm"
              >
                Delete proxy
              </Button>
            )}
          </>
        }
      >
        <div data-testid="proxy-delete-dialog">
          {deleteError && (
            <p className="form-error" role="alert" data-testid="proxy-delete-error">
              {deleteError}
            </p>
          )}
          {deleteInUse ? (
            <div data-testid="proxy-delete-in-use">
              <p role="alert">
                This proxy is used by {deleteInUse.length} server
                {deleteInUse.length === 1 ? "" : "s"}: {deleteInUse.join(", ")}. Clear
                the proxy on those servers first, then delete this profile.
              </p>
              <p className="muted small">
                Clearing removes the proxy setting from each server (their other
                settings stay the same), then deletes the profile.
              </p>
            </div>
          ) : (
            <p>
              Delete {deleteTarget?.name} ({deleteTarget?.host}:{deleteTarget?.port}
              )? This cannot be undone.
            </p>
          )}
        </div>
      </Modal>
    </Card>
  );
}

function ProxyTestDialog({
  context,
  servers,
  onClose,
}: {
  context: TestContext;
  servers: ServerSnapshot[];
  onClose: () => void;
}) {
  const usingServers = useMemo(
    () => (context.id ? servers.filter((s) => s.proxyId === context.id) : []),
    [context.id, servers],
  );
  const firstUsing = usingServers[0];
  const [targetServerId, setTargetServerId] = useState<string>(firstUsing?.id ?? "");
  const [targetHost, setTargetHost] = useState(firstUsing?.host ?? "127.0.0.1");
  const [targetPort, setTargetPort] = useState(
    firstUsing ? String(firstUsing.port) : "22",
  );
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ProxyTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [targetError, setTargetError] = useState<string | null>(null);

  const chooseServer = (id: string): void => {
    setTargetServerId(id);
    const server = servers.find((s) => s.id === id);
    if (server) {
      setTargetHost(server.host);
      setTargetPort(String(server.port));
    }
  };

  const run = async (): Promise<void> => {
    const payload: ProxyTestInput = {
      ...(context.id !== undefined ? { id: context.id } : {}),
      ...(context.input !== undefined ? { input: context.input } : {}),
      clearPassword: context.clearPassword ?? false,
    };
    if (targetServerId && !context.input) {
      payload.targetServerId = targetServerId;
    } else if (targetServerId && context.input) {
      payload.targetServerId = targetServerId;
    } else {
      const port = Number(targetPort);
      if (!targetHost.trim() || !Number.isInteger(port) || port < 1 || port > 65535) {
        setTargetError(
          "Enter a target host and a port between 1 and 65535 to test through the proxy.",
        );
        return;
      }
      payload.targetHost = targetHost.trim();
      payload.targetPort = port;
    }
    setTargetError(null);
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await api.testProxy(payload));
    } catch (err) {
      setError(toMeridianError(err).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open
      onClose={onClose}
      title={`Test proxy — ${context.label}`}
      width={560}
      footer={
        <>
          <Button
            variant="ghost"
            onClick={onClose}
            disabled={busy}
            data-testid="proxy-test-close"
          >
            Close
          </Button>
          <Button
            variant="primary"
            loading={busy}
            onClick={() => void run()}
            data-testid="proxy-test-run"
          >
            Run test
          </Button>
        </>
      }
    >
      <div className="form-stack" data-testid="proxy-test-dialog">
        <p className="muted small">
          Meridian connects through the proxy to the target below using SOCKS5: TCP to
          the proxy, greeting/authentication, then CONNECT to the target.
        </p>
        {usingServers.length > 0 && (
          <Field
            label="Target server"
            help="Defaults to the first server that uses this proxy."
          >
            {(p) => (
              <span data-testid="proxy-test-server-select">
                <Select
                  {...p}
                  label="Target server"
                  hideLabel
                  value={targetServerId}
                  onChange={chooseServer}
                  options={[
                    { value: "", label: "Custom host and port" },
                    ...usingServers.map((s) => ({
                      value: s.id,
                      label: `${s.name} (${s.host}:${s.port})`,
                    })),
                  ]}
                />
              </span>
            )}
          </Field>
        )}
        <div className="form-grid-2">
          <Field label="Target host" error={targetError}>
            {(p) => (
              <Input
                {...p}
                data-testid="proxy-test-target-host"
                value={targetHost}
                onChange={(e) => {
                  setTargetHost(e.target.value);
                  setTargetServerId("");
                }}
                autoComplete="off"
              />
            )}
          </Field>
          <Field label="Target port">
            {(p) => (
              <Input
                {...p}
                data-testid="proxy-test-target-port"
                type="number"
                min={1}
                max={65535}
                value={targetPort}
                onChange={(e) => {
                  setTargetPort(e.target.value);
                  setTargetServerId("");
                }}
              />
            )}
          </Field>
        </div>

        <div aria-live="polite">
          {busy && (
            <p role="status" data-testid="proxy-test-in-progress">
              Testing proxy…
            </p>
          )}
          {error && (
            <div
              className="test-result test-result--error"
              role="alert"
              data-testid="proxy-test-error"
            >
              <span className="test-result__head">
                <TriangleAlert size={15} aria-hidden="true" /> Proxy test failed
              </span>
              <span>{error}</span>
            </div>
          )}
          {result && (
            <div
              className={
                result.ok
                  ? "test-result test-result--success"
                  : "test-result test-result--error"
              }
              role={result.ok ? "status" : "alert"}
              data-testid="proxy-test-result"
            >
              <span className="test-result__head">
                {result.ok ? (
                  <Check size={15} aria-hidden="true" />
                ) : (
                  <TriangleAlert size={15} aria-hidden="true" />
                )}
                {result.ok
                  ? `Proxy test succeeded in ${Math.round(result.latencyMs)} ms`
                  : "Proxy test failed"}
              </span>
              <span className="mono small">
                {result.proxy.host}:{result.proxy.port} → {result.target.host}:
                {result.target.port}
              </span>
              <ul className="proxy-test-stages">
                {result.stages.map((stage) => (
                  <li key={stage.id} data-testid={`proxy-test-stage-${stage.id}`}>
                    {stage.status === "ok" ? (
                      <Check size={14} aria-hidden="true" />
                    ) : stage.status === "failed" ? (
                      <X size={14} aria-hidden="true" />
                    ) : (
                      <span aria-hidden="true">–</span>
                    )}
                    <span>
                      {stage.label}: {stage.status}
                      {stage.durationMs !== undefined
                        ? ` (${Math.round(stage.durationMs)} ms)`
                        : ""}
                      {stage.message && stage.status !== "ok"
                        ? ` — ${stage.message}`
                        : ""}
                    </span>
                  </li>
                ))}
              </ul>
              {result.error && <span>{result.error.message}</span>}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
