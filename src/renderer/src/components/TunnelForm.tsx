import { useMemo, useState } from "react";
import { TriangleAlert } from "lucide-react";
import type { ServerSnapshot, TunnelSnapshot, TunnelType } from "@shared/types";
import {
  buildTunnelInput,
  createDefaultTunnelForm,
  isExposedBind,
  TUNNEL_BIND_HOSTS,
  TUNNEL_TYPE_INFO,
  tunnelFormFromSnapshot,
  validateTunnelForm,
  type TunnelFormErrors,
  type TunnelFormState,
} from "../lib/networking";
import { useTunnelsStore } from "../state/tunnels";
import { useUiStore } from "../state/ui";
import { Button } from "./ui/Button";
import { Checkbox } from "./ui/Checkbox";
import { Field } from "./ui/Field";
import { Input } from "./ui/Input";
import { Modal } from "./ui/Modal";
import { Select } from "./ui/Select";
import { Switch } from "./ui/Switch";

export interface TunnelFormProps {
  open: boolean;
  onClose: () => void;
  /** Existing tunnel to edit; null/undefined means create. */
  tunnel?: TunnelSnapshot | null;
  /** Prefilled form state for create (empty-state examples). */
  initial?: TunnelFormState | null;
  servers: ServerSnapshot[];
}

const FIELD_TESTID: Record<string, string> = {
  name: "tunnel-name",
  serverId: "tunnel-server-select",
  type: "tunnel-type-select",
  bindHost: "tunnel-bind-select",
  localPort: "tunnel-local-port",
  remoteHost: "tunnel-remote-host",
  remotePort: "tunnel-remote-port",
};

const FIELD_ORDER = [
  "name",
  "serverId",
  "type",
  "bindHost",
  "localPort",
  "remoteHost",
  "remotePort",
] as const;

const SELECT_FIELDS = new Set(["serverId", "type", "bindHost"]);

function diagramFor(form: TunnelFormState): string {
  const bind = form.bindHost || "127.0.0.1";
  const local = form.localPort || "…";
  const remote = `${form.remoteHost || "host"}:${form.remotePort || "…"}`;
  switch (form.type) {
    case "dynamic":
      return `this computer ${bind}:${local} (SOCKS5) ──SSH──▶ server ──▶ any destination`;
    case "remote":
      return `server ${bind}:${local} ──SSH──▶ this computer ──▶ ${remote}`;
    case "local":
    default:
      return `this computer ${bind}:${local} ──SSH──▶ server ──▶ ${remote}`;
  }
}

