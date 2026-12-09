import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  Copy,
  Eraser,
  Minus,
  PanelBottom,
  PanelRight,
  Plus,
  Radio,
  RotateCcw,
  Search,
  ClipboardPaste,
  MoreHorizontal,
  X,
} from "lucide-react";
import { getTerminalTheme } from "@shared/terminal-themes";
import { useAppStore } from "../../state/app";
import { useMetricsStore } from "../../state/metrics";
import { useTerminalStore, type PaneState } from "../../state/terminal";
import {
  attachPane,
  clearPane,
  clearPaneSearch,
  copyPaneSelection,
  detachPane,
  focusPane,
  pasteIntoPane,
  reconnectPane,
  searchPane,
  selectAllPane,
  setPaneFontSize,
  type PaneCallbacks,
  type TerminalKeyAction,
} from "../../lib/terminal-manager";
import { adjustedFontSize, isMultilineText } from "../../lib/terminal-pure";
import { navigate } from "../../lib/router";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";
import { Modal } from "../ui/Modal";
import { Checkbox } from "../ui/Checkbox";
import { cn } from "../../lib/cn";
import { TermMenu } from "./TermMenu";

/** Below this pane width, lower-priority toolbar actions move to "more". */
const COMPACT_TOOLBAR_WIDTH = 560;

/** App-session suppression for the multi-line paste confirmation. */
let suppressMultilinePasteConfirm = false;

const EDIT_SERVER_CODES = new Set([
  "HOST_KEY_UNKNOWN",
  "HOST_KEY_MISMATCH",
  "AUTH_FAILED",
]);

export interface TerminalPaneProps {
  paneId: string;
  focused: boolean;
  broadcast: boolean;
  onActivate: (paneId: string) => void;
  onFocusNeighbor: (
    paneId: string,
    direction: "left" | "right" | "up" | "down",
  ) => void;
  onSplit: (paneId: string, direction: "row" | "col") => void;
  onClosePane: (paneId: string) => void;
  onToggleBroadcast: () => void;
}

