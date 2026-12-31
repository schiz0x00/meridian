/**
 * Pure helpers for the security UI (T8d): passcode/passphrase validation and
 * strength, lockout countdown formatting, activity throttling, audit action
 * labels/grouping/filtering, and the encrypted-backup review model.
 *
 * Everything here is framework-free so it can be unit-tested directly.
 */
import type { AuditEntry, AuditOutcome } from "@shared/types";
import type { BackupCounts, BackupRestoreEncryptedResult } from "@shared/ipc";

/* -------------------------------------------------------------------------- */
/* Lockout countdown                                                           */
/* -------------------------------------------------------------------------- */

/** Format a millisecond reminder as `28 s`, `1 m 5 s`, etc. */
export function formatCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 s";
  const totalSeconds = Math.ceil(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds} s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes} m ${seconds} s`;
}

/** Remaining lockout text for the lock screen, e.g. "Try again in 28 s". */
export function lockoutMessage(ms: number): string {
  return `Try again in ${formatCountdown(ms)}`;
}

/* -------------------------------------------------------------------------- */
/* Activity throttling                                                         */
/* -------------------------------------------------------------------------- */

/** Minimum gap between `lock.activity()` reports (mirrors the backend). */
export const ACTIVITY_THROTTLE_MS = 15_000;

/** True when an activity report is due at `now` given the last report time. */
export function shouldReportActivity(lastReportedAt: number, now: number): boolean {
  return lastReportedAt <= 0 || now - lastReportedAt >= ACTIVITY_THROTTLE_MS;
}

/* -------------------------------------------------------------------------- */
/* Passcode / passphrase forms                                                 */
/* -------------------------------------------------------------------------- */

export const PASSCODE_MIN_LENGTH = 6;
export const PASSCODE_MAX_LENGTH = 128;
export const PASSPHRASE_MIN_LENGTH = 10;

export type SecretStrength = "empty" | "weak" | "fair" | "strong";

/** Rough strength hint for a passcode/passphrase (display only, not a gate). */
export function secretStrength(value: string): SecretStrength {
  if (value.length === 0) return "empty";
  let classes = 0;
  if (/[a-z]/.test(value)) classes += 1;
  if (/[A-Z]/.test(value)) classes += 1;
  if (/[0-9]/.test(value)) classes += 1;
  if (/[^A-Za-z0-9]/.test(value)) classes += 1;
  const score = value.length + classes * 4;
  if (value.length < 8 || score < 14) return "weak";
  if (value.length < 14 || score < 24) return "fair";
  return "strong";
}

export function secretStrengthLabel(strength: SecretStrength): string {
  switch (strength) {
    case "empty":
      return "Enter a secret to see its strength.";
    case "weak":
      return "Weak — use a longer mix of letters, numbers and symbols.";
    case "fair":
      return "Fair — a longer passphrase would be stronger.";
    case "strong":
      return "Strong.";
  }
}

export interface PasscodeFormInput {
  current?: string;
  next: string;
  confirm: string;
  /** True when a passcode already exists and `current` must be supplied. */
  requireCurrent: boolean;
}

export interface PasscodeFormErrors {
  current?: string;
  next?: string;
  confirm?: string;
}

/** Validate the set/change-passcode form. Empty object = valid. */
export function validatePasscodeForm(input: PasscodeFormInput): PasscodeFormErrors {
  const errors: PasscodeFormErrors = {};
  if (input.requireCurrent && input.current === undefined) {
    errors.current = "Enter your current passcode.";
  } else if (input.requireCurrent && (input.current ?? "").length === 0) {
    errors.current = "Enter your current passcode.";
  }
  if (input.next.length < PASSCODE_MIN_LENGTH) {
    errors.next = `Passcode must be at least ${PASSCODE_MIN_LENGTH} characters.`;
  } else if (input.next.length > PASSCODE_MAX_LENGTH) {
    errors.next = `Passcode must be at most ${PASSCODE_MAX_LENGTH} characters.`;
  }
  if (input.confirm !== input.next) {
    errors.confirm = "Passcodes do not match.";
  }
  return errors;
}

export interface PassphraseFormErrors {
  passphrase?: string;
  confirm?: string;
}

/** Validate an encrypted-backup passphrase + confirmation pair. */
export function validatePassphraseForm(
  passphrase: string,
  confirm: string,
): PassphraseFormErrors {
  const errors: PassphraseFormErrors = {};
  if (passphrase.length < PASSPHRASE_MIN_LENGTH) {
    errors.passphrase = `Passphrase must be at least ${PASSPHRASE_MIN_LENGTH} characters.`;
  }
  if (confirm !== passphrase) {
    errors.confirm = "Passphrases do not match.";
  }
  return errors;
}

/** Validate a single restore passphrase (the backup file is picked by main). */
export function validateRestorePassphrase(passphrase: string): string | undefined {
  return passphrase.length === 0 ? "Enter the backup passphrase." : undefined;
}

/* -------------------------------------------------------------------------- */
/* Audit labels and grouping                                                   */
/* -------------------------------------------------------------------------- */

export type AuditGroup =
  | "servers"
  | "keys"
  | "files"
  | "containers"
  | "scripts"
  | "tunnels"
  | "security"
  | "backup"
  | "assistant"
  | "other";

export const AUDIT_GROUPS: { id: AuditGroup; label: string }[] = [
  { id: "servers", label: "Servers" },
  { id: "keys", label: "Keys" },
  { id: "files", label: "Files" },
  { id: "containers", label: "Containers" },
  { id: "scripts", label: "Scripts" },
  { id: "tunnels", label: "Tunnels" },
  { id: "security", label: "Security" },
  { id: "backup", label: "Backup" },
  { id: "assistant", label: "Assistant" },
  { id: "other", label: "Other" },
];

const AUDIT_LABELS: Record<string, string> = {
  "server.create": "Server created",
  "server.createMany": "Servers added in bulk",
  "server.update": "Server updated",
  "proxy.save": "Proxy profile saved",
  "proxy.delete": "Proxy profile deleted",
  "server.delete": "Server deleted",
  "key.generate": "Key generated",
  "key.import": "Key imported",
  "key.delete": "Key deleted",
  "key.install": "Key installed",
  "hostkey.accept": "Host key trusted",
  "hostkey.remove": "Host key removed",
  "sftp.remove": "File deleted",
  "sftp.rename": "File renamed",
  "sftp.chmod": "Permissions changed",
  "sftp.writeText": "File written",
  "sftp.writeTextSudo": "File written with sudo",
  "sftp.upload": "File uploaded",
  "sftp.copy": "File copied between servers",
  "sftp.bookmark.save": "Bookmark saved",
  "sftp.bookmark.remove": "Bookmark removed",
  "sftp.recent.clear": "Recent files cleared",
  "sftp.download": "File downloaded",
  "process.signal": "Process signal sent",
  "container.action": "Container action",
  "container.run": "Container created",
  "container.removeImage": "Image removed",
  "container.pullImage": "Image pulled",
  "container.compose": "Compose action",
  "container.deployTemplate": "Template deployed",
  "scripts.run": "Script run",
  "scripts.cancel": "Script run cancelled",
  "tunnel.create": "Tunnel created",
  "tunnel.update": "Tunnel updated",
  "tunnel.delete": "Tunnel deleted",
  "tunnel.start": "Tunnel started",
  "wol.wake": "Wake-on-LAN sent",
  "wol.wakeServer": "Wake-on-LAN sent to server",
  "discovery.scan": "Network scan",
  "settings.security": "Security settings changed",
  "backup.export": "Config exported",
  "backup.import": "Config imported",
  "backup.exportEncrypted": "Encrypted backup exported",
  "backup.inspectEncrypted": "Encrypted backup inspected",
  "backup.restoreEncrypted": "Encrypted backup restored",
  "assistant.toolApproval": "Assistant tool decision",
  "assistant.saveProvider": "Assistant provider saved",
  "assistant.deleteProvider": "Assistant provider deleted",
  "assistant.saveSkill": "Assistant skill saved",
  "assistant.deleteSkill": "Assistant skill deleted",
  "lock.setPasscode": "Passcode set",
  "lock.removePasscode": "Passcode removed",
  "secrets.unlockFailed": "Secret store unlock failed",
  "secrets.changePassphrase": "Secret store passphrase changed",
  "lock.unlockFailed": "Unlock failed",
  "lock.unlock": "Unlocked",
  "lock.lock": "Locked",
};

/** Human label for an audit action id; falls back to the raw id. */
export function auditActionLabel(action: string): string {
  return AUDIT_LABELS[action] ?? action;
}

const AUDIT_GROUP_BY_PREFIX: { prefix: string; group: AuditGroup }[] = [
  { prefix: "server.", group: "servers" },
  { prefix: "hostkey.", group: "servers" },
  { prefix: "process.", group: "servers" },
  { prefix: "key.", group: "keys" },
  { prefix: "sftp.", group: "files" },
  { prefix: "container.", group: "containers" },
  { prefix: "scripts.", group: "scripts" },
  { prefix: "tunnel.", group: "tunnels" },
  { prefix: "wol.", group: "tunnels" },
  { prefix: "discovery.", group: "tunnels" },
  { prefix: "lock.", group: "security" },
  { prefix: "secrets.", group: "security" },
  { prefix: "settings.", group: "security" },
  { prefix: "backup.", group: "backup" },
  { prefix: "assistant.", group: "assistant" },
];

/** Filter group for an audit action id. */
export function auditActionGroup(action: string): AuditGroup {
  for (const { prefix, group } of AUDIT_GROUP_BY_PREFIX) {
    if (action.startsWith(prefix)) return group;
  }
  return "other";
}

export function auditOutcomeLabel(outcome: AuditOutcome): string {
  return outcome === "ok" ? "Success" : "Failed";
}

/* -------------------------------------------------------------------------- */
/* Audit detail humanizer                                                      */
/* -------------------------------------------------------------------------- */

/** Plain-language labels for the IPC error codes in shared/ipc.ts. */
const ERROR_CODE_LABELS: Record<string, string> = {
  VALIDATION: "Invalid input",
  FORBIDDEN: "Not allowed",
  NOT_FOUND: "Not found",
  CONFLICT: "Conflict",
  TIMEOUT: "Timed out",
  NETWORK: "Network error",
  AUTH_FAILED: "Authentication failed",
  HOST_KEY_UNKNOWN: "Host key not trusted",
  HOST_KEY_MISMATCH: "Host key mismatch",
  SFTP_NOT_FOUND: "File not found",
  PERMISSION_DENIED: "Permission denied",
  DOCKER_UNAVAILABLE: "Container runtime unavailable",
  CANCELLED: "Cancelled",
  LOCKED: "App is locked",
  DECRYPT_FAILED: "Decryption failed",
  UNSUPPORTED: "Unsupported",
  QUOTA: "Too large",
  RATE_LIMITED: "Rate limited",
  INTERNAL: "Internal error",
};

/** Plain values the audit descriptors store in `detail`. */
const DETAIL_VALUE_LABELS: Record<string, string> = {
  exposed: "Exposed to the network",
  local: "Local only",
  approved: "Approved",
  denied: "Denied",
  merge: "Merge",
  replace: "Replace",
  manual: "Locked by the user",
  idle: "Locked after inactivity",
  minimize: "Locked when the window was minimised",
  suspend: "Locked when the computer slept or the screen locked",
};

/**
 * Turn a raw audit `detail` into plain language for display (the raw text
 * stays available in the cell tooltip). Unknown text falls back unchanged.
 *
 * Handles the shapes the backend descriptors produce, e.g. `AUTH_FAILED`,
 * `lockout retryAfterMs=30000 (AUTH_FAILED)`, bare enum values such as
 * `exposed`, and `CODE: message` error texts.
 */
export function humanizeAuditDetail(detail: string, action?: string): string {
  const text = detail.trim();
  if (text.length === 0) return text;

  // Lockout detail from lock.unlockFailed, e.g. "lockout retryAfterMs=30000 (AUTH_FAILED)".
  const lockout = /retryAfterMs=(\d+)/.exec(text);
  if (lockout && lockout[1]) {
    return `Locked out for ${formatCountdown(Number(lockout[1]))} after repeated failures`;
  }

  // Trailing parenthetical error code, e.g. "something (AUTH_FAILED)".
  const trailing = /\(([A-Z][A-Z0-9_]*)\)\s*$/.exec(text);
  const body = trailing ? text.slice(0, trailing.index).trim() : text;
  const code = trailing?.[1];

  // Leading "CODE: message" error text.
  const leading = /^([A-Z][A-Z0-9_]+):\s*(.*)$/.exec(body);
  if (leading && leading[1] && ERROR_CODE_LABELS[leading[1]]) {
    const label = ERROR_CODE_LABELS[leading[1]]!;
    const rest = (leading[2] ?? "").trim();
    // The message after the code is already plain language; only fall back
    // to the code label when there is no message.
    return rest.length > 0 ? rest : label;
  }

  // Body text carrying a parenthetical code: the body is the meaningful
  // detail (e.g. a path), the code goes in the tooltip only.
  if (trailing && body.length > 0 && body !== code) {
    return DETAIL_VALUE_LABELS[body] ?? body;
  }

  // A bare error code, possibly action-specific.
  const bareCode = code ?? (/^[A-Z][A-Z0-9_]+$/.test(body) ? body : undefined);
  if (bareCode && ERROR_CODE_LABELS[bareCode]) {
    if (bareCode === "AUTH_FAILED") {
      if (action === "lock.unlockFailed") return "Incorrect passcode";
      if (action === "secrets.unlockFailed") return "Wrong passphrase";
      if (action?.startsWith("backup.")) {
        return "Wrong passphrase or damaged backup file";
      }
    }
    if (bareCode === "LOCKED") return "App is locked";
    return ERROR_CODE_LABELS[bareCode]!;
  }

  // Body text with a parenthetical code: keep the body, drop the code.
  if (trailing && body.length > 0) return body;

  const valueLabel = DETAIL_VALUE_LABELS[text];
  if (valueLabel) return valueLabel;

  return text;
}

/* -------------------------------------------------------------------------- */
/* Count pluralization                                                         */
/* -------------------------------------------------------------------------- */

/** `1 server` / `2 servers` style count phrases. */
export function formatCount(count: number, singular: string, plural?: string): string {
  const noun = count === 1 ? singular : (plural ?? `${singular}s`);
  return `${count} ${noun}`;
}

/** Pick the singular form only for exactly 1. */
export function pluralize(count: number, singular: string, plural?: string): string {
  return count === 1 ? singular : (plural ?? `${singular}s`);
}

/** Client-side audit filter: outcome, action group and free-text search. */
export function filterAuditEntries(
  entries: readonly AuditEntry[],
  filters: {
    outcome: "all" | AuditOutcome;
    group: "all" | AuditGroup;
    search: string;
  },
): AuditEntry[] {
  const q = filters.search.trim().toLowerCase();
  return entries.filter((entry) => {
    if (filters.outcome !== "all" && entry.outcome !== filters.outcome) return false;
    if (filters.group !== "all" && auditActionGroup(entry.action) !== filters.group)
      return false;
    if (q) {
      const haystack = [
        entry.action,
        auditActionLabel(entry.action),
        entry.target ?? "",
        entry.detail ?? "",
        entry.detail ? humanizeAuditDetail(entry.detail, entry.action) : "",
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

/**
 * Merge a freshly fetched page into existing entries (newest first),
 * de-duplicating on (timestamp, action, target, outcome, detail).
 */
export function mergeAuditEntries(
  existing: readonly AuditEntry[],
  incoming: readonly AuditEntry[],
): AuditEntry[] {
  const seen = new Set(existing.map(auditEntryKey));
  const merged = [...existing];
  for (const entry of incoming) {
    const key = auditEntryKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged.sort((a, b) => b.t.localeCompare(a.t));
}

export function auditEntryKey(entry: AuditEntry): string {
  return [
    entry.t,
    entry.action,
    entry.target ?? "",
    entry.outcome,
    entry.detail ?? "",
  ].join("|");
}

/* -------------------------------------------------------------------------- */
/* Encrypted-backup review model                                               */
/* -------------------------------------------------------------------------- */

export interface BackupCountRow {
  key: keyof BackupCounts;
  label: string;
  value: number;
}

const BACKUP_COUNT_LABELS: Record<keyof BackupCounts, string> = {
  servers: "Servers",
  groups: "Groups",
  keys: "Keys",
  snippets: "Snippets",
  containerTemplates: "Container templates",
  tunnels: "Tunnels",
  alertRules: "Alert rules",
  proxyProfiles: "Proxy profiles",
  providers: "Assistant providers",
  knownHosts: "Known hosts",
  secrets: "Stored secrets",
  bookmarks: "Bookmarks",
  assistantSkills: "Assistant skills",
};

const BACKUP_COUNT_NOUNS: Record<
  keyof BackupCounts,
  { singular: string; plural: string }
> = {
  servers: { singular: "server", plural: "servers" },
  groups: { singular: "group", plural: "groups" },
  keys: { singular: "key", plural: "keys" },
  snippets: { singular: "snippet", plural: "snippets" },
  containerTemplates: { singular: "container template", plural: "container templates" },
  tunnels: { singular: "tunnel", plural: "tunnels" },
  alertRules: { singular: "alert rule", plural: "alert rules" },
  proxyProfiles: { singular: "proxy profile", plural: "proxy profiles" },
  providers: { singular: "assistant provider", plural: "assistant providers" },
  knownHosts: { singular: "known host", plural: "known hosts" },
  secrets: { singular: "stored secret", plural: "stored secrets" },
  bookmarks: { singular: "bookmark", plural: "bookmarks" },
  assistantSkills: { singular: "assistant skill", plural: "assistant skills" },
};

/** Ordered rows describing what a backup contains (zero counts included). */
export function backupCountsRows(counts: BackupCounts): BackupCountRow[] {
  return (Object.keys(BACKUP_COUNT_LABELS) as (keyof BackupCounts)[]).map((key) => ({
    key,
    label: BACKUP_COUNT_LABELS[key],
    value: counts[key] ?? 0,
  }));
}

/** One-line summary, e.g. "2 servers, 1 group, 3 stored secrets". Zero counts dropped. */
export function summarizeBackupCounts(counts: BackupCounts): string {
  const parts = backupCountsRows(counts)
    .filter((row) => row.value > 0)
    .map((row) => {
      const noun = BACKUP_COUNT_NOUNS[row.key];
      return formatCount(row.value, noun.singular, noun.plural);
    });
  return parts.length > 0 ? parts.join(", ") : "No records";
}

/** Total records across every collection. */
export function totalBackupRecords(counts: BackupCounts): number {
  return backupCountsRows(counts).reduce((sum, row) => sum + row.value, 0);
}

/**
 * Exact wording for the Replace confirmation: names every collection the
 * backup carries that will overwrite the current local data.
 */
export function replaceWarning(counts: BackupCounts): string {
  const present = backupCountsRows(counts)
    .filter((row) => row.value > 0)
    .map((row) => row.label.toLowerCase());
  const list = present.length > 0 ? present.join(", ") : "all collections";
  return (
    `Replace will overwrite your current ${list} with the backup contents. ` +
    "Everything currently stored in those collections that is not in the backup will be removed."
  );
}

/** One-line outcome for a completed restore, with skipped records on merge. */
export function summarizeRestoreResult(result: BackupRestoreEncryptedResult): string {
  const imported = summarizeBackupCounts(result.imported);
  const skipped = totalBackupRecords(result.skipped);
  if (result.mode === "merge" && skipped > 0) {
    return `Imported ${imported}. Skipped ${formatCount(skipped, "record")} that already existed.`;
  }
  return `Imported ${imported}.`;
}

/** True when a restore rejection means the inspect token expired/was consumed. */
export function isTokenExpiredError(error: unknown): boolean {
  if (error instanceof Error) {
    return /unknown or expired/i.test(error.message);
  }
  return false;
}
