import { cn } from "../../lib/cn";

export type StatusKind =
  "nominal" | "strained" | "critical" | "offline" | "connecting" | "error";

const LABELS: Record<StatusKind, string> = {
  nominal: "Nominal",
  strained: "Strained",
  critical: "Critical",
  offline: "Offline",
  connecting: "Connecting",
  error: "Error",
};

export interface StatusDotProps {
  status: StatusKind;
  /** Render label text next to dot. Default true for a11y. */
  showLabel?: boolean;
  label?: string;
  className?: string;
}

export function StatusDot({
  status,
  showLabel = true,
  label,
  className,
}: StatusDotProps) {
  const text = label ?? LABELS[status];
  return (
    <span className={cn("status-dot-wrap", className)}>
      <span className={cn("status-dot", `status-dot--${status}`)} aria-hidden="true" />
      {showLabel ? (
        <span className="status-dot__label">{text}</span>
      ) : (
        <span className="sr-only">{text}</span>
      )}
    </span>
  );
}
