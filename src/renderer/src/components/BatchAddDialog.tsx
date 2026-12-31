import { useMemo, useState } from "react";
import { Check, TriangleAlert } from "lucide-react";
import type { ServersCreateManyInput } from "@shared/schemas";
import type { Group, KeyMeta, ServerSnapshot } from "@shared/types";
import { api, toMeridianError } from "../api/client";
import {
  BATCH_ADD_MAX_LINES,
  batchDuplicateLines,
  parseBatchAddLines,
  type BatchLine,
} from "../lib/networking";
import { parseTags } from "../lib/server-form";
import { linkSshHosts, parseSshConfig } from "../lib/ssh-config";
import { useUiStore } from "../state/ui";
import { SshConfigPreview } from "./SshConfigPreview";
import { Badge } from "./ui/Badge";
import { Button } from "./ui/Button";
import { DataTable, type Column } from "./ui/DataTable";
import { Field } from "./ui/Field";
import { Input } from "./ui/Input";
import { Modal } from "./ui/Modal";
import { Select } from "./ui/Select";
import { Textarea } from "./ui/Textarea";

export interface BatchAddDialogProps {
  open: boolean;
  onClose: () => void;
  keys: KeyMeta[];
  groups?: Group[];
  servers?: ServerSnapshot[];
  /** Prefilled textarea content (e.g. from Discovery "Add selected"). */
  initialText?: string;
}

interface LineResult {
  lineNumber: number;
  /** "Line N" for the list format, the host alias for a config. */
  label: string;
  ok: boolean;
  message: string;
}

type Format = "list" | "ssh";

const FORMATS: Record<Format, { label: string; help: string; placeholder: string }> = {
  list: {
    label: "Servers — one per line",
    help: "Format: name,user,host,port — port optional (default 22). Blank lines and lines starting with # are ignored. Spaces around fields are OK.",
    placeholder: "web-1,deploy,192.168.1.10,22\ndb-1,admin,192.168.1.11",
  },
  ssh: {
    label: "OpenSSH config",
    help: "Paste the contents of an SSH config file. Each Host name without wildcards becomes a server. HostName, User, Port and a single ProxyJump are applied.",
    placeholder:
      "Host bastion\n  HostName 203.0.113.10\n  User deploy\n\nHost web-1\n  HostName 10.0.0.5\n  ProxyJump bastion",
  },
};

