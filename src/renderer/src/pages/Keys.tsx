import { useState } from "react";
import { Ban, Download, Fingerprint, KeyRound, Plus, Upload } from "lucide-react";
import { formatDateTime } from "@shared/format";
import { keyGenerateSchema, keyImportSchema } from "@shared/schemas";
import type { KeyMeta, KnownHostSnapshot } from "@shared/types";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { Badge } from "../components/ui/Badge";
import { EmptyState } from "../components/ui/EmptyState";
import { CopyButton } from "../components/ui/CopyButton";
import { DataTable, type Column } from "../components/ui/DataTable";
import { Field } from "../components/ui/Field";
import { Input } from "../components/ui/Input";
import { Modal } from "../components/ui/Modal";
import { Select } from "../components/ui/Select";
import { Textarea } from "../components/ui/Textarea";
import { SectionHeader } from "../components/ui/SectionHeader";
import { api, toMeridianError } from "../api/client";
import { useAppStore } from "../state/app";
import { useUiStore } from "../state/ui";

export function Keys() {
  const snapshot = useAppStore((s) => s.snapshot);
  const keys = snapshot?.keys ?? [];
  const knownHosts = snapshot?.knownHosts ?? [];
  const servers = snapshot?.servers ?? [];

  const [generateOpen, setGenerateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [installKey, setInstallKey] = useState<KeyMeta | null>(null);

  return (
    <Page transitionKey="keys">
      <PageHeader
        eyebrow="Tools"
        title="Keys"
        subtitle={`${keys.length} SSH key${keys.length === 1 ? "" : "s"}`}
        actions={
          <>
            <Button
              variant="primary"
              leftIcon={<Plus size={15} />}
              onClick={() => setGenerateOpen(true)}
              data-testid="generate-key-button"
            >
              Generate
            </Button>
            <Button
              variant="secondary"
              leftIcon={<Download size={15} />}
              onClick={() => setImportOpen(true)}
              data-testid="import-key-button"
            >
              Import
            </Button>
          </>
        }
      />

      <div className="page__body">
        {keys.length === 0 ? (
          <Card>
            <EmptyState
              icon={<KeyRound size={32} />}
              title="No keys yet"
              body="Generate a new SSH key pair, or import an existing private key."
              action={
                <Button
                  variant="primary"
                  leftIcon={<Plus size={15} />}
                  onClick={() => setGenerateOpen(true)}
                  data-testid="generate-key-button-empty"
                >
                  Generate key
                </Button>
              }
            />
          </Card>
        ) : (
          <div className="keys-grid">
            {keys.map((k) => (
              <KeyCard key={k.id} k={k} onInstall={() => setInstallKey(k)} />
            ))}
          </div>
        )}

        <div className="known-hosts-section" data-testid="known-hosts-section">
          <SectionHeader
            eyebrow="Trust"
            title="Known hosts"
            subtitle={`${knownHosts.length} trusted host key${knownHosts.length === 1 ? "" : "s"}`}
          />
          <KnownHostsTable hosts={knownHosts} />
        </div>
      </div>

      <GenerateKeyModal open={generateOpen} onClose={() => setGenerateOpen(false)} />
      <ImportKeyModal open={importOpen} onClose={() => setImportOpen(false)} />
      <InstallKeyModal
        keyMeta={installKey}
        servers={servers}
        onClose={() => setInstallKey(null)}
      />
    </Page>
  );
}

/* ------------------------------------------------------------------ */
/* Key card                                                            */
/* ------------------------------------------------------------------ */

function KeyCard({ k, onInstall }: { k: KeyMeta; onInstall: () => void }) {
  const pushToast = useUiStore((s) => s.pushToast);
  const requestConfirm = useUiStore((s) => s.requestConfirm);
  const [busy, setBusy] = useState(false);

  const handleDelete = async (): Promise<void> => {
    const ok = await requestConfirm({
      title: `Delete key “${k.name}”?`,
      message:
        "The private key is removed from Meridian's encrypted store. Servers using this key will no longer be able to authenticate with it.",
      confirmLabel: "Delete key",
      destructive: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await api.removeKey(k.id);
      pushToast({ kind: "success", title: "Key deleted", message: k.name });
    } catch (error) {
      const e = toMeridianError(error);
      pushToast({ kind: "error", title: "Couldn't delete key", message: e.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card className="key-card" data-testid={`key-card-${k.id}`}>
      <div className="key-card__head">
        <span className="key-card__icon" aria-hidden="true">
          <Fingerprint size={18} />
        </span>
        <div>
          <div className="key-card__name">{k.name}</div>
          <Badge tone="neutral">{k.algorithm}</Badge>
        </div>
        {k.hasPassphrase ? (
          <Badge tone="amber">Passphrase</Badge>
        ) : (
          <Badge tone="neutral">No passphrase</Badge>
        )}
      </div>
      <div className="key-card__fingerprint mono">{k.fingerprint}</div>
      {k.comment && <div className="key-card__comment muted small">{k.comment}</div>}
      <div className="key-card__pub mono">{truncate(k.publicKey, 64)}</div>
      <div className="key-card__actions">
        <CopyButton text={k.publicKey} label="Copy public key" variant="secondary" />
        <Button
          variant="secondary"
          size="sm"
          leftIcon={<Upload size={13} />}
          onClick={onInstall}
          data-testid={`install-key-${k.id}`}
        >
          Install on server…
        </Button>
        <Button
          variant="ghost"
          size="sm"
          leftIcon={<Ban size={13} />}
          loading={busy}
          disabled={busy}
          onClick={() => void handleDelete()}
          data-testid={`delete-key-${k.id}`}
        >
          Delete
        </Button>
      </div>
      <div className="key-card__foot muted small">
        Created {formatDateTime(k.createdAt)}
      </div>
    </Card>
  );
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max)}…`;
}

/** Focus the first field (in display order) that has an error. */
function focusFirstInvalidField(
  errors: Partial<Record<string, string>>,
  order: readonly string[],
  testids: Record<string, string>,
  selectFields: ReadonlySet<string>,
): void {
  const field = order.find((f) => errors[f]);
  if (!field) return;
  const root = document.querySelector<HTMLElement>(
    `[data-testid="${testids[field] ?? ""}"]`,
  );
  if (!root) return;
  const target = selectFields.has(field)
    ? (root.querySelector<HTMLElement>("button") ?? root)
    : root;
  target.focus();
}

/* ------------------------------------------------------------------ */
/* Generate key modal                                                  */
/* ------------------------------------------------------------------ */

function GenerateKeyModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const pushToast = useUiStore((s) => s.pushToast);
  const [name, setName] = useState("");
  const [algorithm, setAlgorithm] = useState<"ed25519" | "rsa-2048" | "rsa-4096">(
    "ed25519",
  );
  const [comment, setComment] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const reset = (): void => {
    setName("");
    setAlgorithm("ed25519");
    setComment("");
    setPassphrase("");
    setConfirm("");
    setAttempted(false);
    setTouched({});
    setFormError(null);
  };

  const validate = (): {
    nextErrors: Partial<Record<string, string>>;
    parsed: ReturnType<typeof keyGenerateSchema.safeParse>;
  } => {
    const nextErrors: Partial<Record<string, string>> = {};
    const parsed = keyGenerateSchema.safeParse({
      name: name.trim(),
      algorithm,
      ...(comment.trim() ? { comment: comment.trim() } : {}),
      ...(passphrase ? { passphrase } : {}),
    });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const field = String(issue.path[0] ?? "name");
        if (!nextErrors[field]) nextErrors[field] = issue.message;
      }
    }
    if (passphrase !== confirm) {
      nextErrors.confirm = "Passphrases do not match";
    }
    return { nextErrors, parsed };
  };
  const { nextErrors: errors, parsed } = validate();
  const err = (field: string): string | null =>
    attempted || touched[field] ? (errors[field] ?? null) : null;
  const focusFirstInvalid = (nextErrors: Partial<Record<string, string>>): void =>
    focusFirstInvalidField(
      nextErrors,
      ["name", "algorithm", "comment", "passphrase", "confirm"],
      {
        name: "key-generate-name",
        algorithm: "key-generate-algorithm",
        comment: "key-generate-comment",
        passphrase: "key-generate-passphrase",
        confirm: "key-generate-passphrase-confirm",
      },
      new Set(["algorithm"]),
    );

  const handleSubmit = async (): Promise<void> => {
    if (Object.keys(errors).length > 0 || !parsed.success) {
      setAttempted(true);
      focusFirstInvalid(errors);
      return;
    }

    setBusy(true);
    setFormError(null);
    try {
      const created = await api.generateKey(parsed.data);
      pushToast({ kind: "success", title: "Key generated", message: created.name });
      reset();
      onClose();
    } catch (error) {
      const e = toMeridianError(error);
      setFormError(e.message);
      pushToast({ kind: "error", title: "Couldn't generate key", message: e.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => {
        reset();
        onClose();
      }}
      title="Generate SSH key"
      width={520}
      footer={
        <>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => {
              reset();
              onClose();
            }}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={busy}
            onClick={() => void handleSubmit()}
            data-testid="key-generate-submit"
          >
            Generate key
          </Button>
        </>
      }
    >
      <div
        className="form-stack"
        data-testid="generate-key-form"
        onBlur={(e) => {
          const holder = (e.target as HTMLElement).closest<HTMLElement>(
            "[data-testid]",
          );
          const byTestid: Record<string, string> = {
            "key-generate-name": "name",
            "key-generate-algorithm": "algorithm",
            "key-generate-comment": "comment",
            "key-generate-passphrase": "passphrase",
            "key-generate-passphrase-confirm": "confirm",
          };
          const field = holder ? byTestid[holder.dataset.testid ?? ""] : undefined;
          if (field) setTouched((prev) => ({ ...prev, [field]: true }));
        }}
      >
        {formError && (
          <p className="form-error" role="alert">
            {formError}
          </p>
        )}
        <Field label="Name" required error={err("name")}>
          {(p) => (
            <Input
              {...p}
              data-testid="key-generate-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="deploy-ed25519"
              autoComplete="off"
            />
          )}
        </Field>
        <div data-testid="key-generate-algorithm">
          <Field label="Algorithm" error={err("algorithm")}>
            {(p) => (
              <Select
                {...p}
                label="Algorithm"
                hideLabel
                value={algorithm}
                onChange={(v) => setAlgorithm(v as "ed25519" | "rsa-2048" | "rsa-4096")}
                options={[
                  { value: "ed25519", label: "Ed25519" },
                  { value: "rsa-2048", label: "RSA 2048" },
                  { value: "rsa-4096", label: "RSA 4096" },
                ]}
              />
            )}
          </Field>
        </div>
        <Field label="Comment" error={err("comment")} help="Optional.">
          {(p) => (
            <Input
              {...p}
              data-testid="key-generate-comment"
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder="Optional comment"
              autoComplete="off"
            />
          )}
        </Field>
        <Field
          label="Passphrase"
          error={err("passphrase")}
          help="Optional. Leave blank for no passphrase."
        >
          {(p) => (
            <Input
              {...p}
              data-testid="key-generate-passphrase"
              type="password"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              autoComplete="new-password"
            />
          )}
        </Field>
        <Field label="Confirm passphrase" error={err("confirm")}>
          {(p) => (
            <Input
              {...p}
              data-testid="key-generate-passphrase-confirm"
              type="password"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              autoComplete="new-password"
            />
          )}
        </Field>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Import key modal                                                    */
/* ------------------------------------------------------------------ */

function ImportKeyModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const pushToast = useUiStore((s) => s.pushToast);
  const [name, setName] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [passphrase, setPassphrase] = useState("");
  const [comment, setComment] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [readingFile, setReadingFile] = useState(false);

  const reset = (): void => {
    setName("");
    setPrivateKey("");
    setPassphrase("");
    setComment("");
    setAttempted(false);
    setTouched({});
    setFormError(null);
  };

  const handleFile = async (file: File | undefined): Promise<void> => {
    if (!file) return;
    setReadingFile(true);
    try {
      const text = await file.text();
      setPrivateKey(text);
      if (!name.trim()) {
        setName(file.name.replace(/\.[^.]+$/, ""));
      }
    } catch {
      setFormError("Couldn't read that file.");
    } finally {
      setReadingFile(false);
    }
  };

  const validate = (): {
    nextErrors: Partial<Record<string, string>>;
    parsed: ReturnType<typeof keyImportSchema.safeParse>;
  } => {
    const nextErrors: Partial<Record<string, string>> = {};
    const parsed = keyImportSchema.safeParse({
      name: name.trim(),
      privateKey,
      ...(passphrase ? { passphrase } : {}),
      ...(comment.trim() ? { comment: comment.trim() } : {}),
    });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const field = String(issue.path[0] ?? "name");
        if (!nextErrors[field]) nextErrors[field] = issue.message;
      }
    } else if (!privateKey.trim()) {
      nextErrors.privateKey = "Private key is required";
    }
    return { nextErrors, parsed };
  };
  const { nextErrors: errors, parsed } = validate();
  const err = (field: string): string | null =>
    attempted || touched[field] ? (errors[field] ?? null) : null;

  const handleSubmit = async (): Promise<void> => {
    if (Object.keys(errors).length > 0 || !parsed.success) {
      setAttempted(true);
      focusFirstInvalidField(
        errors,
        ["name", "privateKey", "passphrase", "comment"],
        {
          name: "key-import-name",
          privateKey: "key-import-private-key",
          passphrase: "key-import-passphrase",
          comment: "key-import-comment",
        },
        new Set(),
      );
      return;
    }

    setBusy(true);
    setFormError(null);
    try {
      const imported = await api.importKey(parsed.data);
      pushToast({ kind: "success", title: "Key imported", message: imported.name });
      reset();
      onClose();
    } catch (error) {
      const e = toMeridianError(error);
      setFormError(e.message);
      pushToast({ kind: "error", title: "Couldn't import key", message: e.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => {
        reset();
        onClose();
      }}
      title="Import SSH key"
      width={560}
      footer={
        <>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => {
              reset();
              onClose();
            }}
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={busy || readingFile}
            onClick={() => void handleSubmit()}
            data-testid="key-import-submit"
          >
            Import key
          </Button>
        </>
      }
    >
      <div
        className="form-stack"
        data-testid="import-key-form"
        onBlur={(e) => {
          const holder = (e.target as HTMLElement).closest<HTMLElement>(
            "[data-testid]",
          );
          const byTestid: Record<string, string> = {
            "key-import-name": "name",
            "key-import-private-key": "privateKey",
            "key-import-file": "privateKey",
            "key-import-passphrase": "passphrase",
            "key-import-comment": "comment",
          };
          const field = holder ? byTestid[holder.dataset.testid ?? ""] : undefined;
          if (field) setTouched((prev) => ({ ...prev, [field]: true }));
        }}
      >
        {formError && (
          <p className="form-error" role="alert">
            {formError}
          </p>
        )}
        <Field label="Name" required error={err("name")}>
          {(p) => (
            <Input
              {...p}
              data-testid="key-import-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="existing-key"
              autoComplete="off"
            />
          )}
        </Field>
        <Field
          label="Private key"
          required
          error={err("privateKey")}
          help="Paste the private key, or load it from a file. Accepted formats: OpenSSH, PEM, PKCS#8, and PuTTY .ppk. It is encrypted and never shown again."
        >
          {(p) => (
            <Textarea
              {...p}
              data-testid="key-import-private-key"
              mono
              rows={8}
              value={privateKey}
              onChange={(e) => setPrivateKey(e.target.value)}
              placeholder={"-----BEGIN OPENSSH PRIVATE KEY-----\n…"}
              autoComplete="off"
              spellCheck={false}
            />
          )}
        </Field>
        <Field label="Load private key from file">
          {(p) => (
            <Input
              {...p}
              type="file"
              data-testid="key-import-file"
              disabled={readingFile}
              onChange={(e) => void handleFile(e.target.files?.[0])}
            />
          )}
        </Field>
        <Field
          label="Passphrase"
          error={err("passphrase")}
          help="Only if this key is passphrase-protected."
        >
          {(p) => (
            <Input
              {...p}
              data-testid="key-import-passphrase"
              type="password"
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              autoComplete="new-password"
            />
          )}
        </Field>
        <Field label="Comment" error={err("comment")} help="Optional.">
          {(p) => (
            <Input
              {...p}
              data-testid="key-import-comment"
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder="Optional comment"
              autoComplete="off"
            />
          )}
        </Field>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Install key modal                                                   */
/* ------------------------------------------------------------------ */

type InstallServer = {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
};

function InstallKeyModal({
  keyMeta,
  servers,
  onClose,
}: {
  keyMeta: KeyMeta | null;
  servers: InstallServer[];
  onClose: () => void;
}) {
  const pushToast = useUiStore((s) => s.pushToast);
  const [serverId, setServerId] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const close = (): void => {
    setServerId("");
    setResult(null);
    setError(null);
    onClose();
  };

  const handleInstall = async (): Promise<void> => {
    if (!keyMeta || !serverId) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      const res = await api.installKey(keyMeta.id, serverId);
      const message = res.alreadyPresent
        ? `This key was already present in ${res.path}.`
        : `Installed to ${res.path}.`;
      setResult(message);
      pushToast({ kind: "success", title: "Key installed", message });
    } catch (err) {
      const e = toMeridianError(err);
      setError(e.message);
      pushToast({ kind: "error", title: "Couldn't install key", message: e.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={keyMeta !== null}
      onClose={close}
      title={keyMeta ? `Install “${keyMeta.name}” on server` : "Install key"}
      width={520}
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={close}>
            Close
          </Button>
          <Button
            variant="primary"
            loading={busy}
            disabled={busy || !serverId || !keyMeta}
            onClick={() => void handleInstall()}
            data-testid="install-confirm-button"
          >
            Install key
          </Button>
        </>
      }
    >
      <div className="form-stack" data-testid="install-key-form">
        <p className="muted small">
          Adds this key’s public key to the server’s authorized_keys file over SSH.
        </p>
        {servers.length === 0 ? (
          <p className="form-error" role="alert">
            Add a server first, then install this key on it.
          </p>
        ) : (
          <div data-testid="install-server-select">
            <Field label="Server" required>
              {(p) => (
                <Select
                  {...p}
                  label="Server"
                  hideLabel
                  value={serverId}
                  onChange={setServerId}
                  placeholder="Select a server…"
                  options={[
                    { value: "", label: "Select a server…" },
                    ...servers.map((s) => ({
                      value: s.id,
                      label: s.name,
                      description: `${s.username}@${s.host}:${s.port}`,
                    })),
                  ]}
                />
              )}
            </Field>
          </div>
        )}
        {result && (
          <p className="form-success" role="status" data-testid="install-result">
            {result}
          </p>
        )}
        {error && (
          <p className="form-error" role="alert" data-testid="install-error">
            {error}
          </p>
        )}
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Known hosts                                                         */
/* ------------------------------------------------------------------ */

function KnownHostsTable({ hosts }: { hosts: KnownHostSnapshot[] }) {
  const pushToast = useUiStore((s) => s.pushToast);
  const requestConfirm = useUiStore((s) => s.requestConfirm);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const handleRemove = async (host: KnownHostSnapshot): Promise<void> => {
    const ok = await requestConfirm({
      title: `Remove known host ${host.host}:${host.port}?`,
      message: `The saved ${host.keyType} key for this host will be removed. You’ll be asked to trust it again on the next connection.`,
      confirmLabel: "Remove known host",
      destructive: true,
    });
    if (!ok) return;
    const k = `${host.host}:${host.port}:${host.keyType}`;
    setBusyKey(k);
    try {
      await api.removeHostKey(host.host, host.port, host.keyType);
      pushToast({
        kind: "success",
        title: "Known host removed",
        message: `${host.host}:${host.port}`,
      });
    } catch (error) {
      const e = toMeridianError(error);
      pushToast({
        kind: "error",
        title: "Couldn't remove known host",
        message: e.message,
      });
    } finally {
      setBusyKey(null);
    }
  };

  const columns: Column<KnownHostSnapshot>[] = [
    {
      key: "host",
      header: "Host",
      render: (h) => (
        <span className="mono">
          {h.host}:{h.port}
        </span>
      ),
    },
    { key: "type", header: "Key type", render: (h) => h.keyType },
    {
      key: "fingerprint",
      header: "Fingerprint",
      render: (h) => <span className="mono small">{h.fingerprint}</span>,
    },
    {
      key: "added",
      header: "Added",
      render: (h) => formatDateTime(h.addedAt),
    },
    {
      key: "actions",
      header: "",
      width: "120px",
      render: (h) => {
        const k = `${h.host}:${h.port}:${h.keyType}`;
        return (
          <Button
            variant="ghost"
            size="sm"
            loading={busyKey === k}
            disabled={busyKey === k}
            onClick={() => void handleRemove(h)}
            data-testid={`remove-known-host-${h.host}-${h.port}`}
          >
            Remove
          </Button>
        );
      },
    },
  ];

  if (hosts.length === 0) {
    return (
      <Card>
        <EmptyState
          compact
          icon={<Fingerprint size={24} />}
          title="No known hosts"
          body="Host keys you trust when connecting to a server will appear here."
        />
      </Card>
    );
  }

  return (
    <Card padded={false}>
      <DataTable
        columns={columns}
        rows={hosts}
        rowKey={(h) => `${h.host}:${h.port}:${h.keyType}`}
        caption="Known hosts"
      />
    </Card>
  );
}
