import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Info,
  Monitor,
  Network,
  Palette,
  ScrollText,
  Shield,
  Bell,
  Database,
  Terminal as TerminalIcon,
  type LucideIcon,
} from "lucide-react";
import type { ThemeMode, Density } from "@shared/types";
import type { SettingsPatch } from "@shared/schemas";
import { listTerminalThemes } from "@shared/terminal-themes";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { SectionHeader } from "../components/ui/SectionHeader";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { Switch } from "../components/ui/Switch";
import { Select } from "../components/ui/Select";
import { Field } from "../components/ui/Field";
import { Input } from "../components/ui/Input";
import { Chip } from "../components/ui/Chip";
import { useAppStore } from "../state/app";
import {
  navigate,
  SETTINGS_SECTIONS,
  isSettingsSection,
  type SettingsSection,
} from "../lib/router";
import { PasscodeSettings } from "../components/security/PasscodeSettings";
import { QuickKeyEditor } from "../components/terminal/QuickKeyEditor";
import { BackupSettings } from "../components/security/BackupSettings";
import { ProviderManager } from "../components/assistant/ProviderManager";
import { SkillsCard } from "../components/assistant/SkillsCard";
import { ProxyProfiles } from "../components/settings/ProxyProfiles";
import { useAssistantStore } from "../state/assistant";
import { useUiStore } from "../state/ui";
import { Sparkles } from "lucide-react";
import { Logs } from "./Logs";

const SECTION_META: Record<
  SettingsSection,
  { label: string; icon: LucideIcon; description: string }
> = {
  appearance: {
    label: "Appearance",
    icon: Palette,
    description: "Theme, density, motion.",
  },
  monitoring: {
    label: "Monitoring",
    icon: Monitor,
    description: "Collection interval and history.",
  },
  terminal: {
    label: "Terminal",
    icon: TerminalIcon,
    description: "Fonts, theme, cursor.",
  },
  security: {
    label: "Security",
    icon: Shield,
    description: "Passcode and auto-lock for the running app.",
  },
  notifications: {
    label: "Notifications",
    icon: Bell,
    description: "Alert, script and desktop toggles.",
  },
  network: { label: "Network", icon: Network, description: "Proxy profiles." },
  assistant: {
    label: "Assistant",
    icon: Sparkles,
    description: "AI providers and privacy.",
  },
  data: {
    label: "Data",
    icon: Database,
    description: "Export and import configuration.",
  },
  logs: { label: "Logs", icon: ScrollText, description: "Application logs." },
  about: { label: "About", icon: Info, description: "Version, platform, secrets." },
};

const FONT_FAMILIES = [
  "JetBrains Mono Variable",
  "JetBrains Mono",
  "SF Mono",
  "Menlo",
  "Consolas",
  "ui-monospace",
  "monospace",
];

