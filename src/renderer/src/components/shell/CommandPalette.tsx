import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Cable,
  Container,
  Cpu,
  Download,
  Folder,
  KeyRound,
  LayoutDashboard,
  Moon,
  RefreshCw,
  ScrollText,
  Search,
  Server,
  Settings,
  Sparkles,
  Terminal,
  Upload,
  Wrench,
  Bell,
  Shield,
  Database,
  Info,
  Network,
  History,
  Keyboard,
  Radio,
} from "lucide-react";
import { useAppStore } from "../../state/app";
import { useScriptsStore } from "../../state/scripts";
import { useLockStore } from "../../state/lock";
import { useUiStore } from "../../state/ui";
import { useFocusTrap, useRestoreFocus } from "../../lib/hooks";
import { fuzzyMatch, highlightSegments } from "../../lib/fuzzy";
import { SETTINGS_SECTIONS, navigate, type Route } from "../../lib/router";
import { nextThemeMode } from "../../lib/theme";
import {
  runExportConfig,
  runImportConfig,
  runOpenLogFolder,
} from "../../lib/backup-actions";
import type { ServerSnapshot } from "@shared/types";

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: React.ReactNode;
  run: () => void;
}

const SECTION_ICON: Record<string, React.ReactNode> = {
  appearance: <Moon size={15} />,
  monitoring: <ActivityIcon />,
  terminal: <Terminal size={15} />,
  security: <Shield size={15} />,
  notifications: <Bell size={15} />,
  network: <Network size={15} />,
  assistant: <Sparkles size={15} />,
  data: <Database size={15} />,
  logs: <ScrollText size={15} />,
  about: <Info size={15} />,
};

function ActivityIcon() {
  return <Cpu size={15} />;
}

function sectionLabel(section: string): string {
  return section.charAt(0).toUpperCase() + section.slice(1);
}

