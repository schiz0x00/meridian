import { Cable, Plus } from "lucide-react";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { EmptyState } from "../components/ui/EmptyState";
import { Tooltip } from "../components/ui/Tooltip";

export function Tunnels() {
  return (
    <Page transitionKey="tunnels">
      <PageHeader
        eyebrow="Operate"
        title="Tunnels"
        subtitle="Local / remote / dynamic forwarding. None active."
        actions={
          <Tooltip content="Tunnel management is wired in the next slice" side="bottom">
            <span>
              <Button variant="primary" leftIcon={<Plus size={15} />} disabled>
                New tunnel
              </Button>
            </span>
          </Tooltip>
        }
      />
      <div className="page__body">
        <Card>
          <EmptyState
            icon={<Cable size={32} />}
            title="No tunnels"
            body="Create a tunnel to forward ports through a server. Tunnel IPC is wired in the next slice."
            action={
              <Tooltip
                content="Tunnel management is wired in the next slice"
                side="top"
              >
                <span>
                  <Button variant="primary" leftIcon={<Plus size={15} />} disabled>
                    New tunnel
                  </Button>
                </span>
              </Tooltip>
            }
          />
        </Card>
      </div>
    </Page>
  );
}
