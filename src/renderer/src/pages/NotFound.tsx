import { Home, TriangleAlert } from "lucide-react";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Button } from "../components/ui/Button";
import { EmptyState } from "../components/ui/EmptyState";
import { useUiStore } from "../state/ui";

export function NotFound() {
  const navigate = useUiStore((s) => s.navigate);
  return (
    <Page>
      <PageHeader eyebrow="404" title="Not found" subtitle="This page doesn't exist." />
      <div className="page__body">
        <EmptyState
          icon={<TriangleAlert size={32} />}
          title="We couldn't find that page"
          body="The route you opened isn't part of Meridian."
          action={
            <Button
              variant="primary"
              leftIcon={<Home size={15} />}
              onClick={() => navigate({ name: "overview" })}
            >
              Back to overview
            </Button>
          }
        />
      </div>
    </Page>
  );
}
