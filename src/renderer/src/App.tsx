import { useEffect } from "react";
import { APP_NAME } from "@shared/constants";
import { OrbitalMark } from "./components/ui/OrbitalMark";
import { Button } from "./components/ui/Button";
import { AppShell } from "./components/shell/AppShell";
import { useAlertsStore } from "./state/alerts";
import { useScriptsStore } from "./state/scripts";
import { useAppStore } from "./state/app";
import { useMetricsStore } from "./state/metrics";
import { useTunnelsStore } from "./state/tunnels";
import { useUiStore } from "./state/ui";
import { subscribeEvents } from "./state/events";
import { initTerminalManager } from "./lib/terminal-manager";
import { routeTitle, useRoute, type Route } from "./lib/router";
import { applyDocumentSettings, prefersDark } from "./lib/theme";
import { renderRoute } from "./pages";
import { NotFound } from "./pages/NotFound";

function pageTitle(route: Route, serverName?: string): string {
  if (route.name === "server" && serverName) return serverName;
  if (route.name === "notFound") return "Not found";
  return routeTitle(route);
}

export function App() {
  const status = useAppStore((s) => s.status);
  const snapshot = useAppStore((s) => s.snapshot);
  const error = useAppStore((s) => s.error);
  const refresh = useAppStore((s) => s.refresh);

  const route = useRoute();
  const setRoute = useUiStore((s) => s.setRoute);

  // Bootstrap once.
  useEffect(() => {
    void useAppStore.getState().refresh();
  }, []);

  // One event subscription.
  useEffect(() => subscribeEvents(), []);

  // Dropping files anywhere in the window must never navigate the
  // renderer (Chromium's default file-drop behaviour). The Files page
  // handles file drops it cares about in the bubble phase; these
  // listeners only prevent the default and never stop propagation, so
  // in-page handlers (editor, inputs) still receive their events.
  useEffect(() => {
    const prevent = (event: DragEvent): void => {
      event.preventDefault();
    };
    window.addEventListener("dragover", prevent);
    window.addEventListener("drop", prevent);
    return () => {
      window.removeEventListener("dragover", prevent);
      window.removeEventListener("drop", prevent);
    };
  }, []);

  // Load alert rules/history at start; kept live by events afterwards.
  useEffect(() => {
    void useAlertsStore.getState().load();
  }, []);

  // Load snippets + script history at start; kept live by events afterwards.
  useEffect(() => {
    void useScriptsStore.getState().load();
  }, []);

  // Load tunnels at start; kept live by tunnels:changed events afterwards.
  useEffect(() => {
    void useTunnelsStore.getState().load();
  }, []);

  // Load live metrics at start and whenever the server list changes.
  const serverIdsKey = snapshot?.servers.map((s) => s.id).join(",") ?? "";
  useEffect(() => {
    void useMetricsStore
      .getState()
      .loadSnapshot(serverIdsKey ? serverIdsKey.split(",") : []);
  }, [serverIdsKey]);

  // Terminal data subscription: once, before any session opens.
  useEffect(() => {
    initTerminalManager();
  }, []);

  // Keep ui store route in sync with the hash router.
  useEffect(() => {
    setRoute(route);
  }, [route, setRoute]);

  // Apply theme/density/reduce-motion; track OS color-scheme + motion changes.
  useEffect(() => {
    const settings = useAppStore.getState().snapshot?.settings;
    if (!settings) return;
    applyDocumentSettings(settings);

    const darkMq = window.matchMedia("(prefers-color-scheme: dark)");
    const motionMq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const reapply = (): void => {
      const current = useAppStore.getState().snapshot?.settings;
      if (current) applyDocumentSettings(current);
    };
    darkMq.addEventListener("change", reapply);
    motionMq.addEventListener("change", reapply);
    return () => {
      darkMq.removeEventListener("change", reapply);
      motionMq.removeEventListener("change", reapply);
    };
  }, [snapshot?.settings]);

  // Default theme before snapshot loads.
  useEffect(() => {
    if (!snapshot) {
      document.documentElement.dataset.theme = prefersDark() ? "dark" : "light";
    }
  }, [snapshot]);

  // Document title per route.
  useEffect(() => {
    const serverName =
      route.name === "server"
        ? snapshot?.servers.find((s) => s.id === route.id)?.name
        : undefined;
    const title = pageTitle(route, serverName);
    document.title = title === APP_NAME ? APP_NAME : `${title} · ${APP_NAME}`;
  }, [route, snapshot?.servers]);

  if (status === "loading") {
    return (
      <div className="splash" data-testid="splash">
        <div className="splash__inner">
          <OrbitalMark size={56} />
          <p className="splash__title">Starting Meridian…</p>
        </div>
      </div>
    );
  }

  if (status === "error" || !snapshot) {
    return (
      <div className="splash" data-testid="bootstrap-error">
        <div className="splash__inner">
          <OrbitalMark size={48} />
          <p className="splash__title">Couldn't start Meridian</p>
          <p className="splash__detail" role="alert">
            {error ?? "Unknown error"}
          </p>
          <Button variant="primary" onClick={() => void refresh()}>
            Retry
          </Button>
        </div>
      </div>
    );
  }

  return (
    <AppShell>
      <RouteView route={route} />
    </AppShell>
  );
}

function RouteView({ route }: { route: Route }) {
  if (route.name === "notFound") return <NotFound />;
  return renderRoute(route);
}
