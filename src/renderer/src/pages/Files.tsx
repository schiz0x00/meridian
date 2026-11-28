import { FolderOpen, Upload } from "lucide-react";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { EmptyState } from "../components/ui/EmptyState";
import { Tooltip } from "../components/ui/Tooltip";
import { ServerSelector } from "./ServerSelector";
import { useAppStore } from "../state/app";
import { useUiStore } from "../state/ui";

export function Files({ serverId }: { serverId?: string }) {
  const snapshot = useAppStore((s) => s.snapshot);
  const navigate = useUiStore((s) => s.navigate);
  const servers = snapshot?.servers ?? [];
  const selected = serverId ?? null;

  const onSelect = (id: string): void => {
    navigate({ name: "files", serverId: id });
  };

  return (
    <Page transitionKey="files">
      <PageHeader
        eyebrow="Operate"
        title="Files"
        subtitle="SFTP browser. No session connected."
      />
      <div className="page__body">
        <div className="split-layout">
          <ServerSelector
            servers={servers}
            selectedId={selected}
            onSelect={onSelect}
            label="Server"
          />
          <Card className="feature-panel">
            <EmptyState
              icon={<FolderOpen size={36} />}
              title={
                selected
                  ? "No directory listing yet"
                  : "Choose a server to browse files"
              }
              body={
                selected
                  ? "Remote file listing, preview, upload and download will appear here once SFTP is wired in the next slice."
                  : "Pick a server on the left. SFTP file browsing is wired in the next slice."
              }
              action={
                <Tooltip
                  content="SFTP file operations are wired in the next slice"
                  side="top"
                >
                  <span>
                    <Button variant="primary" disabled leftIcon={<Upload size={15} />}>
                      Connect
                    </Button>
                  </span>
                </Tooltip>
              }
            />
          </Card>
        </div>
      </div>
    </Page>
  );
}