export function CommandPalette() {
  const open = useUiStore((s) => s.paletteOpen);
  const closePalette = useUiStore((s) => s.closePalette);
  const close = (): void => {
    setQuery("");
    setActiveIndex(0);
    closePalette();
  };
  const snapshot = useAppStore((s) => s.snapshot);
  const snippets = useScriptsStore((s) => s.snippets);
  const requestSelectSnippet = useUiStore((s) => s.requestSelectSnippet);
  const refresh = useAppStore((s) => s.refresh);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const passcodeEnabled = useLockStore((s) => Boolean(s.status?.enabled));

  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useFocusTrap(dialogRef, open);
  useRestoreFocus(open);

  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [];

    const go = (
      label: string,
      route: Route,
      icon: React.ReactNode,
      hint?: string,
    ): void => {
      list.push({
        id: `nav-${label}`,
        group: "Navigate",
        label,
        hint,
        icon,
        run: () => {
          navigate(route);
        },
      });
    };

    go("Overview", { name: "overview" }, <LayoutDashboard size={15} />, "Fleet");
    go("Servers", { name: "servers" }, <Server size={15} />, "Fleet");
    go("Alerts", { name: "alerts" }, <Bell size={15} />, "Fleet");
    go("Terminal", { name: "terminal" }, <Terminal size={15} />, "Operate");
    go("Files", { name: "files" }, <Folder size={15} />, "Operate");
    go("Containers", { name: "containers" }, <Container size={15} />, "Operate");
    go("Processes", { name: "processes" }, <Cpu size={15} />, "Operate");
    go("Scripts", { name: "scripts" }, <Wrench size={15} />, "Operate");
    go("Tunnels", { name: "tunnels" }, <Cable size={15} />, "Operate");
    go("Assistant", { name: "assistant" }, <Sparkles size={15} />, "Tools");
    go("Keys", { name: "keys" }, <KeyRound size={15} />, "Tools");
    go("Settings", { name: "settings" }, <Settings size={15} />, "Tools");
    go("Logs", { name: "logs" }, <ScrollText size={15} />, "Tools");
    go("Discovery", { name: "discovery" }, <Radio size={15} />, "Tools");

    // Servers
    const servers: ServerSnapshot[] = snapshot?.servers ?? [];
    for (const server of servers) {
      list.push({
        id: `server-${server.id}`,
        group: "Servers",
        label: server.name,
        hint: `${server.host}:${server.port}`,
        icon: <Server size={15} />,
        run: () => navigate({ name: "server", id: server.id }),
      });
    }

    // Snippets: open the Scripts page with the snippet selected.
    for (const snippet of snippets) {
      list.push({
        id: `snippet-${snippet.id}`,
        group: "Snippets",
        label: `Run snippet: ${snippet.name}`,
        hint: snippet.tags.length > 0 ? snippet.tags.join(", ") : "Snippet",
        icon: <Wrench size={15} />,
        run: () => requestSelectSnippet(snippet.id),
      });
    }

    // Settings sections
    for (const section of SETTINGS_SECTIONS) {
      list.push({
        id: `settings-${section}`,
        group: "Settings",
        label: `Settings · ${sectionLabel(section)}`,
        hint: `#/settings/${section}`,
        icon: SECTION_ICON[section] ?? <Settings size={15} />,
        run: () => navigate({ name: "settings", section }),
      });
    }

    list.push({
      id: "action-assistant-new",
      group: "Actions",
      label: "New assistant conversation",
      hint: "Assistant",
      icon: <Sparkles size={15} />,
      run: () => useUiStore.getState().requestNewAssistant(),
    });

    // Actions
    list.push({
      id: "action-shortcuts",
      group: "Actions",
      label: "Keyboard shortcuts",
      hint: "?",
      icon: <Keyboard size={15} />,
      run: () => useUiStore.getState().openShortcuts(),
    });
    list.push({
      id: "action-refresh",
      group: "Actions",
      label: "Refresh all",
      icon: <RefreshCw size={15} />,
      run: () => void refresh(),
    });
    list.push({
      id: "action-theme",
      group: "Actions",
      label: "Toggle theme",
      icon: <Moon size={15} />,
      run: () => {
        const current = snapshot?.settings.theme ?? "dark";
        void updateSettings({ theme: nextThemeMode(current) });
      },
    });
    list.push({
      id: "action-export",
      group: "Actions",
      label: "Export config",
      icon: <Download size={15} />,
      run: () => void runExportConfig(),
    });
    list.push({
      id: "action-import",
      group: "Actions",
      label: "Import config",
      icon: <Upload size={15} />,
      run: () => void runImportConfig("merge"),
    });
    list.push({
      id: "action-logs",
      group: "Actions",
      label: "Open log folder",
      icon: <Folder size={15} />,
      run: () => void runOpenLogFolder(),
    });
    list.push({
      id: "action-open-logs",
      group: "Actions",
      label: "Open logs",
      icon: <History size={15} />,
      run: () => navigate({ name: "logs" }),
    });
    if (passcodeEnabled) {
      list.push({
        id: "action-lock-now",
        group: "Actions",
        label: "Lock now",
        icon: <Shield size={15} />,
        run: () =>
          void useLockStore
            .getState()
            .lockNow()
            .catch(() => undefined),
      });
    }

    return list;
  }, [
    snapshot,
    refresh,
    updateSettings,
    snippets,
    requestSelectSnippet,
    passcodeEnabled,
  ]);

  const results = useMemo(() => {
    const q = query.trim();
    const scored = items
      .map((item) => {
        const labelMatch = fuzzyMatch(q, item.label);
        const hintMatch = item.hint ? fuzzyMatch(q, item.hint) : null;
        const best =
          hintMatch && hintMatch.score > labelMatch.score ? hintMatch : labelMatch;
        return { item, match: best, labelMatch };
      })
      .filter((e) => e.match.match);
    scored.sort((a, b) => b.match.score - a.match.score);
    return scored;
  }, [items, query]);

  // group results
  const grouped = useMemo(() => {
    const map = new Map<string, typeof results>();
    for (const r of results) {
      const arr = map.get(r.item.group) ?? [];
      arr.push(r);
      map.set(r.item.group, arr);
    }
    return Array.from(map.entries());
  }, [results]);

  const activeCount = results.length;
  const clampedActive = activeCount === 0 ? 0 : Math.min(activeIndex, activeCount - 1);

  const runItem = (index: number): void => {
    const entry = results[index];
    if (!entry) return;
    close();
    entry.item.run();
  };

  const onKeyDown = (event: React.KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((i) =>
        activeCount === 0 ? 0 : (Math.min(i, activeCount - 1) + 1) % activeCount,
      );
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((i) =>
        results.length === 0 ? 0 : (i - 1 + results.length) % results.length,
      );
    } else if (event.key === "Enter") {
      event.preventDefault();
      runItem(clampedActive);
    }
  };

  // scroll active into view
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(
      `[data-palette-index="${clampedActive}"]`,
    );
    el?.scrollIntoView({ block: "nearest" });
  }, [clampedActive]);

  if (!open) return null;

  // flattened index map for active highlighting
  let runningIndex = -1;

  return createPortal(
    <div className="palette-root" role="presentation">
      <div className="palette__backdrop" onMouseDown={close} />
      <div
        ref={dialogRef}
        className="palette"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <div className="palette__search">
          <Search size={16} aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            className="palette__input"
            placeholder="Search navigation, servers, settings, actions…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            aria-label="Search commands"
            aria-activedescendant={
              results[activeIndex] ? `palette-item-${activeIndex}` : undefined
            }
            aria-controls="palette-list"
            role="combobox"
            aria-expanded="true"
          />
          <kbd className="kbd">Esc</kbd>
        </div>

        <div
          className="palette__list"
          id="palette-list"
          role="listbox"
          aria-label="Results"
          ref={listRef}
        >
          {results.length === 0 && <div className="palette__empty">No matches</div>}
          {grouped.map(([group, entries]) => (
            <div className="palette__group" key={group}>
              <div className="palette__group-label micro-label">{group}</div>
              {entries.map((entry) => {
                runningIndex += 1;
                const index = runningIndex;
                const active = index === clampedActive;
                const segments = highlightSegments(
                  entry.item.label,
                  entry.labelMatch.indices,
                );
                return (
                  <button
                    key={entry.item.id}
                    type="button"
                    role="option"
                    id={`palette-item-${index}`}
                    data-palette-index={index}
                    aria-selected={active}
                    className={`palette__item ${active ? "palette__item--active" : ""}`}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => runItem(index)}
                  >
                    <span className="palette__item-icon" aria-hidden="true">
                      {entry.item.icon}
                    </span>
                    <span className="palette__item-label">
                      {segments.map((seg, i) => (
                        <span
                          key={i}
                          className={seg.match ? "palette__match" : undefined}
                        >
                          {seg.text}
                        </span>
                      ))}
                    </span>
                    {entry.item.hint && (
                      <span className="palette__item-hint mono">{entry.item.hint}</span>
                    )}
                  </button>
                );
              })}
            </div>
          ))}
        </div>

        <div className="palette__footer muted">
          <span>
            <kbd className="kbd">↑</kbd>
            <kbd className="kbd">↓</kbd> navigate
          </span>
          <span>
            <kbd className="kbd">↵</kbd> select
          </span>
          <span>
            <kbd className="kbd">esc</kbd> close
          </span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