export function Settings({ section }: { section?: string }) {
  const activeSection: SettingsSection =
    section && isSettingsSection(section) ? section : "appearance";

  // Sync invalid section to a valid one.
  useEffect(() => {
    if (section !== undefined && !isSettingsSection(section)) {
      navigate({ name: "settings", section: "appearance" });
    }
  }, [section]);

  return (
    <Page transitionKey={`settings-${activeSection}`}>
      <PageHeader
        eyebrow="Settings"
        title="Settings"
        subtitle={SECTION_META[activeSection].description}
      />
      <div className="page__body settings-layout">
        <nav className="settings-nav" aria-label="Settings sections">
          {SETTINGS_SECTIONS.map((s) => {
            const meta = SECTION_META[s];
            const Icon = meta.icon;
            return (
              <button
                key={s}
                type="button"
                className={`settings-nav__item ${s === activeSection ? "settings-nav__item--active" : ""}`}
                aria-current={s === activeSection ? "page" : undefined}
                onClick={() => navigate({ name: "settings", section: s })}
              >
                <Icon size={16} aria-hidden="true" />
                <span>{meta.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="settings-content">
          {activeSection === "appearance" && <AppearanceSection />}
          {activeSection === "monitoring" && <MonitoringSection />}
          {activeSection === "terminal" && <TerminalSection />}
          {activeSection === "security" && <SecuritySection />}
          {activeSection === "notifications" && <NotificationsSection />}
          {activeSection === "network" && <NetworkSection />}
          {activeSection === "assistant" && <AssistantSection />}
          {activeSection === "data" && <DataSection />}
          {activeSection === "logs" && <LogsSection />}
          {activeSection === "about" && <AboutSection />}
        </div>
      </div>
    </Page>
  );
}

/* -------------------------------------------------------------------------- */
/* Save-state wrapper                                                          */
/* -------------------------------------------------------------------------- */

function useSavedFlag() {
  const [saved, setSaved] = useState(false);
  const timer = useRef<number | null>(null);
  const flash = (): void => {
    setSaved(true);
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setSaved(false), 1600);
  };
  useEffect(
    () => () => {
      if (timer.current) window.clearTimeout(timer.current);
    },
    [],
  );
  return { saved, flash };
}

function SavedIndicator({ saved }: { saved: boolean }) {
  return (
    <span
      className={`saved-indicator ${saved ? "saved-indicator--on" : ""}`}
      aria-live="polite"
    >
      {saved ? (
        <>
          <Check size={13} /> Saved
        </>
      ) : (
        <span className="muted small">Changes save automatically</span>
      )}
    </span>
  );
}

function useUpdate() {
  const updateSettings = useAppStore((s) => s.updateSettings);
  const { saved, flash } = useSavedFlag();
  const push = async (patch: SettingsPatch): Promise<void> => {
    const ok = await updateSettings(patch);
    if (ok) flash();
  };
  return { push, saved };
}

/* -------------------------------------------------------------------------- */
/* Appearance                                                                  */
/* -------------------------------------------------------------------------- */

function AppearanceSection() {
  const settings = useAppStore((s) => s.snapshot?.settings);
  const { push, saved } = useUpdate();
  if (!settings) return null;

  return (
    <Card>
      <SectionHeader
        eyebrow="Appearance"
        title="Theme & layout"
        actions={<SavedIndicator saved={saved} />}
      />
      <div className="settings-form">
        <Field label="Theme" help="System follows your OS color scheme.">
          {(p) => (
            <Select
              {...p}
              label="Theme"
              hideLabel
              value={settings.theme}
              onChange={(v) => void push({ theme: v as ThemeMode })}
              options={[
                { value: "system", label: "System" },
                { value: "light", label: "Light" },
                { value: "dark", label: "Dark" },
              ]}
            />
          )}
        </Field>

        <Field label="Density" help="Comfortable (44px rows) or compact (34px rows).">
          {(p) => (
            <Select
              {...p}
              label="Density"
              hideLabel
              value={settings.density}
              onChange={(v) => void push({ density: v as Density })}
              options={[
                { value: "comfortable", label: "Comfortable" },
                { value: "compact", label: "Compact" },
              ]}
            />
          )}
        </Field>

        <div className="settings-row">
          <div>
            <div className="field__label">Reduce motion</div>
            <div className="field__help">Disable animations and transitions.</div>
          </div>
          <Switch
            checked={settings.reduceMotion}
            onChange={(v) => void push({ reduceMotion: v })}
            aria-label="Reduce motion"
          />
        </div>

        <div className="settings-row">
          <div>
            <div className="field__label">Show tray icon</div>
            <div className="field__help">
              Show a system-tray icon with a fleet status summary.
            </div>
          </div>
          <Switch
            checked={settings.tray?.showIcon ?? false}
            onChange={(v) =>
              void push({
                tray: {
                  showIcon: v,
                  keepRunningInTray: settings.tray?.keepRunningInTray ?? false,
                },
              })
            }
            aria-label="Show tray icon"
          />
        </div>

        <div className="settings-row">
          <div>
            <div className="field__label">
              Keep running in the tray when the window is closed
            </div>
            <div className="field__help">
              Closing the window hides it and monitoring continues. Quit from the tray
              or the app menu to exit. Needs the tray icon; without one, closing the
              window quits.
            </div>
          </div>
          <Switch
            disabled={!(settings.tray?.showIcon ?? false)}
            checked={
              (settings.tray?.showIcon ?? false) &&
              (settings.tray?.keepRunningInTray ?? false)
            }
            onChange={(v) =>
              void push({
                tray: {
                  showIcon: settings.tray?.showIcon ?? false,
                  keepRunningInTray: v,
                },
              })
            }
            aria-label="Keep running in the tray when the window is closed"
          />
        </div>
      </div>
    </Card>
  );
}

/* -------------------------------------------------------------------------- */
/* Monitoring                                                                  */
/* -------------------------------------------------------------------------- */

function MonitoringSection() {
  const settings = useAppStore((s) => s.snapshot?.settings);
  const monitoring = useAppStore((s) => s.snapshot?.monitoring);
  const { push, saved } = useUpdate();
  if (!settings) return null;
  const m = settings.monitoring;

  return (
    <Card>
      <SectionHeader
        eyebrow="Monitoring"
        title="Collection"
        actions={<SavedIndicator saved={saved} />}
      />
      <div className="settings-form">
        <Field label="Interval" help="Seconds between samples.">
          {(p) => (
            <Select
              {...p}
              label="Interval"
              hideLabel
              testId="monitoring-interval"
              value={String(m.intervalSeconds)}
              onChange={(v) =>
                void push({ monitoring: { intervalSeconds: Number(v) } })
              }
              options={[2, 5, 10, 30, 60].map((n) => ({
                value: String(n),
                label: `${n}s`,
              }))}
            />
          )}
        </Field>

        <div className="settings-row">
          <div>
            <div className="field__label">Pause when hidden</div>
            <div className="field__help">
              Stop collecting while the window is hidden.
            </div>
          </div>
          <Switch
            checked={m.pauseWhenHidden}
            onChange={(v) => void push({ monitoring: { pauseWhenHidden: v } })}
            aria-label="Pause when hidden"
          />
        </div>

        <Field
          label="History points"
          help="In-memory samples kept per server (min 60)."
        >
          {(p) => (
            <Input
              {...p}
              type="number"
              min={60}
              max={10000}
              value={m.historyPoints}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v) && v >= 60)
                  void push({ monitoring: { historyPoints: Math.round(v) } });
              }}
            />
          )}
        </Field>

        <div className="settings-note muted small">
          Monitoring state:{" "}
          {monitoring?.active ? (monitoring.paused ? "paused" : "on") : "off"} ·{" "}
          {monitoring?.serversMonitored ?? 0} servers monitored.
        </div>
      </div>
    </Card>
  );
}

