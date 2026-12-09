import { useEffect, useMemo, useRef, useState } from "react";
import { relativeTime } from "@shared/format";
import {
  Bell,
  Command,
  Maximize2,
  Minus,
  Monitor,
  Moon,
  PanelLeft,
  Square,
  Sun,
  X,
} from "lucide-react";
import { api } from "../../api/client";
import {
  isActiveAlert,
  severityLabel,
  severityTone,
  sortAlerts,
} from "../../lib/alerts";
import { useAlertsStore } from "../../state/alerts";
import { useAppStore } from "../../state/app";
import { useUiStore } from "../../state/ui";
import { nextThemeMode } from "../../lib/theme";
import { routeTitle } from "../../lib/router";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";
import { Kbd } from "../ui/Kbd";
import { Tooltip } from "../ui/Tooltip";
import { OrbitalMark } from "../ui/OrbitalMark";
import type { ThemeMode } from "@shared/types";

export function WindowDots() {
  const [maximized, setMaximized] = useState(false);

  const refreshMax = (): void => {
    void api
      .window("isMaximized")
      .then((r) => setMaximized(r.maximized))
      .catch(() => undefined);
  };

  useEffect(() => {
    refreshMax();
  }, []);

  const minimize = (): void => {
    void api.window("minimize").catch(() => undefined);
  };
  const toggleMaximize = (): void => {
    void api
      .window("maximize")
      .then((r) => setMaximized(r.maximized))
      .catch(() => undefined);
  };
  const close = (): void => {
    void api.window("close").catch(() => undefined);
  };

  return (
    <div className="window-dots" aria-label="Window controls">
      <button
        type="button"
        className="window-dot window-dot--close"
        aria-label="Close window"
        title="Close window"
        onClick={close}
      >
        <span className="window-dot__glyph" aria-hidden="true">
          <X size={8} strokeWidth={3} />
        </span>
      </button>
      <button
        type="button"
        className="window-dot window-dot--minimize"
        aria-label="Minimize window"
        title="Minimize window"
        onClick={minimize}
      >
        <span className="window-dot__glyph" aria-hidden="true">
          <Minus size={8} strokeWidth={3} />
        </span>
      </button>
      <button
        type="button"
        className="window-dot window-dot--maximize"
        aria-label={maximized ? "Restore window" : "Maximize window"}
        title={maximized ? "Restore window" : "Maximize window"}
        onClick={toggleMaximize}
      >
        <span className="window-dot__glyph" aria-hidden="true">
          {maximized ? (
            <Square size={7} strokeWidth={3} />
          ) : (
            <Maximize2 size={7} strokeWidth={3} />
          )}
        </span>
      </button>
    </div>
  );
}

const THEME_ICON: Record<ThemeMode, React.ReactNode> = {
  light: <Sun size={15} />,
  dark: <Moon size={15} />,
  system: <Monitor size={15} />,
};

const THEME_LABEL: Record<ThemeMode, string> = {
  light: "Light",
  dark: "Dark",
  system: "System",
};

