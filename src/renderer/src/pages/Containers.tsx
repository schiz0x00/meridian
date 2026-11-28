import { useState } from "react";
import { Container, Package } from "lucide-react";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { EmptyState } from "../components/ui/EmptyState";
import { Tooltip } from "../components/ui/Tooltip";
import { Tabs } from "../components/ui/Tabs";
import { ServerSelector } from "./ServerSelector";
import { useAppStore } from "../state/app";
import { useUiStore } from "../state/ui";

const CONTAINER_TABS = [
  { id: "containers", label: "Containers" },
  { id: "images", label: "Images" },
  { id: "volumes", label: "Volumes" },
  { id: "networks", label: "Networks" },
  { id: "system", label: "System" },
  { id: "templates", label: "Templates" },
];

export function Containers({ serverId }: { serverId?: string }) {
  const snapshot = useAppStore((s) => s.snapshot);
  const navigate = useUiStore((s) => s.navigate);
  const servers = snapshot?.servers ?? [];
  const [tab, setTab] = useState("containers");
  const selected = serverId ?? null;

  const onSelect = (id: string): void => {
    navigate({ name: "containers", serverId: id });
  };

  return (
    <Page transitionKey="containers">
      <PageHeader
        eyebrow="Operate"
        title="Containers"
        subtitle="Docker / Podman. No runtime connected."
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
            <Tabs
              items={CONTAINER_TABS}
              value={tab}
              onChange={setTab}
              label="Container sections"
            />
            <EmptyState
              icon={<Container size={36} />}
              title={
                selected ? "No containers" : "Choose a server to inspect containers"
              }
              body={
                selected
                  ? "Container inventory, images, volumes and networks will appear once Docker/Podman IPC is wired in the next slice."
                  : "Pick a server on the left. Container management is wired in the next slice."
              }
              action={
                <Tooltip content="Container IPC is wired in the next slice" side="top">
                  <span>
                    <Button variant="primary" disabled leftIcon={<Package size={15} />}>
                      Deploy template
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
