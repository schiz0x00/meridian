import { existsSync, readFileSync, renameSync } from "node:fs";
import { settingsSchema } from "../../shared/schemas";
import type { Logger } from "../logger";
import { atomicWriteFileSync } from "./atomic";

export interface Migration {
  version: number;
  migrate(data: Record<string, unknown>): Record<string, unknown>;
}

export interface JsonStoreOptions<T extends { version: number }> {
  filePath: string;
  defaults: T;
  migrations?: Migration[];
  debounceMs?: number;
  logger?: Pick<Logger, "info" | "warn" | "error">;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Merge persisted data over defaults. Objects merge recursively, arrays and
 * primitives replace. Type mismatches fall back to the default value, which
 * keeps a hand-edited or partially corrupted file usable.
 */
export function deepMerge<T>(base: T, override: unknown): T {
  if (Array.isArray(base)) {
    return (Array.isArray(override) ? clone(override) : clone(base)) as T;
  }
  if (isPlainObject(base)) {
    if (!isPlainObject(override)) return clone(base) as T;
    const result = clone(base) as Record<string, unknown>;
    for (const [key, value] of Object.entries(override)) {
      result[key] = key in result ? deepMerge(result[key], value) : clone(value);
    }
    return result as T;
  }
  if (override === undefined) return base;
  // `null` clears a nullable slot; schema validation at the call site rejects it
  // for non-nullable fields.
  if (override === null) return null as T;
  // `null` carries no type of its own (e.g. nullable string slots); let the
  // override through and rely on schema validation at the call site.
  if (base === null) return clone(override) as T;
  if (typeof override === typeof base) return override as T;
  return base;
}

/**
 * Versioned, atomically written JSON store with debounced persistence,
 * migrations and corrupt-file recovery.
 */
export class JsonStore<T extends { version: number }> {
  private readonly filePath: string;
  private readonly defaults: T;
  private readonly migrations: Migration[];
  private readonly debounceMs: number;
  private readonly logger?: Pick<Logger, "info" | "warn" | "error">;
  private dataValue: T;
  private saveTimer: NodeJS.Timeout | null = null;
  private dirty = false;
  private loaded = false;

  constructor(options: JsonStoreOptions<T>) {
    this.filePath = options.filePath;
    this.defaults = clone(options.defaults);
    this.migrations = [...(options.migrations ?? [])].sort(
      (a, b) => a.version - b.version,
    );
    this.debounceMs = options.debounceMs ?? 250;
    this.logger = options.logger;
    this.dataValue = clone(options.defaults);
  }

  get data(): T {
    return this.dataValue;
  }

  get path(): string {
    return this.filePath;
  }

  load(): T {
    if (!existsSync(this.filePath)) {
      this.dataValue = clone(this.defaults);
      this.writeNow();
      this.loaded = true;
      return this.dataValue;
    }

    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as unknown;
      if (!isPlainObject(raw)) throw new Error("Store root is not an object");

      let migrated: Record<string, unknown> = raw;
      let version = typeof raw.version === "number" ? raw.version : 0;
      if (version > this.defaults.version) {
        throw new Error(`Store version ${version} is newer than this app supports`);
      }
      for (const migration of this.migrations) {
        if (migration.version <= version) continue;
        migrated = migration.migrate(migrated);
        version = migration.version;
      }
      migrated.version = this.defaults.version;

      const merged = deepMerge(this.defaults, migrated);
      const mergedRecord = merged as { settings?: unknown };
      const defaultSettings = (this.defaults as { settings?: unknown }).settings;
      const settings = settingsSchema.safeParse(mergedRecord.settings);
      if (!settings.success) {
        this.logger?.warn("Stored settings were invalid; using defaults");
        mergedRecord.settings = clone(defaultSettings);
      }

      this.dataValue = merged;
      this.loaded = true;

      if (version !== raw.version || !existsSync(this.filePath)) {
        this.writeNow();
      }
      return this.dataValue;
    } catch (error) {
      this.recover(error);
      return this.dataValue;
    }
  }

  update(mutator: (draft: T) => void): T {
    this.ensureLoaded();
    // Clone-commit: if the mutator throws part-way (e.g. backup import
    // validation), the live state must not keep the partial mutations —
    // they would otherwise be persisted by the next unrelated flush.
    const draft = clone(this.dataValue);
    mutator(draft);
    this.dataValue = draft;
    this.dirty = true;
    this.scheduleSave();
    return this.dataValue;
  }

  replace(next: T): void {
    this.ensureLoaded();
    this.dataValue = clone(next);
    this.dirty = true;
    this.scheduleSave();
  }

  /** Write pending changes immediately. Called on quit. */
  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.dirty) this.writeNow();
  }

  private ensureLoaded(): void {
    if (!this.loaded) this.load();
  }

  private scheduleSave(): void {
    if (this.debounceMs <= 0) {
      this.writeNow();
      return;
    }
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      if (this.dirty) this.writeNow();
    }, this.debounceMs);
    this.saveTimer.unref?.();
  }

  private writeNow(): void {
    try {
      atomicWriteFileSync(
        this.filePath,
        `${JSON.stringify(this.dataValue, null, 2)}\n`,
        0o600,
      );
      this.dirty = false;
    } catch (error) {
      this.logger?.error("Failed to persist store", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private recover(error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.logger?.error("Store is unreadable; recovering defaults", {
      error: message,
    });
    try {
      if (existsSync(this.filePath)) {
        renameSync(this.filePath, `${this.filePath}.corrupt-${Date.now()}`);
      }
    } catch {
      // Keep the original file when it cannot be moved.
    }
    this.dataValue = clone(this.defaults);
    this.loaded = true;
    this.dirty = true;
    this.writeNow();
  }
}