export function BatchAddDialog({
  open,
  onClose,
  keys,
  groups = [],
  servers = [],
  initialText,
}: BatchAddDialogProps) {
  const pushToast = useUiStore((s) => s.pushToast);
  const [text, setText] = useState(initialText ?? "");
  const [authType, setAuthType] = useState<"password" | "key">("password");
  const [password, setPassword] = useState("");
  const [keyId, setKeyId] = useState("");
  const [groupId, setGroupId] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [results, setResults] = useState<LineResult[] | null>(null);

  const [format, setFormat] = useState<Format>("list");
  const [defaultUser, setDefaultUser] = useState("");
  // Unticked rather than ticked aliases, so editing the text keeps the choice.
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());

  const lines = useMemo(
    () => (format === "list" ? parseBatchAddLines(text) : []),
    [format, text],
  );
  const duplicates = useMemo(
    () => batchDuplicateLines(lines, servers),
    [lines, servers],
  );
  const config = useMemo(
    () => (format === "ssh" ? parseSshConfig(text) : null),
    [format, text],
  );
  const sshRows = useMemo(
    () =>
      config
        ? linkSshHosts(config, {
            defaultUser,
            ticked: new Set(
              config.hosts.map((h) => h.alias).filter((a) => !unticked.has(a)),
            ),
            existing: servers,
          })
        : [],
    [config, defaultUser, unticked, servers],
  );

  /** The rows that would be sent, with the name each result is shown under. */
  const pending: { label: string; row: ServersCreateManyInput["lines"][number] }[] =
    format === "list"
      ? lines
          .filter((l) => l.ok && !duplicates.has(l.lineNumber))
          .map((l) => ({
            label: `Line ${l.lineNumber}`,
            row: {
              line: l.lineNumber,
              name: l.name,
              username: l.username,
              host: l.host,
              port: l.port,
            },
          }))
      : sshRows
          .filter((r) => r.status === "ok" && !unticked.has(r.host.alias))
          .map((r) => ({
            label: r.host.alias,
            row: {
              line: r.position,
              name: r.host.alias,
              username: r.username,
              host: r.host.hostName,
              port: r.host.port,
              ...(r.jump?.serverId !== undefined
                ? { jump: { serverId: r.jump.serverId } }
                : r.jump?.line !== undefined
                  ? { jump: { line: r.jump.line } }
                  : {}),
            },
          }));
  const found = format === "list" ? lines.length : sshRows.length;
  const overLimit = found > BATCH_ADD_MAX_LINES;

  const authError =
    attempted && authType === "password" && !password
      ? "Password is required for password authentication"
      : attempted && authType === "key" && !keyId
        ? "Select a key for key authentication"
        : null;

  const columns: Column<BatchLine>[] = [
    {
      key: "line",
      header: "Line",
      numeric: true,
      render: (l) => <span className="mono">{l.lineNumber}</span>,
    },
    {
      key: "name",
      header: "Name",
      render: (l) => l.name || "—",
    },
    {
      key: "user",
      header: "User",
      render: (l) => <span className="mono">{l.username || "—"}</span>,
    },
    {
      key: "host",
      header: "Host",
      render: (l) => (
        <span className="mono">
          {l.host}:{l.port}
        </span>
      ),
    },
    {
      key: "status",
      header: "Status",
      render: (l) => {
        const dupe = duplicates.get(l.lineNumber);
        if (dupe) {
          return (
            <span className="net-line-error" role="alert">
              {dupe}
            </span>
          );
        }
        return l.ok ? (
          <Badge tone="mint" dot>
            OK
          </Badge>
        ) : (
          <span className="net-line-error" role="alert">
            {l.errors.join("; ")}
          </span>
        );
      },
    },
  ];

  const handleCreate = async (): Promise<void> => {
    setAttempted(true);
    setCreateError(null);
    if (pending.length === 0 || authError || overLimit) return;
    setCreating(true);
    setResults(null);
    try {
      const result = await api.createManyServers({
        lines: pending.map((p) => p.row),
        authType,
        ...(authType === "key" ? { keyId } : {}),
        ...(authType === "password" ? { password } : {}),
        groupIds: groupId ? [groupId] : [],
        tags: parseTags(tagsText),
      });
      const out: LineResult[] = [
        ...result.created.map((s) => {
          const sent = pending.find(
            ({ row }) =>
              row.name === s.name && row.username === s.username && row.host === s.host,
          );
          return {
            lineNumber: sent?.row.line ?? 0,
            label: sent?.label ?? "",
            ok: true,
            message: s.name,
          };
        }),
        ...result.skipped.map((s) => ({
          lineNumber: s.line,
          label: pending.find((p) => p.row.line === s.line)?.label ?? `Line ${s.line}`,
          ok: false,
          message: s.reason,
        })),
      ]
        .filter((r) => r.lineNumber > 0)
        .sort((a, b) => a.lineNumber - b.lineNumber);
      setResults(out);
      const okCount = result.created.length;
      pushToast({
        kind:
          result.skipped.length === 0 && okCount > 0
            ? "success"
            : okCount === 0
              ? "error"
              : "warning",
        title: `Batch add: ${okCount} server${okCount === 1 ? "" : "s"} created`,
        message:
          result.skipped.length > 0
            ? `${result.skipped.length} ${format === "list" ? "line" : "host"}(s) skipped`
            : undefined,
      });
    } catch (error) {
      setCreateError(toMeridianError(error).message);
    } finally {
      setCreating(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Batch add servers"
      width={format === "list" ? 720 : 920}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={creating}>
            {results ? "Done" : "Cancel"}
          </Button>
          <Button
            variant="primary"
            onClick={() => void handleCreate()}
            loading={creating}
            disabled={creating || found === 0 || overLimit}
            data-testid="batch-add-submit"
          >
            Add {pending.length > 0 ? `${pending.length} ` : ""}server
            {pending.length === 1 ? "" : "s"}
          </Button>
        </>
      }
    >
      <div className="form-stack" data-testid="batch-add-dialog">
        <div data-testid="batch-add-format">
          <Field label="Format">
            {(p) => (
              <Select
                {...p}
                label="Format"
                hideLabel
                value={format}
                onChange={(v) => {
                  setFormat(v as Format);
                  setResults(null);
                }}
                options={[
                  { value: "list", label: "name,user,host,port lines" },
                  { value: "ssh", label: "OpenSSH config" },
                ]}
              />
            )}
          </Field>
        </div>

        <Field label={FORMATS[format].label} help={FORMATS[format].help}>
          {(p) => (
            <Textarea
              {...p}
              data-testid="batch-add-text"
              mono
              rows={6}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setResults(null);
              }}
              placeholder={FORMATS[format].placeholder}
            />
          )}
        </Field>

        {format === "ssh" && (
          <Field label="Default user" help="Used for hosts without a User.">
            {(p) => (
              <Input
                {...p}
                data-testid="batch-add-default-user"
                value={defaultUser}
                onChange={(e) => {
                  setDefaultUser(e.target.value);
                  setResults(null);
                }}
                autoComplete="off"
              />
            )}
          </Field>
        )}

        {overLimit && (
          <p className="form-error" role="alert" data-testid="batch-add-too-many">
            Too many servers — add at most {BATCH_ADD_MAX_LINES}{" "}
            {format === "list" ? "lines" : "hosts"} at a time ({found}{" "}
            {format === "list" ? "entered" : "found"}).
          </p>
        )}

        <div data-testid="batch-add-auth-type">
          <Field label="Authentication" error={authError}>
            {(p) => (
              <Select
                {...p}
                label="Authentication"
                hideLabel
                value={authType}
                onChange={(v) => setAuthType(v as "password" | "key")}
                options={[
                  { value: "password", label: "Password" },
                  { value: "key", label: "Key" },
                ]}
              />
            )}
          </Field>
        </div>

        {authType === "password" ? (
          <Field
            label="Password"
            required
            error={authError}
            help="Applied to every server created from this dialog."
          >
            {(p) => (
              <Input
                {...p}
                data-testid="batch-add-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="new-password"
              />
            )}
          </Field>
        ) : (
          <div data-testid="batch-add-key-select">
            <Field
              label="Key"
              required
              error={authError}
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
                  value={keyId}
                  onChange={setKeyId}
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
        )}

        {format === "ssh" && (
          <p className="muted small" data-testid="batch-add-credential-note">
            Key files named in the config are never opened. One password or stored key
            applies to all ticked hosts, so add hosts with different keys in separate
            passes.
          </p>
        )}

        <div className="form-grid-2">
          <div data-testid="batch-add-group">
            <Field label="Group (optional)">
              {(p) => (
                <Select
                  {...p}
                  label="Group"
                  hideLabel
                  value={groupId}
                  onChange={setGroupId}
                  options={[
                    { value: "", label: "No group" },
                    ...groups.map((g) => ({ value: g.id, label: g.name })),
                  ]}
                />
              )}
            </Field>
          </div>
          <Field label="Tags (optional)" help="Comma separated.">
            {(p) => (
              <Input
                {...p}
                data-testid="batch-add-tags"
                value={tagsText}
                onChange={(e) => setTagsText(e.target.value)}
                placeholder="web, production"
                autoComplete="off"
              />
            )}
          </Field>
        </div>

        <p className="muted small">
          Host keys are not trusted in bulk — each new server shows “host key not
          verified” until it is tested.
        </p>

        {createError && (
          <p className="form-error" role="alert" data-testid="batch-add-error">
            {createError}
          </p>
        )}

        {lines.length > 0 && (
          <div className="net-batch-preview" data-testid="batch-add-preview">
            <DataTable
              columns={columns}
              rows={lines}
              rowKey={(l) => String(l.lineNumber)}
              caption="Batch add preview"
            />
          </div>
        )}

        {config && (
          <SshConfigPreview
            rows={sshRows}
            ignored={config.ignored}
            unticked={unticked}
            onTick={(alias, ticked) => {
              const next = new Set(unticked);
              if (ticked) next.delete(alias);
              else next.add(alias);
              setUnticked(next);
            }}
          />
        )}

        {attempted && pending.length === 0 && found > 0 && !overLimit && (
          <p className="form-error" role="alert" data-testid="batch-add-no-valid">
            {format === "list"
              ? "No valid lines to add — fix the errors above."
              : "No hosts to add — tick a host or fix the errors above."}
          </p>
        )}

        {results && (
          <div data-testid="batch-add-results" aria-live="polite">
            {results.map((r) => (
              <p key={r.lineNumber} data-testid={`batch-result-${r.lineNumber}`}>
                {r.ok ? (
                  <>
                    <Check size={13} aria-hidden="true" /> {r.label}: added {r.message}
                  </>
                ) : (
                  <>
                    <TriangleAlert size={13} aria-hidden="true" /> {r.label}:{" "}
                    {r.message}
                  </>
                )}
              </p>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
