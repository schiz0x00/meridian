import { useEffect, useRef } from "react";
import { APP_NAME } from "@shared/constants";
import { OrbitalMark } from "./components/ui/OrbitalMark";
import { Button } from "./components/ui/Button";
import { AppShell } from "./components/shell/AppShell";
import { LockScreen } from "./components/shell/LockScreen";
import { SecretsUnlockScreen } from "./components/security/SecretsUnlockScreen";
import { useAlertsStore } from "./state/alerts";
import { useScriptsStore } from "./state/scripts";
import { useAssistantStore } from "./state/assistant";
import { useAppStore } from "./state/app";
import { useLockStore } from "./state/lock";
import { useSecretsStore } from "./state/secrets";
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

  const lockLoaded = useLockStore((s) => s.loaded);
  const locked = useLockStore((s) => Boolean(s.status?.locked));
  const secretsLoaded = useSecretsStore((s) => s.loaded);
  const secretsLocked = useSecretsStore((s) => Boolean(s.status?.locked));

  // Load the secret-store status first (T12a: the passphrase screen comes
  // before the app-lock screen), then the lock status, then bootstrap.
  // The bootstrap may be the redacted snapshot carrying either status.
  useEffect(() => {
    void (async () => {
      await useSecretsStore.getState().loadInitial();
      await useLockStore.getState().loadInitial();
      const snap = await useAppStore.getState().refresh();
      if (snap?.secrets) useSecretsStore.getState().applyStatus(snap.secrets);
      if (snap?.appLocked || useLockStore.getState().status?.locked) {
        if (snap?.lock) useLockStore.getState().applyStatus(snap.lock);
        else if (!useSecretsStore.getState().status?.locked) {
          useLockStore.getState().enterLocked();
        }
      }
    })();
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

  // Load alert rules/history at start and after unlock; kept live by events.
  useEffect(() => {
    if (!lockLoaded || locked || secretsLocked) return;
    void useAlertsStore.getState().load();
  }, [lockLoaded, locked, secretsLocked]);

  // Activity reporting for auto-lock: pointer/key/wheel, throttled in the
  // lock store to at most one lock.activity() per 15 s.
  useEffect(() => {
    const report = (): void => useLockStore.getState().reportActivity();
    const opts: AddEventListenerOptions = { passive: true };
    document.addEventListener("pointerdown", report, opts);
    document.addEventListener("keydown", report, opts);
    document.addEventListener("wheel", report, opts);
    return () => {
      document.removeEventListener("pointerdown", report);
      document.removeEventListener("keydown", report);
      document.removeEventListener("wheel", report);
    };
  }, []);

  // Load snippets + script history at start and after unlock; kept live
  // by events afterwards.
  useEffect(() => {
    if (!lockLoaded || locked || secretsLocked) return;
    void useScriptsStore.getState().load();
  }, [lockLoaded, locked, secretsLocked]);

  // Load tunnels at start and after unlock; kept live by tunnels:changed.
  useEffect(() => {
    if (!lockLoaded || locked || secretsLocked) return;
    void useTunnelsStore.getState().load();
  }, [lockLoaded, locked, secretsLocked]);

  // After an unlock, re-run the normal bootstrap and reload every store,
  // returning to the route the user was on (the hash never changed).
  const wasLockedRef = useRef(false);
  useEffect(() => {
    if (locked) {
      wasLockedRef.current = true;
      return;
    }
    if (wasLockedRef.current) {
      wasLockedRef.current = false;
      void useAppStore.getState().refresh();
      void useAlertsStore.getState().load();
    }
  }, [locked]);

  // After a passphrase unlock, re-read bootstrap (the redacted snapshot
  // becomes the full one); the data effects above re-run as secretsLocked
  // flips false. The secrets:state event handler also refreshes.
  const wasSecretsLockedRef = useRef(false);
  useEffect(() => {
    if (secretsLocked) {
      wasSecretsLockedRef.current = true;
      return;
    }
    if (wasSecretsLockedRef.current) {
      wasSecretsLockedRef.current = false;
      void useAppStore.getState().refresh();
    }
  }, [secretsLocked]);

  // Load assistant providers and conversations at start and after unlock.
  useEffect(() => {
    if (!lockLoaded || locked || secretsLocked) return;
    void useAssistantStore.getState().load();
  }, [lockLoaded, locked, secretsLocked]);

  // Load live metrics at start and whenever the server list changes.
  const serverIdsKey = snapshot?.servers.map((s) => s.id).join(",") ?? "";
  useEffect(() => {
    if (!lockLoaded || locked || secretsLocked) return;
    void useMetricsStore
      .getState()
      .loadSnapshot(serverIdsKey ? serverIdsKey.split(",") : []);
  }, [serverIdsKey, lockLoaded, locked, secretsLocked]);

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

  // Document title per route (locked: a generic title, no page/server names).
  useEffect(() => {
    if (locked || secretsLocked) {
      document.title = `Locked · ${APP_NAME}`;
      return;
    }
    const serverName =
      route.name === "server"
        ? snapshot?.servers.find((s) => s.id === route.id)?.name
        : undefined;
    const title = pageTitle(route, serverName);
    document.title = title === APP_NAME ? APP_NAME : `${title} · ${APP_NAME}`;
  }, [route, snapshot?.servers, locked, secretsLocked]);

  // T12a: while the secret store needs a passphrase, only that screen
  // renders — it comes before the app-lock screen (store unlocks first).
  if (secretsLoaded && secretsLocked) {
    return <SecretsUnlockScreen />;
  }

  // While locked (or before the lock status has loaded) the shell and all
  // data views stay unmounted; only the window frame + lock screen render.
  // Before lockLoaded we still show the splash when nothing is ready.
  if (locked) {
    return <LockScreen />;
  }

  if (!lockLoaded && status === "loading") {
    return (
      <div className="splash" data-testid="splash">
        <div className="splash__inner">
          <OrbitalMark size={56} />
          <p className="splash__title">Starting Meridian…</p>
        </div>
      </div>
    );
  }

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