/* -------------------------------------------------------------------------- */
/* Terminal                                                                    */
/* -------------------------------------------------------------------------- */

function TerminalSection() {
  const settings = useAppStore((s) => s.snapshot?.settings);
  const snippetsStored = useAppStore((s) => s.snapshot?.snippets);
  const snippets = snippetsStored ?? [];
  const { push, saved } = useUpdate();
  const themes = useMemo(() => listTerminalThemes(), []);
  if (!settings) return null;
  const t = settings.terminal;
  const activeTheme = themes.find((th) => th.id === t.themeId) ?? themes[0]!;

  return (
    <>
      <Card>
        <SectionHeader
          eyebrow="Terminal"
          title="Appearance"
          actions={<SavedIndicator saved={saved} />}
        />
        <div className="settings-form">
          <Field label="Font family">
            {(p) => (
              <Select
                {...p}
                label="Font family"
                hideLabel
                value={t.fontFamily}
                onChange={(v) => void push({ terminal: { fontFamily: v } })}
                options={FONT_FAMILIES.map((f) => ({ value: f, label: f }))}
                searchThreshold={99}
              />
            )}
          </Field>

          <Field label="Font size" help="6–40 px.">
            {(p) => (
              <Input
                {...p}
                type="number"
                min={6}
                max={40}
                value={t.fontSize}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v) && v >= 6 && v <= 40)
                    void push({ terminal: { fontSize: Math.round(v) } });
                }}
              />
            )}
          </Field>

          <Field
            label="Terminal theme"
            help="Applies immediately to every open terminal."
          >
            {(p) => (
              <span data-testid="settings-terminal-theme">
                <Select
                  {...p}
                  label="Terminal theme"
                  hideLabel
                  value={t.themeId}
                  onChange={(v) => void push({ terminal: { themeId: v } })}
                  options={themes.map((th) => ({
                    value: th.id,
                    label: th.name,
                    description: th.family,
                  }))}
                  searchThreshold={6}
                />
              </span>
            )}
          </Field>

          <Field label="Cursor style">
            {(p) => (
              <Select
                {...p}
                label="Cursor style"
                hideLabel
                value={t.cursorStyle}
                onChange={(v) =>
                  void push({
                    terminal: { cursorStyle: v as "block" | "bar" | "underline" },
                  })
                }
                options={[
                  { value: "block", label: "Block" },
                  { value: "bar", label: "Bar" },
                  { value: "underline", label: "Underline" },
                ]}
              />
            )}
          </Field>

          <div className="settings-row">
            <div>
              <div className="field__label">Cursor blink</div>
            </div>
            <Switch
              checked={t.cursorBlink}
              onChange={(v) => void push({ terminal: { cursorBlink: v } })}
              aria-label="Cursor blink"
            />
          </div>

          <Field label="Scrollback" help="Lines retained (0–200000).">
            {(p) => (
              <Input
                {...p}
                type="number"
                min={0}
                max={200000}
                value={t.scrollback}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v) && v >= 0)
                    void push({ terminal: { scrollback: Math.round(v) } });
                }}
              />
            )}
          </Field>

          {/* Live preview */}
          <div className="term-preview" aria-label="Terminal preview">
            <div className="term-preview__bar">
              <span className="status-dot status-dot--nominal" aria-hidden="true" />
              <span className="mono small">preview</span>
            </div>
            <div
              className="term-preview__screen mono"
              style={{
                background: activeTheme.theme.background ?? "#08090B",
                color: activeTheme.theme.foreground ?? "#F3F1EC",
                fontFamily: `"${t.fontFamily}", monospace`,
                fontSize: t.fontSize,
              }}
            >
              <div>
                <span style={{ color: activeTheme.theme.green ?? "#57D6B2" }}>$</span>{" "}
                ssh deploy@edge-01 -p 22
              </div>
              <div>
                <span style={{ color: activeTheme.theme.blue ?? "#72A7FF" }}>→</span>{" "}
                Connected to edge-01
              </div>
              <div>
                <span style={{ color: activeTheme.theme.yellow ?? "#F5B544" }}>!</span>{" "}
                No telemetry yet
              </div>
              <div>
                <span style={{ color: activeTheme.theme.cursor ?? "#FF6B3D" }}>
                  {t.cursorStyle === "block"
                    ? "█"
                    : t.cursorStyle === "bar"
                      ? "▏"
                      : "▁"}
                </span>
              </div>
            </div>
            <div className="term-preview__swatches">
              {(
                [
                  "background",
                  "foreground",
                  "cursor",
                  "red",
                  "green",
                  "yellow",
                  "blue",
                  "magenta",
                  "cyan",
                ] as const
              ).map((k) => {
                const color = activeTheme.theme[k];
                return color ? (
                  <span
                    key={k}
                    className="swatch"
                    style={{ background: color }}
                    title={`${k}: ${color}`}
                  />
                ) : null;
              })}
            </div>
          </div>
        </div>
      </Card>
      <Card>
        <SectionHeader
          eyebrow="Terminal"
          title="Quick keys & notifications"
          actions={<SavedIndicator saved={saved} />}
        />
        <div className="settings-form">
          <QuickKeyEditor
            quickKeys={t.quickKeys ?? []}
            snippets={snippets}
            onChange={(quickKeys) => void push({ terminal: { quickKeys } })}
          />
          <div className="settings-row">
            <div>
              <div className="field__label">OSC notifications</div>
              <div className="field__help">
                Show a toast (and a native notification when unfocused) when a remote
                application sends OSC 9 or OSC 777.
              </div>
            </div>
            <Switch
              checked={t.oscNotifications ?? true}
              onChange={(v) => void push({ terminal: { oscNotifications: v } })}
              aria-label="OSC notifications"
            />
          </div>
        </div>
      </Card>
    </>
  );
}

