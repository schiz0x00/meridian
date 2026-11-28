import { useEffect } from "react";
import type { ReactNode } from "react";
import { useUiStore } from "../../state/ui";
import { Titlebar } from "./Titlebar";
import { Sidebar } from "./Sidebar";
import { StatusBar } from "./StatusBar";
import { CommandPalette } from "./CommandPalette";
import { Toasts } from "./Toasts";
import { GlobalLayer } from "./GlobalLayer";
import { useMediaMaxWidth } from "../../lib/hooks";
import { cn } from "../../lib/cn";

export interface AppShellProps {
  children: ReactNode;
}

export function AppShell({ children }: AppShellProps) {
  const collapsed = useUiStore((s) => s.sidebarCollapsed);
  const setSidebarCollapsed = useUiStore((s) => s.setSidebarCollapsed);
  const narrow = useMediaMaxWidth(1199);
  const overlay = useMediaMaxWidth(799);

  // Global keyboard: Cmd/Ctrl+K toggles palette.
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        useUiStore.getState().togglePalette();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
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
      <Toasts />
      <GlobalLayer />
    </div>
  );
}
