import { useEffect, useState } from "react";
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
import { useAppStore } from "../../state/app";
import { useUiStore } from "../../state/ui";
import { nextThemeMode } from "../../lib/theme";
import { routeTitle } from "../../lib/router";
import { IconButton } from "../ui/IconButton";
import { Kbd } from "../ui/Kbd";
import { Tooltip } from "../ui/Tooltip";
import { OrbitalMark } from "../ui/OrbitalMark";
import type { ThemeMode } from "@shared/types";

function WindowDots() {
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

        <Tooltip content="No alerts yet" side="bottom">
          <button
            type="button"
            className="icon-btn"
            aria-label="Notifications: no alerts yet"
            disabled
            data-testid="notifications-bell"
          >
            <Bell size={15} aria-hidden="true" />
            <span className="icon-btn__badge mono">0</span>
          </button>
        </Tooltip>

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
