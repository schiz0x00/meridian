import { app } from "electron";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  AUDIT_LOG_FILE_NAME,
  KEY_META_FILE_NAME,
  LOCK_FILE_NAME,
  LOG_FILE_NAME,
  MASTER_KEY_FILE_NAME,
  SECRETS_FILE_NAME,
  STORE_FILE_NAME,
  WINDOW_STATE_FILE_NAME,
} from "../shared/constants";

export interface AppPaths {
  userData: string;
  logsDir: string;
  backupsDir: string;
  storeFile: string;
  windowStateFile: string;
  secretsFile: string;
  masterKeyFile: string;
  keyMetaFile: string;
  logFile: string;
  lockFile: string;
  auditLogFile: string;
}

/**
 * Test hooks (fixed master key, scripted file dialogs, synthetic file drops)
 * exist for the automated tests only. A packaged build never honours them,
 * whatever the environment says.
 */
export function isTestMode(): boolean {
  if (process.env.MERIDIAN_TEST_MODE !== "1") return false;
  try {
    return !app.isPackaged;
  } catch {
    // Not running inside Electron (unit tests import this module directly).
    return true;
  }
}

export function resolveUserDataDir(): string {
  const override = process.env.MERIDIAN_USER_DATA;
  if (override && override.trim().length > 0) {
    return isAbsolute(override) ? override : resolve(override);
  }
  return app.getPath("userData");
}

export function getAppPaths(): AppPaths {
  const userData = resolveUserDataDir();
  const logsDir = join(userData, "logs");
  const backupsDir = join(userData, "backups");
  return {
    userData,
    logsDir,
    backupsDir,
    storeFile: join(userData, STORE_FILE_NAME),
    windowStateFile: join(userData, WINDOW_STATE_FILE_NAME),
    secretsFile: join(userData, SECRETS_FILE_NAME),
    masterKeyFile: join(userData, MASTER_KEY_FILE_NAME),
    keyMetaFile: join(userData, KEY_META_FILE_NAME),
    logFile: join(logsDir, LOG_FILE_NAME),
    lockFile: join(userData, LOCK_FILE_NAME),
    auditLogFile: join(userData, AUDIT_LOG_FILE_NAME),
  };
}

function ensureDir(path: string): void {
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  try {
    chmodSync(path, 0o700);
  } catch {
    // Best effort: some filesystems (or Windows) do not support POSIX modes.
  }
}

/** Create the user-data tree with private permissions. Safe to call repeatedly. */
export function ensureAppDirs(paths: AppPaths): void {
  ensureDir(paths.userData);
  ensureDir(paths.logsDir);
  ensureDir(paths.backupsDir);
}
