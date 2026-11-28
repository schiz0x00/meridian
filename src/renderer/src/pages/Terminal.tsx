import { Terminal as TerminalIcon } from "lucide-react";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { EmptyState } from "../components/ui/EmptyState";
import { Tooltip } from "../components/ui/Tooltip";
import { ServerSelector } from "./ServerSelector";
import { useAppStore } from "../state/app";
import { useUiStore } from "../state/ui";

export function Terminal({ serverId }: { serverId?: string }) {
  const snapshot = useAppStore((s) => s.snapshot);
  const navigate = useUiStore((s) => s.navigate);
  const pushRecentServer = useUiStore((s) => s.pushRecentServer);
  const servers = snapshot?.servers ?? [];

  const selected = serverId ?? null;

  const onSelect = (id: string): void => {
    pushRecentServer(id);
    navigate({ name: "terminal", serverId: id });
  };

  return (
    <Page transitionKey="terminal">
      <PageHeader
        eyebrow="Operate"
        title="Terminal"
        subtitle="SSH sessions. No active sessions."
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
              icon={<TerminalIcon size={36} />}
              title={
                selected
                  ? "Ready to open a session"
                  : "Choose a server to open a terminal"
              }
              body={
                selected
                  ? "SSH terminal sessions are wired in the next slice. Selecting a server is real; opening a session is not yet available."
                  : "Pick a server on the left. Terminal IPC is wired in the next slice."
              }
              action={
                <Tooltip
                  content="SSH terminal sessions are wired in the next slice"
                  side="top"
                >
                  <span>
                    <Button
                      variant="primary"
                      disabled
                      leftIcon={<TerminalIcon size={15} />}
                    >
                      Open session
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
