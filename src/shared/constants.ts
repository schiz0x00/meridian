export const APP_NAME = "Meridian";
export const APP_TAGLINE = "Server operations console";

export const EVENT_CHANNEL = "meridian:event";

/* Terminal (T4a): raw output bytes travel on a dedicated channel, not the
 * JSON event channel. Payload is `(sessionId: string, data: Uint8Array)`. */
export const TERMINAL_DATA_CHANNEL = "meridian:terminal-data";

export const MAX_LOG_ENTRIES = 500;
export const LOG_ROTATE_BYTES = 2 * 1024 * 1024;
export const LOG_FILE_NAME = "app.log";

export const STORE_VERSION = 1;
export const STORE_FILE_NAME = "config.json";
export const WINDOW_STATE_FILE_NAME = "window-state.json";
export const SECRETS_FILE_NAME = "secrets.enc";
export const MASTER_KEY_FILE_NAME = "master.key";
export const KEY_META_FILE_NAME = "key-meta.json";

export const MIN_WINDOW_WIDTH = 960;
export const MIN_WINDOW_HEIGHT = 640;
export const DEFAULT_WINDOW_WIDTH = 1440;
export const DEFAULT_WINDOW_HEIGHT = 900;

export const DEFAULT_APP_ORIGIN = "file://";

export const SECRET_REF_PREFIX = "sec_";

export const SIDEBAR_WIDTH = 236;
export const SIDEBAR_COLLAPSED_WIDTH = 68;
export const TITLEBAR_HEIGHT = 38;

export const MAX_BACKUP_BYTES = 5 * 1024 * 1024;
export const MAX_PICK_FILE_BYTES = 2 * 1024 * 1024;

export const DARK_BACKGROUND = "#08090B";
export const LIGHT_BACKGROUND = "#F4F1EA";

export const THEME_CACHE_KEY = "meridian.theme";
export const DENSITY_CACHE_KEY = "meridian.density";
export const MOTION_CACHE_KEY = "meridian.reduceMotion";
