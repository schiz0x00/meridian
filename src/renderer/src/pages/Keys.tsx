import { Ban, Download, Fingerprint, KeyRound, Plus } from "lucide-react";
import { formatDateTime } from "@shared/format";
import type { KeyMeta } from "@shared/types";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { Badge } from "../components/ui/Badge";
import { EmptyState } from "../components/ui/EmptyState";
import { CopyButton } from "../components/ui/CopyButton";
import { Tooltip } from "../components/ui/Tooltip";
import { useAppStore } from "../state/app";

export function Keys() {
  const snapshot = useAppStore((s) => s.snapshot);
  const keys = snapshot?.keys ?? [];

  return (
    <Page transitionKey="keys">
      <PageHeader
        eyebrow="Tools"
        title="Keys"
        subtitle={`${keys.length} SSH key${keys.length === 1 ? "" : "s"}`}
        actions={
          <>
            <Tooltip content="Key generation is wired in the next slice" side="bottom">
              <span>
                <Button variant="primary" leftIcon={<Plus size={15} />} disabled>
                  Generate
                </Button>
              </span>
            </Tooltip>
            <Tooltip content="Key import is wired in the next slice" side="bottom">
              <span>
                <Button variant="secondary" leftIcon={<Download size={15} />} disabled>
                  Import
                </Button>
              </span>
            </Tooltip>
          </>
        }
      />

      <div className="page__body">
        {keys.length === 0 ? (
          <Card>
            <EmptyState
              icon={<KeyRound size={32} />}
              title="No keys yet"
              body="Generate or import an SSH key. Key management IPC is wired in the next slice."
              action={
                <Tooltip content="Key generation is wired in the next slice" side="top">
                  <span>
                    <Button variant="primary" leftIcon={<Plus size={15} />} disabled>
                      Generate
                    </Button>
                  </span>
                </Tooltip>
              }
            />
          </Card>
        ) : (
          <div className="keys-grid">
            {keys.map((k) => (
              <KeyCard key={k.id} k={k} />
            ))}
          </div>
        )}
      </div>
    </Page>
  );
}

function KeyCard({ k }: { k: KeyMeta }) {
  return (
    <Card className="key-card">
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
        <Tooltip content="Key deletion IPC is wired in the next slice" side="top">
          <button type="button" className="btn btn--ghost btn--sm" disabled>
            <Ban size={13} /> Delete
          </button>
        </Tooltip>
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
