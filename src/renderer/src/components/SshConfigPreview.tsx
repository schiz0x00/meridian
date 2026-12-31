import type { SshIgnored, SshLinkRow } from "../lib/ssh-config";
import { Badge } from "./ui/Badge";
import { Checkbox } from "./ui/Checkbox";
import { DataTable, type Column } from "./ui/DataTable";

export interface SshConfigPreviewProps {
  rows: SshLinkRow[];
  ignored: SshIgnored[];
  /** Aliases the user unticked. */
  unticked: ReadonlySet<string>;
  onTick: (alias: string, ticked: boolean) => void;
}

/** What Batch add read from a pasted OpenSSH config, and what it did not. */
export function SshConfigPreview({
  rows,
  ignored,
  unticked,
  onTick,
}: SshConfigPreviewProps) {
  const columns: Column<SshLinkRow>[] = [
    {
      key: "add",
      header: "Add",
      render: (r) => (
        <Checkbox
          checked={r.selectable && !unticked.has(r.host.alias)}
          disabled={!r.selectable}
          onChange={(ticked) => onTick(r.host.alias, ticked)}
          label={<span className="sr-only">Add {r.host.alias}</span>}
        />
      ),
    },
    {
      key: "line",
      header: "Line",
      numeric: true,
      render: (r) => <span className="mono">{r.host.line}</span>,
    },
    { key: "name", header: "Name", render: (r) => r.host.alias },
    {
      key: "user",
      header: "User",
      render: (r) => <span className="mono">{r.username || "—"}</span>,
    },
    {
      key: "host",
      header: "Host",
      render: (r) => (
        <span className="mono net-batch-wrap">
          {r.host.hostName}
          {r.host.errors.some((e) => e.field === "port") ? "" : `:${r.host.port}`}
        </span>
      ),
    },
    {
      key: "jump",
      header: "Jump host",
      render: (r) => (r.jump ? `via ${r.jump.name}` : "—"),
    },
    {
      key: "identity",
      header: "Identity file",
      render: (r) => (
        <span className="mono net-batch-wrap">
          {r.host.identityFiles.join(", ") || "—"}
        </span>
      ),
    },
    {
      key: "status",
      header: "Status",
      render: (r) =>
        r.status === "ok" ? (
          <Badge tone="mint" dot>
            OK
          </Badge>
        ) : (
          <span className="net-line-error" role="alert">
            {r.reason}
          </span>
        ),
    },
  ];

  return (
    <>
      {ignored.length > 0 && (
        <div className="small" data-testid="batch-add-ignored">
          <p>
            Match and Include are not read. Settings in them, including jump hosts, were
            not applied, so check the user, port and route of each host.
          </p>
          <ul className="muted">
            {ignored.map((i) => (
              <li key={i.line}>
                Line {i.line}: <span className="mono net-batch-wrap">{i.text}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {rows.length > 0 && (
        <div className="net-batch-preview" data-testid="batch-add-preview">
          <DataTable
            columns={columns}
            rows={rows}
            rowKey={(r) => String(r.position)}
            caption="Batch add preview"
          />
        </div>
      )}
    </>
  );
}
