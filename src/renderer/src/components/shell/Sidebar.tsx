import { ChevronLeft, ChevronRight, Lock, Unlock } from "lucide-react";
import { useAlertsStore } from "../../state/alerts";
import { pendingApprovalCount, useAssistantStore } from "../../state/assistant";
import { useAppStore } from "../../state/app";
import { useLockStore } from "../../state/lock";
import { useUiStore } from "../../state/ui";
import { APP_NAME, APP_TAGLINE } from "@shared/constants";
import { OrbitalMark } from "../ui/OrbitalMark";
import { Tooltip } from "../ui/Tooltip";
import { cn } from "../../lib/cn";
import { NAV_GROUPS, NAV_LOGS, NAV_SETTINGS, type NavItem } from "./nav";

function NavLink({ item, collapsed }: { item: NavItem; collapsed: boolean }) {
  const route = useUiStore((s) => s.route);
  const navigate = useUiStore((s) => s.navigate);
  const active = item.match(route);
  const activeAlertCount = useAlertsStore((s) => s.activeCount);
  const showAlertBadge = item.id === "alerts" && activeAlertCount > 0;
  const liveByConversation = useAssistantStore((s) => s.liveByConversation);
  const assistantView = useAssistantStore((s) => s.view);
  const pendingApprovals = pendingApprovalCount(liveByConversation, assistantView);
  const showAssistantBadge = item.id === "assistant" && pendingApprovals > 0;

  const link = (
    <button
      type="button"
      className={cn("nav-item", active && "nav-item--active")}
      aria-current={active ? "page" : undefined}
      onClick={() => navigate(item.route)}
      data-testid={`nav-${item.id}`}
    >
      <span className="nav-item__bar" aria-hidden="true" />
      <span className="nav-item__icon" aria-hidden="true">
        {item.icon}
      </span>
      {!collapsed && <span className="nav-item__label">{item.label}</span>}
      {showAlertBadge && (
        <span className="nav-alert-badge mono" data-testid="nav-alerts-badge">
          {activeAlertCount > 99 ? "99+" : activeAlertCount}
          <span className="sr-only"> active alerts</span>
        </span>
      )}
      {showAssistantBadge && (
        <span className="nav-alert-badge mono" data-testid="nav-assistant-badge">
          {pendingApprovals > 99 ? "99+" : pendingApprovals}
          <span className="sr-only"> tool approvals awaiting</span>
        </span>
      )}
      {!collapsed && item.shortcut && (
        <span className="nav-item__hint">{item.shortcut}</span>
      )}
      {collapsed && <span className="sr-only">{item.label}</span>}
    </button>
  );

  if (collapsed) {
    return (
      <Tooltip content={item.label} side="right">
        {link}
      </Tooltip>
    );
  }
  return link;
}

export function Sidebar({ collapsed: forcedCollapsed }: { collapsed?: boolean }) {
  const storedCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const collapsed = forcedCollapsed ?? storedCollapsed;
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const snapshot = useAppStore((s) => s.snapshot);
  const monitoring = useUiStore((s) => s.monitoring) ?? snapshot?.monitoring ?? null;

  const monitoringActive = monitoring?.active ?? false;
  const monitoringPaused = monitoring?.paused ?? false;
  const monitoringDotClass = !monitoringActive
    ? "status-dot--offline"
    : monitoringPaused
      ? "status-dot--strained"
      : "status-dot--nominal";
  const secrets = snapshot?.secrets;
  const serverCount = snapshot?.servers.length ?? 0;
  const passcodeEnabled = useLockStore((s) => Boolean(s.status?.enabled));
  const lockNow = useLockStore((s) => s.lockNow);

  const monitoringLabel = !monitoringActive
    ? "Monitoring off"
    : monitoringPaused
      ? "Monitoring paused"
      : "Monitoring on";

  return (
    <nav
      className={cn("sidebar", collapsed && "sidebar--collapsed")}
      aria-label="Primary"
      data-testid="sidebar"
    >
      <div className="sidebar__brand">
        <span className="sidebar__mark" aria-hidden="true">
          <OrbitalMark size={collapsed ? 26 : 28} />
        </span>
        {!collapsed && (
          <span className="sidebar__wordmark">
            <span className="sidebar__name">{APP_NAME}</span>
            <span className="sidebar__tagline">{APP_TAGLINE}</span>
          </span>
        )}
      </div>

      <div className="sidebar__scroll">
        {NAV_GROUPS.map((group) => (
          <div className="nav-group" key={group.label}>
            {!collapsed && (
              <div className="nav-group__label micro-label">{group.label}</div>
            )}
            {group.items.map((item) => (
              <NavLink key={item.id} item={item} collapsed={collapsed} />
            ))}
          </div>
        ))}
      </div>

      <div className="sidebar__footer">
        <NavLink item={NAV_SETTINGS} collapsed={collapsed} />
        <NavLink item={NAV_LOGS} collapsed={collapsed} />
        {passcodeEnabled && (
          <button
            type="button"
            className="nav-item"
            onClick={() => void lockNow().catch(() => undefined)}
            data-testid="sidebar-lock-now"
            aria-label="Lock now"
          >
            <span className="nav-item__bar" aria-hidden="true" />
            <span className="nav-item__icon" aria-hidden="true">
              <Lock size={16} />
            </span>
            {!collapsed && <span className="nav-item__label">Lock now</span>}
            {collapsed && <span className="sr-only">Lock now</span>}
          </button>
        )}

        <div className="sidebar__status">
          {collapsed ? (
            <>
              <Tooltip
                content={`${monitoringLabel} · ${serverCount} server${serverCount === 1 ? "" : "s"}`}
                side="right"
              >
                <span
                  className={cn("status-dot", monitoringDotClass)}
                  aria-hidden="true"
                />
              </Tooltip>
              <span className="sr-only" data-testid="sidebar-monitoring">
                {monitoringLabel}
              </span>
            </>
          ) : (
            <>
              <div className="sidebar__status-row">
                <span
                  className={cn("status-dot", monitoringDotClass)}
                  aria-hidden="true"
                />
                <span className="sidebar__status-text" data-testid="sidebar-monitoring">
                  {monitoringLabel}
                </span>
              </div>
              <div className="sidebar__status-row muted">
                <span className="sidebar__status-text">
                  {serverCount} server{serverCount === 1 ? "" : "s"}
                </span>
                {secrets && (
                  <span className="sidebar__secrets" title={`Secrets: ${secrets.mode}`}>
                    {secrets.locked ? (
                      <Lock size={11} aria-hidden="true" />
                    ) : (
                      <Unlock size={11} aria-hidden="true" />
                    )}
                    <span className="sr-only">
                      {secrets.locked ? "Secrets locked" : "Secrets unlocked"}
                    </span>
                  </span>
                )}
              </div>
            </>
          )}
        </div>

        <button
          type="button"
          className="nav-collapse"
          onClick={toggleSidebar}
          aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          aria-expanded={!collapsed}
        >
          {collapsed ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
          {!collapsed && <span>Collapse</span>}
        </button>
      </div>
    </nav>
  );
}
