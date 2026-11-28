import { Activity, Cpu } from "lucide-react";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { EmptyState } from "../components/ui/EmptyState";
import { Tooltip } from "../components/ui/Tooltip";
import { ServerSelector } from "./ServerSelector";
import { useAppStore } from "../state/app";
import { useUiStore } from "../state/ui";

export function Processes({ serverId }: { serverId?: string }) {
  const snapshot = useAppStore((s) => s.snapshot);
  const navigate = useUiStore((s) => s.navigate);
  const servers = snapshot?.servers ?? [];
  const selected = serverId ?? null;

  const onSelect = (id: string): void => {
    navigate({ name: "processes", serverId: id });
  };

  return (
    <Page transitionKey="processes">
      <PageHeader
        eyebrow="Operate"
        title="Processes"
        subtitle="Top-style process table. No sample yet."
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
              icon={<Activity size={36} />}
              title={
                selected ? "No process sample" : "Choose a server to inspect processes"
              }
              body={
                selected
                  ? "A top-style table with CPU/memory, sortable columns and signal actions will appear once process IPC is wired in the next slice."
                  : "Pick a server on the left. Process inspection is wired in the next slice."
              }
              action={
                <Tooltip content="Process IPC is wired in the next slice" side="top">
                  <span>
                    <Button variant="primary" disabled leftIcon={<Cpu size={15} />}>
                      Refresh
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
