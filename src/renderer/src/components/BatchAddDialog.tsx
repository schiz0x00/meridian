import { useMemo, useState } from "react";
import { Check, TriangleAlert } from "lucide-react";
import type { KeyMeta } from "@shared/types";
import { api, toMeridianError } from "../api/client";
import {
  batchLineToServerInput,
  parseBatchAddLines,
  type BatchLine,
} from "../lib/networking";
import { useUiStore } from "../state/ui";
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
  /** Prefilled textarea content (e.g. from Discovery "Add selected"). */
  initialText?: string;
}

interface LineResult {
  lineNumber: number;
  ok: boolean;
  message: string;
}

export function BatchAddDialog({
  open,
  onClose,
  keys,
  initialText,
}: BatchAddDialogProps) {
  const pushToast = useUiStore((s) => s.pushToast);
  const [text, setText] = useState(initialText ?? "");
  const [authType, setAuthType] = useState<"password" | "key">("password");
  const [password, setPassword] = useState("");
  const [keyId, setKeyId] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [creating, setCreating] = useState(false);
  const [results, setResults] = useState<LineResult[] | null>(null);

  const lines = useMemo(() => parseBatchAddLines(text), [text]);
  const validLines = lines.filter((l) => l.ok);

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
      render: (l) =>
        l.ok ? (
          <Badge tone="mint" dot>
            OK
          </Badge>
        ) : (
          <span className="net-line-error" role="alert">
            {l.errors.join("; ")}
          </span>
        ),
    },
  ];

  const handleCreate = async (): Promise<void> => {
    setAttempted(true);
    if (validLines.length === 0 || authError) return;
    setCreating(true);
    setResults(null);
    const out: LineResult[] = [];
    for (const line of validLines) {
      try {
        const created = await api.createServer(
          batchLineToServerInput(line, {
            authType,
            keyId: authType === "key" ? keyId : undefined,
            password: authType === "password" ? password : undefined,
          }),
        );
        out.push({ lineNumber: line.lineNumber, ok: true, message: created.name });
      } catch (error) {
        out.push({
          lineNumber: line.lineNumber,
          ok: false,
          message: toMeridianError(error).message,
        });
      }
    }
    setResults(out);
    setCreating(false);
    const okCount = out.filter((r) => r.ok).length;
    pushToast({
      kind:
        okCount === out.length
          ? "success"
          : out.length > 0 && okCount === 0
            ? "error"
            : "warning",
      title: `Batch add: ${okCount}/${out.length} servers created`,
    });
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Batch add servers"
      width={720}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={creating}>
            {results ? "Done" : "Cancel"}
          </Button>
          <Button
            variant="primary"
            onClick={() => void handleCreate()}
            loading={creating}
            disabled={creating || lines.length === 0}
            data-testid="batch-add-submit"
          >
            Add {validLines.length > 0 ? `${validLines.length} ` : ""}server
            {validLines.length === 1 ? "" : "s"}
          </Button>
        </>
      }
    >
      <div className="form-stack" data-testid="batch-add-dialog">
        <Field
          label="Servers — one per line"
          help="Format: name,user,host,port — port optional (default 22). Spaces around fields are OK."
        >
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
              placeholder={"web-1,deploy,192.168.1.10,22\ndb-1,admin,192.168.1.11"}
            />
          )}
        </Field>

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

        {attempted && validLines.length === 0 && lines.length > 0 && (
          <p className="form-error" role="alert" data-testid="batch-add-no-valid">
            No valid lines to add — fix the errors above.
          </p>
        )}

        {results && (
          <div data-testid="batch-add-results" aria-live="polite">
            {results.map((r) => (
              <p key={r.lineNumber} data-testid={`batch-result-${r.lineNumber}`}>
                {r.ok ? (
                  <>
                    <Check size={13} aria-hidden="true" /> Line {r.lineNumber}: added{" "}
                    {r.message}
                  </>
                ) : (
                  <>
                    <TriangleAlert size={13} aria-hidden="true" /> Line {r.lineNumber}:{" "}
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
