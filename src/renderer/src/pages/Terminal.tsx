import { useEffect, useMemo, useRef, useState } from "react";
import {
  Keyboard,
  MoreHorizontal,
  Plus,
  Server,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { DEFAULT_QUICK_KEYS, quickKeysByGroup } from "@shared/quick-keys";
import type { QuickKey } from "@shared/types";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { Button } from "../components/ui/Button";
import { EmptyState } from "../components/ui/EmptyState";
import { IconButton } from "../components/ui/IconButton";
import { Select } from "../components/ui/Select";
import { StatusDot } from "../components/ui/StatusDot";
import { TerminalPane, statusKindForPane } from "../components/terminal/TerminalPane";
import { TermMenu } from "../components/terminal/TermMenu";
import { useAppStore } from "../state/app";
import { useUiStore } from "../state/ui";
import { useTerminalStore, type TabState } from "../state/terminal";
import {
  closeOtherTabs,
  closePane,
  closeTab,
  duplicateTab,
  fitPane,
  focusPane,
  openNewTab,
  rebuildTerminalSessionsFromBackend,
  reconnectTab,
  sendQuickKey,
  splitPane,
} from "../lib/terminal-manager";
import { decodeCustomQuickKey } from "../lib/terminal-pure";
import {
  collectPaneIds,
  firstPaneId,
  neighborPaneId,
  setSplitRatio,
  type FocusDirection,
  type LayoutNode,
} from "../lib/terminal-pure";
import { navigate } from "../lib/router";
import { cn } from "../lib/cn";

export function Terminal({ serverId }: { serverId?: string }) {
  const snapshot = useAppStore((s) => s.snapshot);
  const servers = useMemo(() => snapshot?.servers ?? [], [snapshot]);
  const tabs = useTerminalStore((s) => s.tabs);
  const activeTabId = useTerminalStore((s) => s.activeTabId);
  const panes = useTerminalStore((s) => s.panes);
  const setActiveTab = useTerminalStore((s) => s.setActiveTab);
  const setFocusedPane = useTerminalStore((s) => s.setFocusedPane);
  const setBroadcast = useTerminalStore((s) => s.setBroadcast);
  const stickyCtrl = useTerminalStore((s) => s.stickyCtrl);
  const stickyAlt = useTerminalStore((s) => s.stickyAlt);
  const setSticky = useTerminalStore((s) => s.setSticky);
  const quickKeysVisible = useTerminalStore((s) => s.quickKeysVisible);
  const setQuickKeysVisible = useTerminalStore((s) => s.setQuickKeysVisible);
  const pushRecentServer = useUiStore((s) => s.pushRecentServer);

  const [pickerSelection, setPickerSelection] = useState<string>("");
  const pickerServerId =
    pickerSelection ||
    servers.find((s) => s.id === serverId)?.id ||
    servers[0]?.id ||
    "";
  const setPickerServerId = setPickerSelection;
  const [tabMenu, setTabMenu] = useState<{
    tabId: string;
    x: number;
    y: number;
    opener: HTMLElement | null;
  } | null>(null);
  const [showFunctionKeys, setShowFunctionKeys] = useState(false);

  const activeTab = tabs.find((t) => t.id === activeTabId) ?? null;

  // T10b: rebuild panes for backend sessions this renderer does not know
  // (after unlock cleared the stores, or a renderer reload orphaned them).
  useEffect(() => {
    void rebuildTerminalSessionsFromBackend();
  }, []);

  // Open a session when arriving via a server's "Terminal" button
  // (route carries serverId). Once per mount of this page.
  const openedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!serverId) return;
    if (openedForRef.current === serverId) return;
    const server = servers.find((s) => s.id === serverId);
    if (!server) return;
    openedForRef.current = serverId;
    pushRecentServer(server.id);
    openNewTab(server.id, server.name);
  }, [serverId, servers, pushRecentServer]);

  const openFromPicker = (): void => {
    const server = servers.find((s) => s.id === pickerServerId);
    if (!server) return;
    pushRecentServer(server.id);
    openNewTab(server.id, server.name);
  };

  const activatePane = (tab: TabState, paneId: string): void => {
    setFocusedPane(tab.id, paneId);
    const pane = useTerminalStore.getState().panes[paneId];
    if (pane?.unread) useTerminalStore.getState().updatePane(paneId, { unread: false });
  };

  const focusNeighbor = (
    tab: TabState,
    paneId: string,
    direction: FocusDirection,
  ): void => {
    const next = neighborPaneId(tab.layout, paneId, direction);
    if (!next) return;
    activatePane(tab, next);
    focusPane(next);
  };

  const tabTitle = (tab: TabState): string => {
    const first = panes[firstPaneId(tab.layout)];
    return first?.title ?? "Session";
  };

  return (
    <Page transitionKey="terminal" className="term-page">
      <PageHeader
        eyebrow="Operate"
        title="Terminal"
        subtitle={
          tabs.length === 0
            ? "SSH sessions."
            : `${tabs.length} tab${tabs.length === 1 ? "" : "s"} · ${Object.values(panes).filter((p) => p.status === "open").length} open`
        }
        actions={
          servers.length > 0 ? (
            <div className="term-new-session">
              <span data-testid="new-session-server">
                <Select
                  label="Server for new session"
                  hideLabel
                  value={pickerServerId}
                  placeholder="Select a server"
                  onChange={setPickerServerId}
                  options={servers.map((s) => ({
                    value: s.id,
                    label: s.name,
                    description: `${s.username}@${s.host}`,
                  }))}
                  searchThreshold={6}
                />
              </span>
              <Button
                variant="primary"
                leftIcon={<Plus size={15} />}
                data-testid="new-session-button"
                disabled={!pickerServerId}
                onClick={openFromPicker}
              >
                New session
              </Button>
              <IconButton
                label={quickKeysVisible ? "Hide quick keys" : "Show quick keys"}
                data-testid="toggle-quick-keys"
                icon={<Keyboard size={16} />}
                active={!quickKeysVisible}
                onClick={() => setQuickKeysVisible(!quickKeysVisible)}
              />
            </div>
          ) : undefined
        }
      />

      <div className="term-page__body">
        {servers.length === 0 ? (
          <EmptyState
            icon={<Server size={36} />}
            title="No servers yet"
            testId="terminal-servers-empty"
            body="Add a server to open an SSH terminal session."
            action={
              <Button
                variant="primary"
                data-testid="terminal-add-server"
                onClick={() => navigate({ name: "servers" })}
              >
                Add server
              </Button>
            }
          />
        ) : tabs.length === 0 ? (
          <EmptyState
            icon={<TerminalIcon size={36} />}
            title="No sessions yet"
            testId="terminal-empty"
            body="Choose a server and open a session, or use a server's Terminal button."
            action={
              <div className="term-empty-picker">
                <span data-testid="empty-session-server">
                  <Select
                    label="Server for new session"
                    hideLabel
                    value={pickerServerId}
                    placeholder="Select a server"
                    onChange={setPickerServerId}
                    options={servers.map((s) => ({
                      value: s.id,
                      label: s.name,
                      description: `${s.username}@${s.host}`,
                    }))}
                    searchThreshold={6}
                  />
                </span>
                <Button
                  variant="primary"
                  leftIcon={<TerminalIcon size={15} />}
                  data-testid="empty-open-session"
                  disabled={!pickerServerId}
                  onClick={openFromPicker}
                >
                  Open session
                </Button>
              </div>
            }
          />
        ) : (
          <div className="term-workspace" data-testid="terminal-workspace">
            <div className="term-tabs" role="tablist" aria-label="Terminal tabs">
              {tabs.map((tab) => {
                const first = panes[firstPaneId(tab.layout)];
                const hasUnread = collectPaneIds(tab.layout).some(
                  (id) => panes[id]?.unread,
                );
                const active = tab.id === activeTab?.id;
                return (
                  <div
                    key={tab.id}
                    className={cn("term-tab", active && "term-tab--active")}
                    data-testid="term-tab"
                    data-tab-id={tab.id}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className="term-tab__main mono"
                      data-testid="term-tab-button"
                      title={tabTitle(tab)}
                      onClick={() => setActiveTab(tab.id)}
                      onAuxClick={(e) => {
                        if (e.button === 1) closeTab(tab.id);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setTabMenu({
                          tabId: tab.id,
                          x: e.clientX,
                          y: e.clientY,
                          opener: e.currentTarget,
                        });
                      }}
                    >
                      <StatusDot status={statusKindForPane(first)} showLabel={false} />
                      <span className="term-tab__title">{tabTitle(tab)}</span>
                      {hasUnread && (
                        <span className="term-tab__unread" aria-label="Unread output">
                          •
                        </span>
                      )}
                      {tab.broadcast && (
                        <span
                          className="term-tab__badge"
                          aria-label="Broadcast input on"
                        >
                          broadcast
                        </span>
                      )}
                    </button>
                    <IconButton
                      label={`Close tab ${tabTitle(tab)}`}
                      data-testid="term-tab-close"
                      size="sm"
                      icon={<X size={13} />}
                      onClick={() => closeTab(tab.id)}
                    />
                    <IconButton
                      label={`Tab menu for ${tabTitle(tab)}`}
                      data-testid="term-tab-menu-button"
                      size="sm"
                      icon={<MoreHorizontal size={14} />}
                      onClick={(e) => {
                        const rect = (
                          e.currentTarget as HTMLElement
                        ).getBoundingClientRect();
                        setTabMenu({
                          tabId: tab.id,
                          x: rect.left,
                          y: rect.bottom + 4,
                          opener: e.currentTarget,
                        });
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setTabMenu({
                          tabId: tab.id,
                          x: e.clientX,
                          y: e.clientY,
                          opener: e.currentTarget,
                        });
                      }}
                    />
                  </div>
                );
              })}
            </div>

            {activeTab && (
              <div className="term-panes" data-testid="term-panes">
                <LayoutView
                  node={activeTab.layout}
                  tab={activeTab}
                  onActivate={(paneId) => activatePane(activeTab, paneId)}
                  onFocusNeighbor={(paneId, dir) =>
                    focusNeighbor(activeTab, paneId, dir)
                  }
                  onSplit={(paneId, direction) =>
                    splitPane(activeTab.id, paneId, direction)
                  }
                  onClosePane={(paneId) => closePane(paneId)}
                  onToggleBroadcast={() =>
                    setBroadcast(activeTab.id, !activeTab.broadcast)
                  }
                />
              </div>
            )}

            {quickKeysVisible && activeTab && (
              <QuickKeyBar
                focusedPaneId={activeTab.focusedPaneId}
                stickyCtrl={stickyCtrl}
                stickyAlt={stickyAlt}
                onToggleCtrl={() => setSticky({ ctrl: !stickyCtrl })}
                onToggleAlt={() => setSticky({ alt: !stickyAlt })}
                showFunctionKeys={showFunctionKeys}
                onToggleFunctionKeys={() => setShowFunctionKeys((v) => !v)}
                onHide={() => setQuickKeysVisible(false)}
              />
            )}
          </div>
        )}
      </div>

      {tabMenu && (
        <TermMenu
          x={tabMenu.x}
          y={tabMenu.y}
          label="Tab menu"
          testId="tab-menu"
          items={[
            {
              label: "Duplicate",
              testId: "tab-menu-duplicate",
              onSelect: () => duplicateTab(tabMenu.tabId),
            },
            {
              label: "Reconnect",
              testId: "tab-menu-reconnect",
              onSelect: () => reconnectTab(tabMenu.tabId),
            },
            {
              label: "Close",
              testId: "tab-menu-close",
              onSelect: () => closeTab(tabMenu.tabId),
            },
            {
              label: "Close others",
              testId: "tab-menu-close-others",
              onSelect: () => closeOtherTabs(tabMenu.tabId),
            },
          ]}
          onClose={() => setTabMenu(null)}
          onReturnFocus={() => tabMenu.opener?.focus()}
        />
      )}
    </Page>
  );
}

