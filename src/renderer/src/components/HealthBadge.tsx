import type { HealthState, ServerRuntimeSnapshot } from "@shared/types";
import { HEALTH_META } from "@shared/metrics";
import { Badge, type BadgeTone } from "./ui/Badge";
import { Button } from "./ui/Button";
import { isHostKeyOrAuthError } from "../lib/fleet";
import { useMetricsStore } from "../state/metrics";
import { useUiStore } from "../state/ui";

export function healthTone(state: HealthState): BadgeTone {
  return HEALTH_META[state].tone as BadgeTone;
}

export function HealthBadge({ state }: { state: HealthState }) {
  const meta = HEALTH_META[state];
  return (
    <Badge tone={healthTone(state)} dot>
      {meta.label}
    </Badge>
  );
}

/** Retry + (for host-key/auth errors) edit-flow actions shared by cards/panels. */
export function RuntimeErrorActions({
  runtime,
  testIdPrefix,
}: {
  runtime: ServerRuntimeSnapshot;
  testIdPrefix: string;
}) {
  const refresh = useMetricsStore((s) => s.refresh);
  const refreshing = useMetricsStore((s) => s.refreshingById[runtime.serverId]);
  const requestEditServer = useUiStore((s) => s.requestEditServer);
  const code = runtime.lastError?.code;
  return (
    <div className="runtime-error__actions">
      <Button
        size="sm"
        variant="secondary"
        disabled={refreshing}
        data-testid={`${testIdPrefix}-retry-${runtime.serverId}`}
        onClick={() => void refresh(runtime.serverId)}
      >
        {refreshing ? "Retrying…" : "Retry"}
      </Button>
      {isHostKeyOrAuthError(code) && (
        <Button
          size="sm"
          variant="ghost"
          data-testid={`${testIdPrefix}-edit-${runtime.serverId}`}
          onClick={() => requestEditServer(runtime.serverId)}
        >
          Review connection
        </Button>
      )}
    </div>
  );
}