/* -------------------------------------------------------------------------- */
/* Security                                                                    */
/* -------------------------------------------------------------------------- */

function SecuritySection() {
  const settings = useAppStore((s) => s.snapshot?.settings);
  if (!settings) return null;

  return (
    <Card>
      <SectionHeader eyebrow="Security" title="App lock" />
      <PasscodeSettings />
    </Card>
  );
}

/* -------------------------------------------------------------------------- */
/* Notifications                                                               */
/* -------------------------------------------------------------------------- */

function NotificationsSection() {
  const settings = useAppStore((s) => s.snapshot?.settings);
  const { push, saved } = useUpdate();
  if (!settings) return null;
  const n = settings.notifications;

  return (
    <Card>
      <SectionHeader
        eyebrow="Notifications"
        title="Alerts"
        actions={<SavedIndicator saved={saved} />}
      />
      <div className="settings-form">
        <div className="settings-row">
          <div>
            <div className="field__label">Alerts</div>
            <div className="field__help">Notify when alert rules fire.</div>
          </div>
          <Switch
            checked={n.alerts}
            onChange={(v) => void push({ notifications: { alerts: v } })}
            aria-label="Alert notifications"
          />
        </div>
        <div className="settings-row">
          <div>
            <div className="field__label">Scripts</div>
            <div className="field__help">Notify when script runs finish.</div>
          </div>
          <Switch
            checked={n.scripts}
            onChange={(v) => void push({ notifications: { scripts: v } })}
            aria-label="Script notifications"
          />
        </div>
        <div className="settings-row">
          <div>
            <div className="field__label">Notify when an alert resolves</div>
            <div className="field__help">
              Show a desktop notification when an alert clears.
            </div>
          </div>
          <Switch
            checked={n.alertResolved ?? false}
            onChange={(v) => void push({ notifications: { alertResolved: v } })}
            aria-label="Notify when an alert resolves"
          />
        </div>
        <div className="settings-row">
          <div>
            <div className="field__label">
              Script batch finished (window not focused)
            </div>
            <div className="field__help">
              Notify when a script batch finishes while Meridian is not focused.
            </div>
          </div>
          <Switch
            checked={n.scriptsUnfocused ?? false}
            onChange={(v) => void push({ notifications: { scriptsUnfocused: v } })}
            aria-label="Notify when a script batch finishes while the window is not focused"
          />
        </div>
        <div className="settings-row">
          <div>
            <div className="field__label">Desktop</div>
            <div className="field__help">Show OS-level notifications.</div>
          </div>
          <Switch
            checked={n.desktop}
            onChange={(v) => void push({ notifications: { desktop: v } })}
            aria-label="Desktop notifications"
          />
        </div>
      </div>
    </Card>
  );
}

