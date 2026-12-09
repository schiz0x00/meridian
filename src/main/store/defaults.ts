import {
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  STORE_VERSION,
} from "../../shared/constants";
import type { PersistedState, Settings, WindowState } from "../../shared/types";

export const DEFAULT_SETTINGS: Settings = {
  theme: "dark",
  density: "comfortable",
  reduceMotion: false,
  terminal: {
    fontFamily: "JetBrains Mono Variable",
    fontSize: 14,
    themeId: "meridian-dark",
    cursorStyle: "block",
    cursorBlink: true,
    scrollback: 5000,
  },
  monitoring: {
    intervalSeconds: 5,
    pauseWhenHidden: false,
    historyPoints: 720,
  },
  notifications: {
    alerts: true,
    scripts: true,
    desktop: false,
    alertResolved: false,
    scriptsUnfocused: false,
  },
  tray: {
    showIcon: false,
    keepRunningInTray: false,
  },
  security: {
    autoLockMinutes: 0,
    lockOnMinimize: false,
  },
  network: {
    proxyId: null,
  },
  assistant: {
    defaultProviderId: null,
  },
};

export const DEFAULT_WINDOW_STATE: WindowState = {
  width: DEFAULT_WINDOW_WIDTH,
  height: DEFAULT_WINDOW_HEIGHT,
  maximized: false,
};

export function createDefaultState(): PersistedState {
  return {
    version: STORE_VERSION,
    servers: [],
    groups: [],
    keys: [],
    snippets: [],
    containerTemplates: [],
    tunnels: [],
    alertRules: [],
    alerts: [],
    proxyProfiles: [],
    knownHosts: {},
    settings: structuredClone(DEFAULT_SETTINGS),
    scriptRuns: [],
    scriptBatches: [],
    assistant: {
      providers: [],
      conversations: [],
      skills: [],
    },
    window: { ...DEFAULT_WINDOW_STATE },
  };
}
