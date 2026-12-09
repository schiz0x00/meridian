import { useAppStore } from "../../state/app";
import { shortcutKeys } from "../../lib/shortcuts";
import { useUiStore } from "../../state/ui";
import { Kbd } from "../ui/Kbd";
import { cn } from "../../lib/cn";

/** Slim 26px status bar. */
export function StatusBar() {
  const snapshot = useAppStore((s) => s.snapshot);
  const monitoring = useUiStore((s) => s.monitoring) ?? snapshot?.monitoring ?? null;

  const monitoringActive = monitoring?.active ?? false;
  const monitoringPaused = monitoring?.paused ?? false;
  const monitoringLabel = !monitoringActive
    ? "Monitoring off"
    : monitoringPaused
      ? "Monitoring paused"
      : `Monitoring on · ${monitoring?.intervalSeconds ?? snapshot?.settings.monitoring.intervalSeconds ?? 5}s`;

  const secrets = snapshot?.secrets;
  const serverCount = snapshot?.servers.length ?? 0;

  return (
    <footer className="statusbar" data-testid="status-bar" role="status">
      <span className="statusbar__item" data-testid="statusbar-monitoring">
        <span
          className={cn(
            "status-dot",
            !monitoringActive
              ? "status-dot--offline"
              : monitoringPaused
                ? "status-dot--strained"
                : "status-dot--nominal",
          )}
          aria-hidden="true"
        />
        {monitoringLabel}
      </span>
      <span className="statusbar__sep" aria-hidden="true" />
      <span className="statusbar__item">
        {secrets
          ? `Secrets: ${secrets.mode}${secrets.locked ? " · locked" : ""}`
          : "Secrets: —"}
      </span>
      <span className="statusbar__sep" aria-hidden="true" />
      <span className="statusbar__item mono">
        {serverCount} server{serverCount === 1 ? "" : "s"}
      </span>
      <span className="statusbar__spacer" />
      <span className="statusbar__item mono">v{snapshot?.version ?? "—"}</span>
      <span className="statusbar__sep" aria-hidden="true" />
      <span className="statusbar__item statusbar__kbd">
        <Kbd>{shortcutKeys("palette")}</Kbd> command palette
      </span>
    </footer>
  );
}