/* -------------------------------------------------------------------------- */
/* Network                                                                     */
/* -------------------------------------------------------------------------- */

function NetworkSection() {
  return <ProxyProfiles />;
}

/* -------------------------------------------------------------------------- */
/* Assistant                                                                   */
/* -------------------------------------------------------------------------- */

function AssistantSection() {
  const settings = useAppStore((s) => s.snapshot?.settings);
  const providers = useAssistantStore((s) => s.providers);
  const loadProviders = useAssistantStore((s) => s.load);
  const { push } = useUpdate();
  const [providersOpen, setProvidersOpen] = useState(false);

  useEffect(() => {
    void loadProviders();
  }, [loadProviders]);

  if (!settings) return null;
  const defaultProviderId = settings.assistant.defaultProviderId ?? "";

  return (
    <>
      <Card>
        <SectionHeader eyebrow="Assistant" title="AI providers" />
        <div className="settings-form">
          <p className="muted small" data-testid="assistant-privacy-note">
            When you send a message, the provider you selected receives your messages in
            this conversation, tool results you approve (such as command output and file
            contents), and the names of the servers in scope. Nothing is sent to the
            provider until you send a message, and commands and file reads always need
            your approval before they run.
          </p>
          <Field
            label="Default provider"
            help="Used when a new conversation does not choose one. You can also set it from each provider in the manager."
          >
            {(p) => (
              <span data-testid="assistant-default-provider">
                <Select
                  {...p}
                  label="Default provider"
                  hideLabel
                  value={defaultProviderId}
                  onChange={(v) =>
                    void push({
                      assistant: { defaultProviderId: v === "" ? null : v },
                    })
                  }
                  options={[
                    { value: "", label: "None (choose per conversation)" },
                    ...providers.map((provider) => ({
                      value: provider.id,
                      label: provider.name,
                      description: provider.enabled ? provider.model : "disabled",
                    })),
                  ]}
                />
              </span>
            )}
          </Field>
          <div>
            <Button
              variant="secondary"
              leftIcon={<Sparkles size={15} />}
              onClick={() => setProvidersOpen(true)}
              data-testid="settings-providers-button"
            >
              Manage AI providers
            </Button>
            <ProviderManager
              open={providersOpen}
              onClose={() => setProvidersOpen(false)}
            />
          </div>
        </div>
      </Card>
      <SkillsCard />
    </>
  );
}

