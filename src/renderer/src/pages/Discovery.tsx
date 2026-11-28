import { Radio, Search } from "lucide-react";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { EmptyState } from "../components/ui/EmptyState";
import { Tooltip } from "../components/ui/Tooltip";

export function Discovery() {
  return (
    <Page transitionKey="discovery">
      <PageHeader
        eyebrow="Tools"
        title="Discovery"
        subtitle="Find SSH servers on your network. Nothing scanned."
      />
      <div className="page__body">
        <Card>
          <EmptyState
            icon={<Radio size={32} />}
            title="No scan results"
            body="Network discovery scans your local network for SSH servers. Discovery IPC is wired in the next slice."
            action={
              <Tooltip
                content="Network discovery is wired in the next slice"
                side="top"
              >
                <span>
                  <Button variant="primary" leftIcon={<Search size={15} />} disabled>
                    Scan network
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