/* -------------------------------------------------------------------------- */
/* Layout rendering                                                           */
/* -------------------------------------------------------------------------- */

interface LayoutViewProps {
  node: LayoutNode;
  tab: TabState;
  onActivate: (paneId: string) => void;
  onFocusNeighbor: (paneId: string, direction: FocusDirection) => void;
  onSplit: (paneId: string, direction: "row" | "col") => void;
  onClosePane: (paneId: string) => void;
  onToggleBroadcast: () => void;
}

function LayoutView(props: LayoutViewProps) {
  const { node, tab } = props;
  if (node.type === "leaf") {
    return (
      <TerminalPane
        paneId={node.paneId}
        focused={tab.focusedPaneId === node.paneId}
        broadcast={tab.broadcast}
        onActivate={props.onActivate}
        onFocusNeighbor={props.onFocusNeighbor}
        onSplit={props.onSplit}
        onClosePane={props.onClosePane}
        onToggleBroadcast={props.onToggleBroadcast}
      />
    );
  }

  const isRow = node.direction === "row";
  // Both tracks are fr shares of the remaining space: ratio is the fraction
  // given to `first` (`0.5fr 1fr` — the old code — rendered 33/67, not 50/50).
  const containerStyle = isRow
    ? { gridTemplateColumns: `${node.ratio}fr 7px ${1 - node.ratio}fr` }
    : { gridTemplateRows: `${node.ratio}fr 7px ${1 - node.ratio}fr` };

  const onDividerPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    e.preventDefault();
    const container = e.currentTarget.parentElement;
    if (!container) return;
    const splitId = node.type === "split" ? node.id : "";
    const rect = container.getBoundingClientRect();
    const move = (ev: PointerEvent): void => {
      const ratio = isRow
        ? (ev.clientX - rect.left) / rect.width
        : (ev.clientY - rect.top) / rect.height;
      const state = useTerminalStore.getState();
      const current = state.tabs.find((t) => t.id === tab.id);
      if (!current) return;
      state.setTabLayout(tab.id, setSplitRatio(current.layout, splitId, ratio));
    };
    const up = (): void => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      for (const paneId of collectPaneIds(tab.layout)) fitPane(paneId);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <div
      className={cn("term-split", isRow ? "term-split--row" : "term-split--col")}
      style={containerStyle}
      data-testid="term-split"
      data-split-id={node.id}
    >
      <LayoutView {...props} node={node.first} />
      <div
        className={cn(
          "term-divider",
          isRow ? "term-divider--vertical" : "term-divider--horizontal",
        )}
        role="separator"
        aria-orientation={isRow ? "vertical" : "horizontal"}
        aria-label={isRow ? "Resize panes" : "Resize panes"}
        tabIndex={0}
        data-testid="term-divider"
        onPointerDown={onDividerPointerDown}
        onKeyDown={(e) => {
          const delta =
            e.key === "ArrowRight" || e.key === "ArrowDown"
              ? 0.02
              : e.key === "ArrowLeft" || e.key === "ArrowUp"
                ? -0.02
                : 0;
          if (delta === 0) return;
          e.preventDefault();
          const state = useTerminalStore.getState();
          const current = state.tabs.find((t) => t.id === tab.id);
          if (!current || node.type !== "split") return;
          state.setTabLayout(
            tab.id,
            setSplitRatio(current.layout, node.id, node.ratio + delta),
          );
        }}
      />
      <LayoutView {...props} node={node.second} />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Quick-key bar                                                              */
/* -------------------------------------------------------------------------- */

interface QuickKeyBarProps {
  focusedPaneId: string;
  stickyCtrl: boolean;
  stickyAlt: boolean;
  onToggleCtrl: () => void;
  onToggleAlt: () => void;
  showFunctionKeys: boolean;
  onToggleFunctionKeys: () => void;
  onHide: () => void;
}

function QuickKeyBar(props: QuickKeyBarProps) {
  const customKeysStored = useAppStore((s) => s.snapshot?.settings.terminal.quickKeys);
  const customKeys = customKeysStored ?? [];
  const groups = useMemo(() => {
    const visible: QuickKey[][] = [
      quickKeysByGroup("common"),
      quickKeysByGroup("control"),
      quickKeysByGroup("navigation"),
    ];
    if (props.showFunctionKeys) visible.push(quickKeysByGroup("function"));
    return visible;
  }, [props.showFunctionKeys]);

  const send = (sequence: string): void => {
    sendQuickKey(props.focusedPaneId, sequence);
    focusPane(props.focusedPaneId);
  };

  return (
    <div className="term-quickkeys" data-testid="quick-key-bar" aria-label="Quick keys">
      <button
        type="button"
        className={cn(
          "term-quickkey mono",
          props.stickyCtrl && "term-quickkey--active",
        )}
        data-testid="quickkey-ctrl"
        aria-pressed={props.stickyCtrl}
        title="Sticky Ctrl: applies to the next key"
        onClick={props.onToggleCtrl}
      >
        Ctrl
      </button>
      <button
        type="button"
        className={cn("term-quickkey mono", props.stickyAlt && "term-quickkey--active")}
        data-testid="quickkey-alt"
        aria-pressed={props.stickyAlt}
        title="Sticky Alt: applies to the next key"
        onClick={props.onToggleAlt}
      >
        Alt
      </button>
      <span className="term-quickkeys__sep" aria-hidden="true" />
      {groups.map((group, gi) => (
        <span key={gi} className="term-quickkeys__group">
          {group.map((key) => (
            <button
              key={key.id}
              type="button"
              className="term-quickkey mono"
              data-testid={`quickkey-${key.id}`}
              title={key.description}
              aria-label={key.description}
              onClick={() => send(key.sequence)}
            >
              {key.label}
            </button>
          ))}
        </span>
      ))}
      {customKeys.map((key) => (
        <button
          key={key.id}
          type="button"
          className="term-quickkey mono"
          data-testid={`quickkey-custom-${key.id}`}
          title={key.literal ? key.payload : `Send ${key.payload}`}
          aria-label={`Custom quick key ${key.label}`}
          onClick={() => send(decodeCustomQuickKey(key))}
        >
          {key.label}
        </button>
      ))}
      <button
        type="button"
        className="term-quickkey mono"
        data-testid="quickkey-more"
        aria-expanded={props.showFunctionKeys}
        onClick={props.onToggleFunctionKeys}
      >
        {props.showFunctionKeys ? "Less" : "More"}
      </button>
      <span className="term-pane__spacer" />
      <button
        type="button"
        className="term-quickkey mono"
        data-testid="quickkey-hide"
        aria-label="Hide quick keys"
        onClick={props.onHide}
      >
        <X size={13} aria-hidden="true" />
      </button>
      <span className="sr-only">
        Quick keys from the default set: {DEFAULT_QUICK_KEYS.length} keys.
      </span>
    </div>
  );
}