/* -------------------------------------------------------------------------- */
/* Data                                                                        */
/* -------------------------------------------------------------------------- */

function DataSection() {
  return (
    <Card>
      <SectionHeader eyebrow="Data" title="Backup & restore" />
      <BackupSettings />
    </Card>
  );
}

/* -------------------------------------------------------------------------- */
/* Logs                                                                        */
/* -------------------------------------------------------------------------- */

function LogsSection() {
  return <Logs embedded />;
}

/* -------------------------------------------------------------------------- */
/* About                                                                       */
/* -------------------------------------------------------------------------- */

function AboutSection() {
  const snapshot = useAppStore((s) => s.snapshot);
  if (!snapshot) return null;

  const stack = [
    "Electron 45",
    "React 19",
    "TypeScript",
    "zustand",
    "ssh2",
    "xterm.js",
    "CodeMirror 6",
    "custom SVG charts",
  ];

  return (
    <Card>
      <SectionHeader eyebrow="About" title="Meridian" />
      <div className="settings-form">
        <div className="about-grid">
          <Stat label="Version" value={snapshot.version} />
          <Stat label="Platform" value={snapshot.platform} />
          <Stat label="Test mode" value={snapshot.isTestMode ? "On" : "Off"} />
          <Stat label="Secrets mode" value={snapshot.secrets.mode} />
          <Stat label="Secrets locked" value={snapshot.secrets.locked ? "Yes" : "No"} />
          <Stat label="Servers" value={String(snapshot.servers.length)} />
          <Stat label="Licence" value="MIT" />
        </div>
        <div className="stack-chips">
          {stack.map((s) => (
            <Chip key={s}>{s}</Chip>
          ))}
        </div>
        <p className="muted small">
          Meridian is a local-first server operations console. No telemetry. Secrets are
          encrypted at rest and never sent to the renderer.
        </p>
        <div className="settings-actions">
          <Button
            variant="secondary"
            size="sm"
            data-testid="about-shortcuts"
            onClick={() => useUiStore.getState().openShortcuts()}
          >
            Keyboard shortcuts
          </Button>
        </div>
      </div>
    </Card>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="about-stat">
      <span className="micro-label">{label}</span>
      <span className="mono">{value}</span>
    </div>
  );
}