export function TerminalPane({
  paneId,
  focused,
  broadcast,
  onActivate,
  onFocusNeighbor,
  onSplit,
  onClosePane,
  onToggleBroadcast,
}: TerminalPaneProps) {
  const pane = useTerminalStore((s) => s.panes[paneId]);
  const paneServerId = useTerminalStore((s) => s.panes[paneId]?.serverId);
  // T10b (C17): last measured latency from the metrics runtime (no extra
  // polling — the metrics store already refreshes it).
  const latencyMs = useMetricsStore((s) =>
    paneServerId ? (s.runtimeById[paneServerId]?.latencyMs ?? null) : null,
  );
  const settingsFontSize = useAppStore((s) => s.snapshot?.settings.terminal.fontSize);
  const themeId = useAppStore((s) => s.snapshot?.settings.terminal.themeId);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [searchInfo, setSearchInfo] = useState<string>("");
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [overflowMenu, setOverflowMenu] = useState<{ x: number; y: number } | null>(
    null,
  );
  const [compact, setCompact] = useState(false);
  const [pendingPaste, setPendingPaste] = useState<string | null>(null);
  const [dontAskAgain, setDontAskAgain] = useState(false);

  const themeBackground = getTerminalTheme(themeId ?? "meridian-dark").theme.background;

  /* -- paste flow -------------------------------------------------------- */
  const requestPaste = (text: string): void => {
    if (!text) return;
    if (isMultilineText(text) && !suppressMultilinePasteConfirm) {
      setDontAskAgain(false);
      setPendingPaste(text);
      return;
    }
    pasteIntoPane(paneId, text);
  };

  const pasteFromClipboard = (): void => {
    void (async () => {
      try {
        const text = await navigator.clipboard.readText();
        requestPaste(text);
      } catch {
        // Clipboard read denied/unavailable: nothing to paste.
      }
    })();
  };

  const confirmPendingPaste = (): void => {
    if (pendingPaste === null) return;
    if (dontAskAgain) suppressMultilinePasteConfirm = true;
    pasteIntoPane(paneId, pendingPaste);
    setPendingPaste(null);
    focusPane(paneId);
  };

  /* -- handlers delegated through a ref so xterm callbacks stay fresh ---- */
  const handlersRef = useRef<{
    onActivate: () => void;
    onKeyAction: (action: TerminalKeyAction) => boolean;
    onSearchResults: PaneCallbacks["onSearchResults"];
  }>({
    onActivate: () => undefined,
    onKeyAction: () => false,
    onSearchResults: undefined,
  });
  useEffect(() => {
    handlersRef.current = {
      onActivate: () => onActivate(paneId),
      onKeyAction: (action) => {
        const current = useTerminalStore.getState().panes[paneId];
        const baseSize = current?.fontSizeOverride ?? settingsFontSize ?? 14;
        switch (action.type) {
          case "copy":
            void copyPaneSelection(paneId);
            return true;
          case "paste":
            pasteFromClipboard();
            return true;
          case "font-increase":
            setPaneFontSize(paneId, adjustedFontSize(baseSize, 1));
            return true;
          case "font-decrease":
            setPaneFontSize(paneId, adjustedFontSize(baseSize, -1));
            return true;
          case "font-reset":
            setPaneFontSize(paneId, null);
            return true;
          case "focus":
            onFocusNeighbor(paneId, action.direction);
            return true;
        }
      },
      onSearchResults: (info) => {
        setSearchInfo(
          info.resultCount === 0
            ? "No results"
            : info.resultIndex < 0
              ? `${info.resultCount} matches`
              : `${info.resultIndex + 1} of ${info.resultCount}`,
        );
      },
    };
  });

  /* -- compact toolbar: move lower-priority actions to "more" ------------ */
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? wrap.clientWidth;
      setCompact(width < COMPACT_TOOLBAR_WIDTH);
    });
    ro.observe(wrap);
    return () => ro.disconnect();
  }, []);

  /* -- attach xterm (survives unmount via detach, never dispose here) ---- */
  useEffect(() => {
    const container = hostRef.current;
    if (!container) return;
    attachPane(paneId, container, {
      onActivate: () => handlersRef.current.onActivate(),
      onKeyAction: (action) => handlersRef.current.onKeyAction(action),
      onSearchResults: (info) => handlersRef.current.onSearchResults?.(info),
    });
    const raf = requestAnimationFrame(() => {
      if (handlersRef.current) focusPane(paneId);
    });
    return () => {
      cancelAnimationFrame(raf);
      detachPane(paneId);
    };
    // Attach once per mount; callbacks delegate via handlersRef.
  }, [paneId]);

  /* -- native paste interception for multi-line confirmation ------------- */
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const onPaste = (event: ClipboardEvent): void => {
      const target = event.target as HTMLElement | null;
      // Let ordinary inputs (search box) keep their own paste behaviour.
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA") &&
        !target.classList.contains("xterm-helper-textarea")
      ) {
        return;
      }
      const text = event.clipboardData?.getData("text") ?? "";
      if (text && isMultilineText(text) && !suppressMultilinePasteConfirm) {
        event.preventDefault();
        event.stopPropagation();
        setDontAskAgain(false);
        setPendingPaste(text);
      }
    };
    wrap.addEventListener("paste", onPaste, true);
    return () => wrap.removeEventListener("paste", onPaste, true);
  }, [paneId]);

  /* -- search ------------------------------------------------------------- */
  const openSearch = (): void => {
    setSearchOpen(true);
    window.setTimeout(() => searchInputRef.current?.focus(), 0);
  };
  const closeSearch = (): void => {
    setSearchOpen(false);
    setSearchInfo("");
    clearPaneSearch(paneId);
    focusPane(paneId);
  };
  const runSearch = (
    direction: "next" | "previous",
    query: string,
    caseSens: boolean = caseSensitive,
  ): void => {
    if (!query) {
      setSearchInfo("");
      return;
    }
    const found = searchPane(
      paneId,
      query,
      { caseSensitive: caseSens, incremental: direction === "next" },
      direction,
    );
    setSearchInfo(found ? "" : "No results");
  };

  if (!pane) return null;

  const fontSize = pane.fontSizeOverride ?? settingsFontSize ?? 14;
  const ended =
    pane.exitReason !== undefined ||
    (pane.status === "error" &&
      pane.errorMessage !== undefined &&
      pane.sessionId === null &&
      pane.exitCode === undefined &&
      pane.exitReason === undefined);

  return (
    <section
      ref={wrapRef}
      data-testid="terminal-pane"
      data-pane-id={paneId}
      data-status={pane.status}
      aria-label={`Terminal session ${pane.title}`}
      className={cn("term-pane", focused && "term-pane--focused")}
      style={{ background: themeBackground }}
      onMouseDown={() => onActivate(paneId)}
      onContextMenu={(e) => {
        e.preventDefault();
        onActivate(paneId);
        setContextMenu({ x: e.clientX, y: e.clientY });
      }}
    >
      <div className="term-pane__toolbar" role="toolbar" aria-label="Pane tools">
        <span className="term-pane__title mono" title={pane.serverName}>
          {pane.title}
        </span>
        <span className="term-pane__spacer" />
        <IconButton
          label="Search in scrollback"
          data-testid="pane-search"
          size="sm"
          icon={<Search size={14} />}
          active={searchOpen}
          onClick={openSearch}
        />
        {!compact && (
          <>
            <IconButton
              label="Clear terminal"
              data-testid="pane-clear"
              size="sm"
              icon={<Eraser size={14} />}
              onClick={() => clearPane(paneId)}
            />
            <IconButton
              label="Copy selection"
              data-testid="pane-copy"
              size="sm"
              icon={<Copy size={14} />}
              onClick={() => void copyPaneSelection(paneId)}
            />
            <IconButton
              label="Paste"
              data-testid="pane-paste"
              size="sm"
              icon={<ClipboardPaste size={14} />}
              onClick={pasteFromClipboard}
            />
            <span className="term-pane__font-group" aria-label="Font size">
              <IconButton
                label="Decrease font size"
                data-testid="pane-font-decrease"
                size="sm"
                icon={<Minus size={14} />}
                onClick={() => setPaneFontSize(paneId, adjustedFontSize(fontSize, -1))}
              />
              <span className="mono term-pane__font-size" aria-label="Font size">
                {fontSize}
              </span>
              <IconButton
                label="Increase font size"
                data-testid="pane-font-increase"
                size="sm"
                icon={<Plus size={14} />}
                onClick={() => setPaneFontSize(paneId, adjustedFontSize(fontSize, 1))}
              />
              <IconButton
                label="Reset font size"
                data-testid="pane-font-reset"
                size="sm"
                icon={<RotateCcw size={13} />}
                onClick={() => setPaneFontSize(paneId, null)}
              />
            </span>
            <IconButton
              label="Broadcast input to all panes in tab"
              data-testid="pane-broadcast"
              size="sm"
              icon={<Radio size={14} />}
              active={broadcast}
              aria-pressed={broadcast}
              onClick={onToggleBroadcast}
            />
          </>
        )}
        {compact && (
          <IconButton
            label="More pane actions"
            data-testid="pane-overflow"
            size="sm"
            icon={<MoreHorizontal size={14} />}
            active={broadcast}
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              setOverflowMenu({
                x: Math.max(8, Math.min(rect.left, window.innerWidth - 190)),
                y: rect.bottom + 4,
              });
            }}
          />
        )}
        <IconButton
          label="Split right"
          data-testid="pane-split-right"
          size="sm"
          icon={<PanelRight size={14} />}
          onClick={() => onSplit(paneId, "row")}
        />
        <IconButton
          label="Split down"
          data-testid="pane-split-down"
          size="sm"
          icon={<PanelBottom size={14} />}
          onClick={() => onSplit(paneId, "col")}
        />
        <IconButton
          label="Close pane"
          data-testid="pane-close"
          size="sm"
          icon={<X size={14} />}
          onClick={() => onClosePane(paneId)}
        />
      </div>

      {searchOpen && (
        <div className="term-pane__search" role="search" aria-label="Search scrollback">
          <Search size={13} aria-hidden="true" />
          <input
            ref={searchInputRef}
            data-testid="pane-search-input"
            className="term-pane__search-input mono"
            type="search"
            value={searchQuery}
            placeholder="Search…"
            aria-label="Search scrollback"
            onChange={(e) => {
              setSearchQuery(e.target.value);
              if (e.target.value) runSearch("next", e.target.value);
              else setSearchInfo("");
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                runSearch(e.shiftKey ? "previous" : "next", searchQuery);
              } else if (e.key === "Escape") {
                e.preventDefault();
                closeSearch();
              }
            }}
          />
          <span className="mono term-pane__search-info" aria-live="polite">
            {searchInfo}
          </span>
          <button
            type="button"
            className="term-pane__search-toggle"
            data-testid="pane-search-case"
            aria-pressed={caseSensitive}
            aria-label="Case sensitive search"
            title="Case sensitive search"
            onClick={() => {
              const next = !caseSensitive;
              setCaseSensitive(next);
              if (searchQuery) runSearch("next", searchQuery, next);
            }}
          >
            Aa
          </button>
          <IconButton
            label="Previous match"
            data-testid="pane-search-previous"
            size="sm"
            icon={<ChevronUp size={14} />}
            onClick={() => runSearch("previous", searchQuery)}
          />
          <IconButton
            label="Next match"
            data-testid="pane-search-next"
            size="sm"
            icon={<ChevronDown size={14} />}
            onClick={() => runSearch("next", searchQuery)}
          />
          <IconButton
            label="Close search"
            data-testid="pane-search-close"
            size="sm"
            icon={<X size={14} />}
            onClick={closeSearch}
          />
        </div>
      )}

      <div className="term-pane__host-wrap">
        <div ref={hostRef} data-testid="term-host" className="term-pane__host" />
        {pane.status === "connecting" && (
          <p className="term-pane__connecting mono" role="status">
            Connecting to {pane.serverName}…
          </p>
        )}
        {pane.errorMessage !== undefined && pane.exitReason === undefined && (
          <div
            className="term-banner term-banner--error"
            role="alert"
            data-testid="pane-error-banner"
          >
            <p>
              <strong>Couldn't open session.</strong>{" "}
              <span className="mono">{pane.errorMessage}</span>
            </p>
            <div className="term-banner__actions">
              <Button
                size="sm"
                variant="primary"
                data-testid="pane-retry"
                onClick={() => reconnectPane(paneId)}
              >
                Retry
              </Button>
              {pane.errorCode !== undefined &&
                EDIT_SERVER_CODES.has(pane.errorCode) && (
                  <Button
                    size="sm"
                    variant="secondary"
                    data-testid="pane-edit-server"
                    onClick={() => navigate({ name: "server", id: pane.serverId })}
                  >
                    Edit server
                  </Button>
                )}
            </div>
          </div>
        )}
        {pane.exitReason !== undefined && (
          <div
            className="term-banner term-banner--ended"
            role="status"
            data-testid="pane-ended-banner"
          >
            <p>
              <strong>
                Session ended — {pane.exitReason}
                {pane.exitCode !== undefined ? ` (exit ${pane.exitCode})` : ""}
              </strong>
              {pane.exitMessage ? (
                <span className="mono"> {pane.exitMessage}</span>
              ) : null}
            </p>
            <div className="term-banner__actions">
              <Button
                size="sm"
                variant="primary"
                data-testid="pane-reconnect"
                onClick={() => reconnectPane(paneId)}
              >
                Reconnect
              </Button>
            </div>
          </div>
        )}
        {ended && pane.errorMessage === undefined && pane.exitReason === undefined && (
          <div
            className="term-banner term-banner--error"
            role="alert"
            data-testid="pane-error-banner"
          >
            <p>
              <strong>Session failed.</strong>
            </p>
            <div className="term-banner__actions">
              <Button
                size="sm"
                variant="primary"
                data-testid="pane-retry"
                onClick={() => reconnectPane(paneId)}
              >
                Retry
              </Button>
            </div>
          </div>
        )}
      </div>

      <footer className="term-pane__status mono" data-testid="pane-status">
        <span>{pane.serverName}</span>
        <span aria-label={`State ${pane.status}`}>{pane.status}</span>
        <span>
          {pane.cols}×{pane.rows}
        </span>
        <span data-testid="pane-latency" aria-label="Last measured latency">
          {latencyMs !== null ? `${Math.round(latencyMs)} ms` : "—"}
        </span>
        {pane.unread && <span className="term-pane__unread">unread output</span>}
      </footer>

      {contextMenu && (
        <TermMenu
          x={contextMenu.x}
          y={contextMenu.y}
          label="Terminal context menu"
          testId="pane-context-menu"
          items={[
            {
              label: "Copy",
              testId: "context-copy",
              onSelect: () => void copyPaneSelection(paneId),
            },
            {
              label: "Paste",
              testId: "context-paste",
              onSelect: pasteFromClipboard,
            },
            {
              label: "Select all",
              testId: "context-select-all",
              onSelect: () => selectAllPane(paneId),
            },
            {
              label: "Clear",
              testId: "context-clear",
              onSelect: () => clearPane(paneId),
            },
          ]}
          onClose={() => setContextMenu(null)}
          onReturnFocus={() => focusPane(paneId)}
        />
      )}

      {overflowMenu && (
        <TermMenu
          x={overflowMenu.x}
          y={overflowMenu.y}
          label="More pane actions"
          testId="pane-overflow-menu"
          items={[
            {
              label: "Clear terminal",
              testId: "pane-menu-clear",
              onSelect: () => clearPane(paneId),
            },
            {
              label: "Copy selection",
              testId: "pane-menu-copy",
              onSelect: () => void copyPaneSelection(paneId),
            },
            {
              label: "Paste",
              testId: "pane-menu-paste",
              onSelect: pasteFromClipboard,
            },
            {
              label: "Decrease font size",
              testId: "pane-menu-font-decrease",
              onSelect: () => setPaneFontSize(paneId, adjustedFontSize(fontSize, -1)),
            },
            {
              label: "Increase font size",
              testId: "pane-menu-font-increase",
              onSelect: () => setPaneFontSize(paneId, adjustedFontSize(fontSize, 1)),
            },
            {
              label: "Reset font size",
              testId: "pane-menu-font-reset",
              onSelect: () => setPaneFontSize(paneId, null),
            },
            {
              label: `Broadcast input: ${broadcast ? "on" : "off"}`,
              testId: "pane-menu-broadcast",
              onSelect: onToggleBroadcast,
            },
          ]}
          onClose={() => setOverflowMenu(null)}
          onReturnFocus={() => focusPane(paneId)}
        />
      )}

      <Modal
        open={pendingPaste !== null}
        onClose={() => setPendingPaste(null)}
        title="Paste multiple lines?"
        footer={
          <>
            <Button variant="secondary" onClick={() => setPendingPaste(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              data-testid="paste-confirm"
              onClick={confirmPendingPaste}
            >
              Paste
            </Button>
          </>
        }
      >
        <p className="small muted">
          This clipboard contains multiple lines. Pasting will send every line to{" "}
          {pane.serverName} — press Enter in the shell as each line arrives.
        </p>
        <pre className="term-pane__paste-preview mono">
          {pendingPaste?.slice(0, 400)}
        </pre>
        <Checkbox
          checked={dontAskAgain}
          onChange={setDontAskAgain}
          label="Don't ask again this session"
        />
      </Modal>
    </section>
  );
}

export function statusKindForPane(
  pane: PaneState | undefined,
): "nominal" | "connecting" | "error" | "offline" {
  if (!pane) return "offline";
  switch (pane.status) {
    case "open":
      return "nominal";
    case "connecting":
      return "connecting";
    case "error":
      return "error";
    default:
      return "offline";
  }
}

/** Re-export for tests that import pane status helpers from here. */
export { adjustedFontSize };
