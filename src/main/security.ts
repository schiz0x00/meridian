import { TEST_MODE_ARGUMENT } from "../shared/constants";
import { isTestMode } from "./paths";
import { app } from "electron";
import type { BrowserWindow, WebContents, WebPreferences } from "electron";

/**
 * Content-Security-Policy applied in production. Keep in sync with the meta
 * tag in `src/renderer/index.html`.
 */
export const PRODUCTION_CSP =
  "default-src 'self'; " +
  "script-src 'self'; " +
  "style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob:; " +
  "font-src 'self' data:; " +
  "connect-src 'self' ws://localhost:*; " +
  "object-src 'none'; " +
  "frame-ancestors 'none'; " +
  "base-uri 'none'";

const allowedOrigins = new Set<string>(["file://"]);

/** Register an extra origin (e.g. the Vite dev server) allowed to load the app. */
export function addAllowedOrigin(origin: string): void {
  const trimmed = origin.trim();
  if (trimmed.length === 0) return;
  allowedOrigins.add(trimmed);
}

/** Clear all origins except the default `file://`. Primarily for tests. */
export function resetAllowedOrigins(): void {
  allowedOrigins.clear();
  allowedOrigins.add("file://");
}

function normalizeOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol === "file:") return "file://";
    return url.origin;
  } catch {
    return null;
  }
}

/** True if `url` belongs to the app's own origin (or an explicitly added one). */
export function isAllowedAppUrl(url: string): boolean {
  if (typeof url !== "string" || url.length === 0) return false;
  if (url.startsWith("file://")) return allowedOrigins.has("file://");
  const origin = normalizeOrigin(url);
  if (origin === null) return false;
  if (allowedOrigins.has(origin)) return true;
  for (const allowed of allowedOrigins) {
    if (allowed === "file://") continue;
    if (url === allowed || url.startsWith(`${allowed}/`)) return true;
  }
  return false;
}

/** Build the CSP string. `devOrigin` widens it for the Vite dev server. */
export function contentSecurityPolicy(devOrigin?: string | null): string {
  if (!devOrigin) return PRODUCTION_CSP;
  let origin: string;
  try {
    origin = new URL(devOrigin).origin;
  } catch {
    return PRODUCTION_CSP;
  }
  const wsOrigin = origin.replace(/^http/, "ws");
  return (
    `default-src 'self'; ` +
    `script-src 'self' ${origin}; ` +
    `style-src 'self' 'unsafe-inline' ${origin}; ` +
    `img-src 'self' data: blob: ${origin}; ` +
    `font-src 'self' data: ${origin}; ` +
    `connect-src 'self' ${origin} ${wsOrigin} ws://localhost:*; ` +
    `object-src 'none'; ` +
    `frame-ancestors 'none'; ` +
    `base-uri 'none'`
  );
}

function isDevServer(): boolean {
  return !app.isPackaged && Boolean(process.env.ELECTRON_RENDERER_URL);
}

/**
 * Apply hardened defaults to a window's webContents. Must run after the
 * BrowserWindow is created. `webPreferences` hardening (contextIsolation,
 * sandbox, no nodeIntegration, no webviewTag) is applied at construction.
 */
export function applySecurity(window: BrowserWindow): void {
  const { webContents } = window;
  hardenWebContents(webContents);

  const session = webContents.session;
  session.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  session.setPermissionCheckHandler(() => false);

  const production = !isDevServer();
  const devOrigin =
    !production && process.env.ELECTRON_RENDERER_URL
      ? new URL(process.env.ELECTRON_RENDERER_URL).origin
      : null;

  // Set a strict Content-Security-Policy header in production. In dev, widen it
  // for the Vite dev server origin/ws.
  session.webRequest.onHeadersReceived((details, callback) => {
    const headers = { ...(details.responseHeaders ?? {}) };
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === "content-security-policy") delete headers[name];
    }
    headers["Content-Security-Policy"] = [
      production ? PRODUCTION_CSP : contentSecurityPolicy(devOrigin),
    ];
    callback({ responseHeaders: headers });
  });
}

/**
 * `webPreferences` applied at construction time. These cannot be changed after
 * a window is created, so callers must spread this into `new BrowserWindow`.
 */
export function hardenedWebPreferences(preloadPath: string): WebPreferences {
  return {
    preload: preloadPath,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webviewTag: false,
    spellcheck: false,
    allowRunningInsecureContent: false,
    // The preload cannot ask whether the app is packaged; it honours its
    // test hook only when the main process passes this flag.
    ...(isTestMode() ? { additionalArguments: [TEST_MODE_ARGUMENT] } : {}),
  };
}

function hardenWebContents(webContents: WebContents): void {
  webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  webContents.session.setSpellCheckerEnabled(false);

  webContents.on("will-navigate", (event, url) => {
    if (!isAllowedAppUrl(url)) event.preventDefault();
  });
  webContents.on("will-redirect", (event, url) => {
    if (!isAllowedAppUrl(url)) event.preventDefault();
  });
}
