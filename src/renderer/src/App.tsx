import { useEffect, useState } from "react";
import { APP_NAME, APP_TAGLINE } from "@shared/constants";
import type { BootstrapSnapshot, Settings, ThemeMode } from "@shared/types";
import { OrbitalMark } from "./OrbitalMark";

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; snapshot: BootstrapSnapshot }
  | { kind: "error"; message: string };

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function resolveTheme(theme: ThemeMode, systemDark: boolean): "dark" | "light" {
  if (theme === "system") return systemDark ? "dark" : "light";
  return theme === "light" ? "light" : "dark";
}

export function App() {
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia("(prefers-color-scheme: dark)").matches,
  );

  // Bootstrap.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const snapshot = await window.meridian.app.bootstrap();
        if (!cancelled) setState({ kind: "ready", snapshot });
      } catch (error) {
        if (!cancelled) setState({ kind: "error", message: errorMessage(error) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attempt]);

  // Track OS-level color scheme for theme: "system".
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => setSystemDark(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  // Keep settings in sync with main-process broadcasts.
  useEffect(() => {
    const off = window.meridian.onEvent((event) => {
      if (event.type === "settings:changed") {
        const settings: Settings = event.settings;
        setState((prev) =>
          prev.kind === "ready"
            ? { kind: "ready", snapshot: { ...prev.snapshot, settings } }
            : prev,
        );
      }
    });
    return off;
  }, []);

  const settings: Settings | null =
    state.kind === "ready" ? state.snapshot.settings : null;
  const theme = resolveTheme(settings?.theme ?? "dark", systemDark);
  const density = settings?.density ?? "comfortable";
  const reduceMotion = settings?.reduceMotion ?? false;

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    document.documentElement.dataset.density = density;
  }, [density]);

  useEffect(() => {
    document.documentElement.dataset.reduceMotion = String(reduceMotion);
  }, [reduceMotion]);

  useEffect(() => {
    document.title = APP_NAME;
  }, []);

  if (state.kind === "loading") {
    return (
      <div className="splash">
        <div className="splash__inner">
          <span className="spinner" aria-hidden="true" />
          <p className="splash__title">Starting Meridian…</p>
        </div>
      </div>
    );
  }

  if (state.kind === "error") {
    return (
      <div className="splash">
        <div className="splash__inner">
          <OrbitalMark size={48} />
          <p className="splash__title">Couldn't start Meridian</p>
          <p className="splash__detail" role="alert">
            {state.message}
          </p>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => {
              setState({ kind: "loading" });
              setAttempt((n) => n + 1);
            }}
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  const { snapshot } = state;

  return (
    <main className="landing">
      <section className="landing__brand" aria-label="Meridian">
        <span className="landing__mark">
          <OrbitalMark size={64} />
        </span>
        <h1 className="landing__wordmark">{APP_NAME}</h1>
        <p className="landing__tagline">{APP_TAGLINE}</p>

        <div className="landing__chips">
          <span className="chip">
            <span className="chip__label">version</span>
            <span className="chip__value mono">{snapshot.version}</span>
          </span>
          <span className="chip">
            <span className="chip__label">platform</span>
            <span className="chip__value mono">{snapshot.platform}</span>
          </span>
        </div>
      </section>

      <section className="status-card" aria-label="Workspace status">
        <header className="status-card__header">
          <span className="status-dot status-dot--nominal" aria-hidden="true" />
          <h2 className="status-card__title">Workspace ready</h2>
        </header>
        <p className="status-card__body">
          The secure shell is up. Your encrypted workspace is loaded and ready.
        </p>
        <dl className="status-card__counts">
          <div className="count">
            <dt className="micro-label">Servers</dt>
            <dd className="count__value mono">{snapshot.servers.length}</dd>
          </div>
          <div className="count">
            <dt className="micro-label">Keys</dt>
            <dd className="count__value mono">{snapshot.keys.length}</dd>
          </div>
          <div className="count">
            <dt className="micro-label">Secrets</dt>
            <dd className="count__value mono">{snapshot.secrets.mode}</dd>
          </div>
        </dl>
      </section>
    </main>
  );
}
