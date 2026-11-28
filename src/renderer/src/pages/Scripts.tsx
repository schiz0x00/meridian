import { Code, History, Play } from "lucide-react";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { SectionHeader } from "../components/ui/SectionHeader";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { EmptyState } from "../components/ui/EmptyState";
import { Tooltip } from "../components/ui/Tooltip";
import { Textarea } from "../components/ui/Textarea";

export function Scripts() {
  return (
    <Page transitionKey="scripts">
      <PageHeader
        eyebrow="Operate"
        title="Scripts"
        subtitle="Reusable shell snippets. None saved."
        actions={
          <Tooltip content="Snippet authoring is wired in the next slice" side="bottom">
            <span>
              <Button variant="primary" disabled>
                New snippet
              </Button>
            </span>
          </Tooltip>
        }
      />
      <div className="page__body">
        <div className="scripts-layout">
          <Card className="scripts-list">
            <SectionHeader eyebrow="Snippets" title="No snippets" />
            <EmptyState
              compact
              icon={<Code size={24} />}
              title="No snippets"
              body="Save reusable shell commands to run across servers."
            />
          </Card>

          <Card className="scripts-editor">
            <SectionHeader eyebrow="Editor" title="Shell script" />
            <Textarea
              className="scripts-editor__area mono"
              placeholder="Write a shell command…"
              disabled
              aria-label="Script editor"
              rows={12}
            />
            <p className="muted small">
              Editing and running is wired in the next slice.
            </p>
            <div className="scripts-editor__actions">
              <Tooltip content="Script execution is wired in the next slice" side="top">
                <span>
                  <Button variant="primary" disabled leftIcon={<Play size={15} />}>
                    Run script
                  </Button>
                </span>
              </Tooltip>
            </div>
          </Card>

          <Card className="scripts-history">
            <SectionHeader eyebrow="History" title="Runs" />
            <EmptyState
              compact
              icon={<History size={24} />}
              title="No runs"
              body="Script runs appear here after you run one."
            />
          </Card>
        </div>
      </div>
    </Page>
  );
}
