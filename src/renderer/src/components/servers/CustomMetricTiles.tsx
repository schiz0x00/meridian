import type { CustomMetricValue } from "@shared/types";
import { StatTile, type StatTileProps } from "../ui/StatTile";

const TONES: Record<CustomMetricValue["state"], StatTileProps["tone"]> = {
  ok: "mint",
  warn: "amber",
  critical: "red",
  unknown: "default",
};

/**
 * Small tiles for user-defined custom metrics on the server detail
 * Overview tab (T10d M7). Renders nothing when the server defines none.
 */
export function CustomMetricTiles({
  custom,
}: {
  custom?: readonly CustomMetricValue[];
}) {
  if (!custom || custom.length === 0) return null;
  return (
    <div
      className="kpi-grid fleet-summary-grid"
      data-testid="custom-metric-tiles"
      aria-label="Custom metrics"
    >
      {custom.map((metric) => (
        <div key={metric.label} data-testid={`custom-metric-tile-${metric.label}`}>
          <StatTile
            label={metric.label}
            value={
              metric.value === null
                ? "—"
                : `${metric.value}${metric.unit ? ` ${metric.unit}` : ""}`
            }
            caption={metric.reason}
            tone={TONES[metric.state]}
            mono
          />
        </div>
      ))}
    </div>
  );
}