export function Titlebar() {
  const route = useUiStore((s) => s.route);
  const navigate = useUiStore((s) => s.navigate);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const openPalette = useUiStore((s) => s.openPalette);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const snapshot = useAppStore((s) => s.snapshot);
  const monitoring = useUiStore((s) => s.monitoring) ?? snapshot?.monitoring ?? null;

  const theme: ThemeMode = snapshot?.settings.theme ?? "dark";
  const title = routeTitle(route);

  const cycleTheme = (): void => {
    void updateSettings({ theme: nextThemeMode(theme) });
  };

  const monitoringActive = monitoring?.active ?? false;
  const monitoringPaused = monitoring?.paused ?? false;
  const monitoringLabel = !monitoringActive
    ? "Monitoring off"
    : monitoringPaused
      ? "Monitoring paused"
      : "Monitoring on";

  const activeAlertCount = useAlertsStore((s) => s.activeCount);
  const alerts = useAlertsStore((s) => s.alerts);
  const [bellOpen, setBellOpen] = useState(false);
  const bellRef = useRef<HTMLDivElement | null>(null);
  const bellButtonRef = useRef<HTMLButtonElement | null>(null);
  const newestActiveAlerts = useMemo(
    () => sortAlerts(alerts.filter(isActiveAlert)).slice(0, 5),
    [alerts],
  );

  useEffect(() => {
    if (!bellOpen) return;
    const onDown = (event: MouseEvent): void => {
      if (!bellRef.current?.contains(event.target as Node)) setBellOpen(false);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        setBellOpen(false);
        // Deferred: closing swaps the Tooltip wrapper back in, remounting
        // the button, so focus after the re-render.
        window.setTimeout(() => bellButtonRef.current?.focus(), 0);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [bellOpen]);

  const bellLabel =
    activeAlertCount > 0
      ? `Notifications: ${activeAlertCount} active alert${activeAlertCount === 1 ? "" : "s"}`
      : "Notifications: no active alerts";

  const bellButton = (
    <button
      type="button"
      ref={bellButtonRef}
      className="icon-btn"
      aria-label={bellLabel}
      title="Notifications"
      aria-haspopup="dialog"
      aria-expanded={bellOpen}
      data-testid="notifications-bell"
      onClick={() => setBellOpen((o) => !o)}
    >
      <Bell size={15} aria-hidden="true" />
      {activeAlertCount > 0 && (
        <span className="bell-badge mono" data-testid="alerts-bell-badge">
          {activeAlertCount > 99 ? "99+" : activeAlertCount}
        </span>
      )}
    </button>
  );

  return (
    <header className="titlebar app-drag" data-testid="titlebar">
      <div className="titlebar__left app-no-drag">
        <WindowDots />
      </div>

      <div className="titlebar__center app-drag">
        <span className="titlebar__brand" aria-hidden="true">
          <OrbitalMark size={18} />
        </span>
        <span className="titlebar__title" data-testid="page-title">
          {title}
        </span>
        <Tooltip content={monitoringLabel} side="bottom">
          <span
            className={`chip chip--status ${!monitoringActive ? "chip--neutral" : monitoringPaused ? "chip--paused" : "chip--live"}`}
            data-testid="monitoring-chip"
          >
            <span className="chip__dot" aria-hidden="true" />
            {monitoringLabel}
          </span>
        </Tooltip>
      </div>

      <div className="titlebar__right app-no-drag">
        <Tooltip
          content={
            <span>
              Command palette <Kbd>⌘K</Kbd>
            </span>
          }
          side="bottom"
        >
          <button
            type="button"
            className="titlebar__palette-btn"
            onClick={openPalette}
            aria-label="Open command palette"
            data-testid="open-palette"
          >
            <Command size={14} aria-hidden="true" />
            <span className="titlebar__palette-label">Search</span>
            <Kbd>⌘K</Kbd>
          </button>
        </Tooltip>

        <IconButton
          label={`Theme: ${THEME_LABEL[theme]}`}
          tooltip={`Theme: ${THEME_LABEL[theme]} (click to cycle)`}
          icon={THEME_ICON[theme]}
          onClick={cycleTheme}
          tooltipSide="bottom"
        />

        <div className="bell-wrap" ref={bellRef}>
          {/* No tooltip while the popover is open — it would overlap it. */}
          {bellOpen ? (
            bellButton
          ) : (
            <Tooltip
              content={
                activeAlertCount > 0
                  ? `${activeAlertCount} active alert${activeAlertCount === 1 ? "" : "s"}`
                  : "No active alerts"
              }
              side="bottom"
            >
              {bellButton}
            </Tooltip>
          )}
          {bellOpen && (
            <div
              className="bell-popover"
              role="dialog"
              aria-label="Active alerts"
              data-testid="alerts-popover"
            >
              <span className="bell-popover__title">
                {activeAlertCount > 0
                  ? `${activeAlertCount} active alert${activeAlertCount === 1 ? "" : "s"}`
                  : "Active alerts"}
              </span>
              {newestActiveAlerts.length === 0 ? (
                <p className="bell-popover__empty">No active alerts.</p>
              ) : (
                <ul className="bell-popover__list">
                  {newestActiveAlerts.map((alert) => (
                    <li
                      key={alert.id}
                      className="bell-popover__item"
                      data-testid={`bell-alert-${alert.id}`}
                    >
                      <span>{alert.message}</span>
                      <span className="bell-popover__meta">
                        <Badge tone={severityTone(alert.severity)}>
                          {severityLabel(alert.severity)}
                        </Badge>
                        <span>{relativeTime(alert.startedAt)}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              )}
              <Button
                variant="secondary"
                size="sm"
                data-testid="alerts-popover-view-all"
                onClick={() => {
                  setBellOpen(false);
                  navigate({ name: "alerts" });
                }}
              >
                View all alerts
              </Button>
            </div>
          )}
        </div>

        <IconButton
          label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          tooltip={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          icon={<PanelLeft size={15} />}
          onClick={toggleSidebar}
          tooltipSide="bottom"
        />
      </div>
    </header>
  );
}
