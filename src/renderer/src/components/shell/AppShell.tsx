import { useEffect } from "react";
import type { ReactNode } from "react";
import { useUiStore } from "../../state/ui";
import { Titlebar } from "./Titlebar";
import { Sidebar } from "./Sidebar";
import { StatusBar } from "./StatusBar";
import { CommandPalette } from "./CommandPalette";
import { ShortcutsDialog } from "./ShortcutsDialog";
import { Toasts } from "./Toasts";
import { GlobalLayer } from "./GlobalLayer";
import { useMediaMaxWidth } from "../../lib/hooks";
import { cn } from "../../lib/cn";
import {
  GO_CHORD_TIMEOUT_MS,
  chordFromEvent,
  findGoToShortcut,
  findShortcutByChord,
  isTerminalTarget,
  isTypingTarget,
  type EventTargetLike,
} from "../../lib/shortcuts";
import { navigate } from "../../lib/router";
import { useLockStore } from "../../state/lock";
import { AuthPromptDialog } from "../security/AuthPromptDialog";

export interface AppShellProps {
  children: ReactNode;
}

export function AppShell({ children }: AppShellProps) {
  const collapsed = useUiStore((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useUiStore((s) => s.setSidebarCollapsed);
  const narrow = useMediaMaxWidth(1199);
  const overlay = useMediaMaxWidth(799);

  // Global keyboard shortcuts, driven by lib/shortcuts registry.
  // Rules: nothing fires inside the terminal (it owns its keys);
  // single-key shortcuts (?, g-chords) never fire while typing in a
  // field, textarea, CodeMirror or other editable surface. Modifier
  // combos (palette/settings/lock) remain global escape hatches.
  useEffect(() => {
    let goPending = false;
    let goTimer: number | null = null;
    const clearGo = (): void => {
      goPending = false;
      if (goTimer !== null) {
        window.clearTimeout(goTimer);
        goTimer = null;
      }
    };

    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as EventTargetLike | null;
      if (isTerminalTarget(target)) return;

      const mod = event.ctrlKey || event.metaKey;
      const chord = chordFromEvent(event);
      if (chord === null) return;

      if (!mod) {
        if (isTypingTarget(target)) {
          clearGo();
          return;
        }
        if (chord === "?") {
          event.preventDefault();
          clearGo();
          useUiStore.getState().openShortcuts();
          return;
        }
        if (chord === "escape") return; // layers own Escape
        if (goPending) {
          const entry = findGoToShortcut(chord);
          clearGo();
          if (entry) {
            event.preventDefault();
            switch (entry.id) {
              case "go-overview":
                navigate({ name: "overview" });
                break;
              case "go-servers":
                navigate({ name: "servers" });
                break;
              case "go-alerts":
                navigate({ name: "alerts" });
                break;
              case "go-terminal":
                navigate({ name: "terminal" });
                break;
              case "go-files":
                navigate({ name: "files" });
                break;
              case "go-containers":
                navigate({ name: "containers" });
                break;
              case "go-processes":
                navigate({ name: "processes" });
                break;
              case "go-scripts":
                navigate({ name: "scripts" });
                break;
              case "go-tunnels":
                navigate({ name: "tunnels" });
                break;
              case "go-discovery":
                navigate({ name: "discovery" });
                break;
              case "go-keys":
                navigate({ name: "keys" });
                break;
              default:
                break;
            }
          }
          return;
        }
        if (chord === "g") {
          goPending = true;
          goTimer = window.setTimeout(clearGo, GO_CHORD_TIMEOUT_MS);
        }
        return;
      }

      // Modifier combos.
      const entry = findShortcutByChord(chord, "global");
      if (!entry) return;
      event.preventDefault();
      clearGo();
      switch (entry.id) {
        case "palette":
          useUiStore.getState().togglePalette();
          break;
        case "settings":
          navigate({ name: "settings" });
          break;
        case "lock-now":
          if (useLockStore.getState().status?.enabled) {
            void useLockStore
              .getState()
              .lockNow()
              .catch(() => undefined);
          }
          break;
        default:
          break;
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      clearGo();
    };
  }, []);

  // Icon rail for 1000-1199; overlay for <800 handled by CSS.
  const effectiveCollapsed = collapsed || (narrow && !overlay);

  return (
    <div
      className={cn(
        "app-shell",
        effectiveCollapsed && "app-shell--collapsed",
        overlay && "app-shell--overlay",
      )}
    >
      <Titlebar />
      <div className="app-body">
        <Sidebar collapsed={effectiveCollapsed} />
        {overlay && effectiveCollapsed === false && (
          <div
            className="sidebar-scrim"
            onMouseDown={() => setSidebarCollapsed(true)}
            aria-hidden="true"
          />
        )}
        <main className="app-content" id="main">
          <div className="app-content__inner">{children}</div>
        </main>
      </div>
      <StatusBar />
      <CommandPalette />
      <AuthPromptDialog />
      <ShortcutsDialog />
      <Toasts />
      <GlobalLayer />
    </div>
  );
}