export function TunnelForm({
  open,
  onClose,
  tunnel,
  initial,
  servers,
}: TunnelFormProps) {
  const pushToast = useUiStore((s) => s.pushToast);
  // Preselect the only server when creating (a single-server setup should
  // not fail validation on an empty "Select a server…" field).
  const resolveInitialForm = (): TunnelFormState => {
    const base = tunnel
      ? tunnelFormFromSnapshot(tunnel)
      : (initial ?? createDefaultTunnelForm());
    if (!base.serverId && servers.length === 1) {
      return { ...base, serverId: servers[0]!.id };
    }
    return base;
  };
  const [form, setForm] = useState<TunnelFormState>(resolveInitialForm);
  const [attempted, setAttempted] = useState(false);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [exposedConfirmed, setExposedConfirmed] = useState(false);

  // Reset when reopened for a different tunnel / prefill (parents usually
  // mount conditionally, but keep this correct for always-mounted usage).
  const sessionKey = open
    ? (tunnel?.id ?? (initial ? `init:${JSON.stringify(initial)}` : "new"))
    : null;
  const [session, setSession] = useState<string | null>(sessionKey);
  if (session !== sessionKey) {
    setSession(sessionKey);
    if (sessionKey !== null) {
      setForm(resolveInitialForm());
      setAttempted(false);
      setTouched({});
      setFormError(null);
      setExposedConfirmed(false);
    }
  }

  const allErrors = useMemo(() => validateTunnelForm(form), [form]);
  const visible = (field: string): string | null => {
    if (!allErrors[field]) return null;
    if (attempted || touched[field]) return allErrors[field] ?? null;
    return null;
  };

  const exposedBind = isExposedBind(form.bindHost.trim());
  const needsExposedConfirm = exposedBind && form.type === "dynamic";
  const exposedError =
    attempted && needsExposedConfirm && !exposedConfirmed
      ? "Confirm you understand this exposes an unauthenticated SOCKS5 proxy before saving."
      : null;

  const update = (patch: Partial<TunnelFormState>): void => {
    setForm((prev) => ({ ...prev, ...patch }));
  };
  const touch = (field: string): void => {
    setTouched((prev) => (prev[field] ? prev : { ...prev, [field]: true }));
  };
  const err = (field: string): string | null => visible(field);

  const focusFirstInvalid = (errors: TunnelFormErrors): void => {
    let field: string | null = null;
    for (const f of FIELD_ORDER) {
      if (errors[f]) {
        field = f;
        break;
      }
    }
    if (!field) field = Object.keys(errors)[0] ?? null;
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
    const built = buildTunnelInput(form);
    if (!built.input) {
      setAttempted(true);
      focusFirstInvalid(built.errors);
      return;
    }
    if (needsExposedConfirm && !exposedConfirmed) {
      setAttempted(true);
      document
        .querySelector<HTMLElement>("[data-testid='tunnel-exposed-confirm'] input")
        ?.focus();
      return;
    }
    setSubmitting(true);
    setFormError(null);
    const store = useTunnelsStore.getState();
    const ok = tunnel
      ? await store.update(tunnel.id, built.input)
      : await store.create(built.input);
    setSubmitting(false);
    if (!ok) {
      setFormError(useTunnelsStore.getState().error ?? "Couldn't save the tunnel.");
      return;
    }
    pushToast({
      kind: "success",
      title: tunnel ? "Tunnel updated" : "Tunnel created",
      message: built.input.name,
    });
    onClose();
  };

  const info = TUNNEL_TYPE_INFO[form.type];
  const localPortLabel = form.type === "remote" ? "Port on server" : "Local port";
  const isDynamic = form.type === "dynamic";

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={tunnel ? `Edit tunnel — ${tunnel.name}` : "New tunnel"}
      width={620}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={() => void handleSave()}
            loading={submitting}
            disabled={submitting || servers.length === 0}
            data-testid="tunnel-save"
          >
            {tunnel ? "Save changes" : "Create tunnel"}
          </Button>
        </>
      }
    >
      <form
        className="form-stack"
        data-testid="tunnel-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void handleSave();
        }}
        onBlur={(e) => {
          const holder = (e.target as HTMLElement).closest<HTMLElement>(
            "[data-testid]",
          );
          const testid = holder?.dataset.testid ?? "";
          const field = FIELD_ORDER.find((f) => FIELD_TESTID[f] === testid);
          if (field) touch(field);
        }}
      >
        {formError && (
          <p className="form-error" role="alert" data-testid="tunnel-form-error">
            {formError}
          </p>
        )}

        {servers.length === 0 && (
          <p className="net-warning" role="alert" data-testid="tunnel-no-servers">
            Add a server first — tunnels forward through a saved server.
          </p>
        )}

        <Field label="Name" required error={err("name")}>
          {(p) => (
            <Input
              {...p}
              data-testid="tunnel-name"
              value={form.name}
              onChange={(e) => update({ name: e.target.value })}
              placeholder="Production database"
              autoComplete="off"
            />
          )}
        </Field>

        <div data-testid="tunnel-server-select">
          <Field label="Server" required error={err("serverId")}>
            {(p) => (
              <Select
                {...p}
                label="Server"
                hideLabel
                value={form.serverId}
                onChange={(v) => update({ serverId: v })}
                placeholder="Select a server…"
                options={servers.map((s) => ({
                  value: s.id,
                  label: s.name,
                  description: `${s.username}@${s.host}:${s.port}`,
                }))}
              />
            )}
          </Field>
        </div>

        <div data-testid="tunnel-type-select">
          <Field label="Type" required error={err("type")}>
            {(p) => (
              <Select
                {...p}
                label="Type"
                hideLabel
                value={form.type}
                onChange={(v) => update({ type: v as TunnelType })}
                options={[
                  { value: "local", label: "Local" },
                  { value: "remote", label: "Remote" },
                  { value: "dynamic", label: "Dynamic (SOCKS5)" },
                ]}
              />
            )}
          </Field>
        </div>

        <div data-testid="tunnel-type-info">
          <p className="net-help">{info.explanation}</p>
          <p className="net-type-diagram" aria-label={`Example: ${info.example}`}>
            {diagramFor(form)}
          </p>
          <p className="net-help">{info.example}</p>
        </div>

        <div className="form-grid-2">
          <div data-testid="tunnel-bind-select">
            <Field
              label="Bind address"
              required
              error={err("bindHost")}
              help="Where the tunnel listens."
            >
              {(p) => (
                <Select
                  {...p}
                  label="Bind address"
                  hideLabel
                  value={form.bindHost}
                  onChange={(v) => update({ bindHost: v })}
                  options={TUNNEL_BIND_HOSTS.map((h) => ({ value: h, label: h }))}
                />
              )}
            </Field>
          </div>
          <Field label={localPortLabel} required error={err("localPort")}>
            {(p) => (
              <Input
                {...p}
                data-testid="tunnel-local-port"
                type="number"
                min={1}
                max={65535}
                value={form.localPort}
                onChange={(e) => update({ localPort: e.target.value })}
              />
            )}
          </Field>
        </div>

        {exposedBind && (
          <div
            className={`net-warning${isDynamic ? " net-warning--danger" : ""}`}
            role="alert"
            data-testid="tunnel-bind-warning"
          >
            <TriangleAlert size={14} aria-hidden="true" /> Binding to{" "}
            <strong>0.0.0.0</strong> makes this tunnel reachable from your whole
            network, not just this computer.
            {isDynamic &&
              " As a SOCKS5 proxy it needs no authentication — anyone on the network could route traffic through your server."}
          </div>
        )}

        {needsExposedConfirm && (
          <div data-testid="tunnel-exposed-confirm">
            <Checkbox
              checked={exposedConfirmed}
              onChange={setExposedConfirmed}
              label="I understand this exposes an unauthenticated SOCKS5 proxy to the network"
            />
            {exposedError && (
              <p
                className="field__error"
                role="alert"
                data-testid="tunnel-exposed-error"
              >
                {exposedError}
              </p>
            )}
          </div>
        )}

        {!isDynamic && (
          <div className="form-grid-2">
            <Field
              label={form.type === "remote" ? "This computer host" : "Destination host"}
              required
              error={err("remoteHost")}
              help={
                form.type === "remote"
                  ? "Reachable from this computer."
                  : "Reachable from the server."
              }
            >
              {(p) => (
                <Input
                  {...p}
                  data-testid="tunnel-remote-host"
                  value={form.remoteHost}
                  onChange={(e) => update({ remoteHost: e.target.value })}
                  placeholder={form.type === "remote" ? "127.0.0.1" : "db.internal"}
                  autoComplete="off"
                />
              )}
            </Field>
            <Field label="Destination port" required error={err("remotePort")}>
              {(p) => (
                <Input
                  {...p}
                  data-testid="tunnel-remote-port"
                  type="number"
                  min={1}
                  max={65535}
                  value={form.remotePort}
                  onChange={(e) => update({ remotePort: e.target.value })}
                  placeholder="5432"
                />
              )}
            </Field>
          </div>
        )}

        <div className="switch-row">
          <span>Start automatically</span>
          <Switch
            checked={form.autoStart}
            onChange={(v) => update({ autoStart: v })}
            aria-label="Start automatically"
          />
        </div>
      </form>
    </Modal>
  );
}
