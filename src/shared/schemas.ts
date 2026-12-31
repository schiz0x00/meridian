import { z } from "zod";

/* -------------------------------------------------------------------------- */
/* Shared primitives                                                           */
/* -------------------------------------------------------------------------- */

export const isoDateTimeSchema = z.string().min(1);
export const idSchema = z.string().min(1).max(128);
export const hostSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine((v) => !/[\s\p{Cc}]/u.test(v), {
    message: "Host must not contain whitespace or control characters",
  });
export const portSchema = z.number().int().min(1).max(65535);
export const tagSchema = z.string().trim().min(1).max(48);
export const hexColorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, "Expected a 6-digit hex colour");

export const themeModeSchema = z.enum(["system", "light", "dark"]);
export const densitySchema = z.enum(["comfortable", "compact"]);
export const authTypeSchema = z.enum(["password", "key"]);
export const containerRuntimeSchema = z.enum(["docker", "podman"]);
export const terminalTypeSchema = z.enum(["ssh", "mosh"]);

/* -------------------------------------------------------------------------- */
/* Settings                                                                    */
/* -------------------------------------------------------------------------- */

export const customQuickKeySchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().trim().min(1).max(64),
  payload: z.string().min(1).max(512),
  literal: z.boolean().optional(),
});

export const terminalSettingsSchema = z.object({
  fontFamily: z.string().min(1).max(120),
  fontSize: z.number().int().min(6).max(40),
  themeId: z.string().min(1).max(80),
  cursorStyle: z.enum(["block", "bar", "underline"]),
  cursorBlink: z.boolean(),
  scrollback: z.number().int().min(0).max(200_000),
  /* T10b (additive optional so pre-T10b stored settings still validate). */
  quickKeys: z.array(customQuickKeySchema).max(24).optional(),
  oscNotifications: z.boolean().optional(),
});

export const monitoringSettingsSchema = z.object({
  intervalSeconds: z.number().int().min(1).max(300),
  pauseWhenHidden: z.boolean(),
  historyPoints: z.number().int().min(60).max(10_000),
});

export const notificationSettingsSchema = z.object({
  alerts: z.boolean(),
  scripts: z.boolean(),
  desktop: z.boolean(),
  /** T10d additive (default off when absent). */
  alertResolved: z.boolean().optional(),
  scriptsUnfocused: z.boolean().optional(),
});

export const traySettingsSchema = z.object({
  showIcon: z.boolean(),
  keepRunningInTray: z.boolean(),
});

export const customMetricSchema = z.object({
  label: z.string().trim().min(1).max(64),
  command: z
    .string()
    .min(1)
    .max(512)
    .refine((v) => !/[\n\r\0]/.test(v), {
      message: "Custom metric command must be a single line",
    }),
  unit: z.string().max(12),
  warnThreshold: z.number().finite().min(-1_000_000).max(1_000_000).optional(),
  criticalThreshold: z.number().finite().min(-1_000_000).max(1_000_000).optional(),
});

export const securitySettingsSchema = z.object({
  autoLockMinutes: z.number().int().min(0).max(240),
  lockOnMinimize: z.boolean(),
});

export const networkSettingsSchema = z.object({
  proxyId: z.string().min(1).max(128).nullable(),
});

export const assistantSettingsSchema = z.object({
  defaultProviderId: z.string().min(1).max(128).nullable(),
});

export const settingsSchema = z.object({
  theme: themeModeSchema,
  density: densitySchema,
  reduceMotion: z.boolean(),
  terminal: terminalSettingsSchema,
  monitoring: monitoringSettingsSchema,
  notifications: notificationSettingsSchema,
  security: securitySettingsSchema,
  network: networkSettingsSchema,
  assistant: assistantSettingsSchema,
  tray: traySettingsSchema.optional(),
});

export const settingsPatchSchema = z.object({
  theme: themeModeSchema.optional(),
  density: densitySchema.optional(),
  reduceMotion: z.boolean().optional(),
  terminal: terminalSettingsSchema.partial().optional(),
  monitoring: monitoringSettingsSchema.partial().optional(),
  notifications: notificationSettingsSchema.partial().optional(),
  security: securitySettingsSchema.partial().optional(),
  network: networkSettingsSchema.partial().optional(),
  assistant: assistantSettingsSchema.partial().optional(),
  tray: traySettingsSchema.partial().optional(),
});

/* -------------------------------------------------------------------------- */
/* Inventory                                                                   */
/* -------------------------------------------------------------------------- */

export const failoverTargetSchema = z.object({
  host: hostSchema,
  port: portSchema,
  jumpServerId: idSchema.optional(),
});

export const serverInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  host: hostSchema,
  port: portSchema,
  username: z.string().trim().min(1).max(128),
  authType: authTypeSchema,
  keyId: idSchema.optional(),
  groupIds: z.array(idSchema).max(100),
  tags: z.array(tagSchema).max(100),
  notes: z.string().max(10_000),
  terminalType: terminalTypeSchema,
  jumpServerId: idSchema.optional(),
  proxyId: idSchema.optional(),
  failover: failoverTargetSchema.optional(),
  startupScript: z.string().max(20_000).optional(),
  /* T10b (additive): per-server terminal session preset. The name regex is
   * the injection barrier: only shell-safe characters reach the command. */
  terminalSessionMode: z.enum(["plain", "tmux", "zellij"]).optional(),
  terminalSessionName: z
    .string()
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/,
      "Session name must be 1-32 letters, digits, '_' or '-'",
    )
    .optional(),
  sftpDefaultDir: z
    .string()
    .min(1)
    .max(4096)
    .refine((v) => v.startsWith("/"), {
      message: "SFTP directory must be an absolute path",
    }),
  metricsEnabled: z.boolean(),
  containersEnabled: z.boolean(),
  containerRuntime: containerRuntimeSchema,
  agentForwarding: z.boolean(),
  keepaliveSeconds: z.number().int().min(0).max(3600),
  wolMac: z
    .string()
    .regex(/^([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}$/, "Expected a MAC address")
    .optional(),
  /** Wake-on-LAN (T7b, additive): directed broadcast override, IPv4 only. */
  wolBroadcast: z
    .string()
    .regex(
      /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/,
      "Expected an IPv4 broadcast address",
    )
    .refine(
      (v) => v.split(".").every((part) => Number(part) <= 255),
      "Expected an IPv4 broadcast address",
    )
    .optional(),
  defaultInterface: z.string().min(1).max(64).optional(),
  hiddenDisks: z.array(z.string().min(1).max(512)).max(200),
  /** T10d (M7, additive): up to 8 custom metrics. */
  customMetrics: z.array(customMetricSchema).max(8).optional(),
  /** Write-only credential input. Never persisted directly. */
  password: z.string().max(4096).optional(),
  /** Write-only key passphrase input. Never persisted directly. */
  passphrase: z.string().max(4096).optional(),
});

export const groupSchema = z.object({
  id: idSchema.optional(),
  name: z.string().trim().min(1).max(80),
  color: hexColorSchema,
});

export const keyImportSchema = z.object({
  name: z.string().trim().min(1).max(120),
  privateKey: z.string().min(1).max(200_000),
  passphrase: z.string().max(4096).optional(),
  comment: z.string().max(500).optional(),
});

export const keyGenerateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  algorithm: z.enum(["ed25519", "rsa-2048", "rsa-4096"]),
  comment: z.string().max(500).optional(),
  passphrase: z.string().max(4096).optional(),
});

export const snippetSchema = z.object({
  id: idSchema.optional(),
  name: z.string().trim().min(1).max(120),
  command: z.string().min(1).max(100_000),
  description: z.string().max(2000),
  tags: z.array(tagSchema).max(50),
});

export const tunnelSchema = z.object({
  id: idSchema.optional(),
  name: z.string().trim().min(1).max(120),
  serverId: idSchema,
  type: z.enum(["local", "remote", "dynamic"]),
  bindHost: z.string().min(1).max(255),
  localPort: portSchema,
  remoteHost: z.string().max(255),
  remotePort: portSchema,
  autoStart: z.boolean(),
});

export const alertRuleSchema = z
  .object({
    id: idSchema.optional(),
    name: z.string().trim().min(1).max(120),
    metric: z.enum(["cpu", "memory", "disk", "load", "offline", "container", "custom"]),
    operator: z.enum(["gt", "gte", "lt", "lte", "eq", "neq"]),
    /* The widest range any metric allows; narrowed per metric below. */
    threshold: z.number().finite().min(-1_000_000).max(1_000_000),
    durationSeconds: z.number().int().min(0).max(86_400),
    scope: z.enum(["all", "server", "group"]),
    scopeId: idSchema.optional(),
    severity: z.enum(["info", "warning", "critical"]),
    cooldownSeconds: z.number().int().min(0).max(86_400),
    enabled: z.boolean(),
    /** T10d (M6b): container name for `container` metric rules. */
    containerName: z.string().trim().min(1).max(128).optional(),
    /** Configured custom metric label for `custom` metric rules. */
    customMetricLabel: z.string().trim().min(1).max(64).optional(),
  })
  .superRefine((rule, ctx) => {
    if (rule.metric === "custom") {
      if (rule.customMetricLabel === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["customMetricLabel"],
          message: "A custom metric rule needs a metric name",
        });
      }
    } else if (rule.threshold < 0 || rule.threshold > 100_000) {
      ctx.addIssue({
        code: "custom",
        path: ["threshold"],
        message: "Threshold must be between 0 and 100000",
      });
    }
  });

export const proxySchema = z.object({
  id: idSchema.optional(),
  name: z.string().trim().min(1).max(120),
  host: hostSchema,
  port: portSchema,
  authType: authTypeSchema,
  username: z.string().trim().max(128),
  password: z.string().max(4096).optional(),
});

/* Proxy profiles (T10e): save/test payloads. `authType` is accepted for
 * compatibility with ProxyProfile but only SOCKS5 user/password (or no)
 * auth is supported; the service rejects "key". A blank/absent `password`
 * keeps the stored secret on update unless `clearPassword` is set. */
export const proxyInputSchema = z.object({
  name: z.string().trim().min(1).max(64),
  host: hostSchema,
  port: portSchema,
  authType: authTypeSchema.optional(),
  username: z.string().trim().max(128).optional(),
  password: z.string().max(4096).optional(),
});

export const proxySaveSchema = z.object({
  input: proxyInputSchema,
  id: idSchema.optional(),
  clearPassword: z.boolean().default(false),
});

export const proxyDeleteSchema = z.object({ id: idSchema });

export const proxyTestSchema = z
  .object({
    id: idSchema.optional(),
    input: proxyInputSchema.optional(),
    clearPassword: z.boolean().optional(),
    targetServerId: idSchema.optional(),
    targetHost: hostSchema.optional(),
    targetPort: portSchema.optional(),
  })
  .refine((v) => v.id !== undefined || v.input !== undefined, {
    message: "Either a proxy id or proxy input is required",
  })
  .refine((v) => (v.targetHost === undefined) === (v.targetPort === undefined), {
    message: "Target host and port must be provided together",
  });

export type ProxyProfileInput = z.infer<typeof proxyInputSchema>;
export type ProxySaveInput = z.infer<typeof proxySaveSchema>;
export type ProxyDeleteInput = z.infer<typeof proxyDeleteSchema>;
export type ProxyTestInput = z.infer<typeof proxyTestSchema>;

/* -------------------------------------------------------------------------- */
/* Backup                                                                      */
/* -------------------------------------------------------------------------- */

const backupRecordSchema = z.object({ id: z.string().min(1) }).passthrough();

export const backupDataSchema = z.object({
  servers: z.array(backupRecordSchema).max(5000).optional(),
  groups: z.array(backupRecordSchema).max(5000).optional(),
  keys: z.array(backupRecordSchema).max(5000).optional(),
  snippets: z.array(backupRecordSchema).max(5000).optional(),
  containerTemplates: z.array(backupRecordSchema).max(5000).optional(),
  /* Scripts (T7a): additive optional history in backups. */
  scriptBatches: z.array(backupRecordSchema).max(5000).optional(),
  tunnels: z.array(backupRecordSchema).max(5000).optional(),
  alertRules: z.array(backupRecordSchema).max(5000).optional(),
  proxyProfiles: z.array(backupRecordSchema).max(5000).optional(),
  /* Files extras (T10c r1): bookmarks are user data in encrypted backups. */
  sftpBookmarks: z.array(backupRecordSchema).max(5000).optional(),
  /* Assistant (T8a): additive optional collections (secret refs stripped). */
  assistantProviders: z.array(backupRecordSchema).max(5000).optional(),
  assistantConversations: z.array(backupRecordSchema).max(5000).optional(),
  /* Assistant skills (T11a): additive optional (older files omit it). */
  assistantSkills: z.array(backupRecordSchema).max(5000).optional(),
  /* Encrypted backup (T8c, additive): assistant providers + known-hosts. */
  providers: z.array(backupRecordSchema).max(5000).optional(),
  knownHosts: z
    .record(
      z.string().min(1).max(512),
      z.object({ host: z.string().min(1) }).passthrough(),
    )
    .optional(),
  settings: settingsSchema.partial().optional(),
});

export const backupEnvelopeSchema = z.object({
  kind: z.literal("meridian-config"),
  version: z.number().int().min(1).max(1000),
  exportedAt: isoDateTimeSchema,
  data: backupDataSchema,
});

export const backupImportSchema = z.object({
  mode: z.enum(["merge", "replace"]).default("merge"),
});

/* -------------------------------------------------------------------------- */
/* IPC payloads                                                                */
/* -------------------------------------------------------------------------- */

export const windowActionSchema = z.enum([
  "minimize",
  "maximize",
  "close",
  "isMaximized",
]);

export const openExternalSchema = z.object({
  url: z
    .string()
    .min(1)
    .max(2048)
    .refine((value) => {
      try {
        const url = new URL(value);
        return url.protocol === "http:" || url.protocol === "https:";
      } catch {
        return false;
      }
    }, "Only http(s) URLs may be opened"),
});

export const showItemInFolderSchema = z.object({
  path: z.string().min(1).max(4096),
});

export const logsListSchema = z.object({
  limit: z.number().int().min(1).max(500).default(500),
});

export const filePurposeSchema = z.enum([
  "key",
  "config",
  "backup",
  "image",
  "script",
  "any",
]);

export const pickFileSchema = z.object({
  purpose: filePurposeSchema,
  multiple: z.boolean().default(false),
});

export const pickSaveFileSchema = z.object({
  purpose: filePurposeSchema,
  defaultName: z.string().max(255).optional(),
});

export const testPingSchema = z.object({}).optional();

/* -------------------------------------------------------------------------- */
/* Inferred types                                                              */
/* -------------------------------------------------------------------------- */

export type SettingsInput = z.infer<typeof settingsSchema>;
export type SettingsPatch = z.infer<typeof settingsPatchSchema>;
export type ServerInput = z.infer<typeof serverInputSchema>;
export type GroupInput = z.infer<typeof groupSchema>;
export type KeyImportInput = z.infer<typeof keyImportSchema>;
export type KeyGenerateInput = z.infer<typeof keyGenerateSchema>;
export type SnippetInput = z.infer<typeof snippetSchema>;
export type TunnelInput = z.infer<typeof tunnelSchema>;
export type AlertRuleInput = z.infer<typeof alertRuleSchema>;
export type ProxyInput = z.infer<typeof proxySchema>;
export type BackupEnvelope = z.infer<typeof backupEnvelopeSchema>;
export type BackupData = z.infer<typeof backupDataSchema>;
export type BackupImportInput = z.infer<typeof backupImportSchema>;
export type WindowAction = z.infer<typeof windowActionSchema>;
export type CustomMetricInput = z.infer<typeof customMetricSchema>;
export type TraySettingsInput = z.infer<typeof traySettingsSchema>;
export type FilePurpose = z.infer<typeof filePurposeSchema>;
export type PickFileInput = z.infer<typeof pickFileSchema>;
export type PickSaveFileInput = z.infer<typeof pickSaveFileSchema>;

/* -------------------------------------------------------------------------- */
/* SSH foundation IPC payloads                                                 */
/* -------------------------------------------------------------------------- */

export const hostKeyInfoSchema = z.object({
  host: hostSchema,
  port: portSchema,
  keyType: z.string().min(1).max(80),
  fingerprint: z
    .string()
    .min(1)
    .max(512)
    .regex(/^SHA256:[A-Za-z0-9+/]+={0,2}$/, "Expected a SHA256 fingerprint"),
  publicKey: z.string().min(1).max(200_000),
});

export const serverIdSchema = z.object({ id: idSchema });

export const serverUpdateSchema = z.object({
  id: idSchema,
  input: serverInputSchema,
  clearPassword: z.boolean().default(false),
  clearPassphrase: z.boolean().default(false),
});

export const serverDuplicateSchema = z.object({
  id: idSchema,
  name: z.string().trim().min(1).max(120).optional(),
});

export const serverTestSchema = serverInputSchema.extend({
  serverId: idSchema.optional(),
});

const batchLineNumberSchema = z.number().int().min(1).max(100_000);

/** Jump host of a batch row: an existing server, or another row of the same batch. */
const batchJumpSchema = z.union([
  z.object({ serverId: idSchema }).strict(),
  z.object({ line: batchLineNumberSchema }).strict(),
]);

/** Fleet (T10a, additive): batch-add rows, one server per line. */
export const serversCreateManySchema = z.object({
  lines: z
    .array(
      z.object({
        line: batchLineNumberSchema,
        name: z.string().trim().min(1).max(120),
        username: z.string().trim().min(1).max(128),
        host: hostSchema,
        port: portSchema,
        jump: batchJumpSchema.optional(),
      }),
    )
    .min(1)
    .max(200),
  authType: authTypeSchema,
  keyId: idSchema.optional(),
  password: z.string().max(4096).optional(),
  groupIds: z.array(idSchema).max(100).default([]),
  tags: z.array(tagSchema).max(100).default([]),
});

export type ServersCreateManyInput = z.infer<typeof serversCreateManySchema>;

export const groupUpdateSchema = z.object({
  id: idSchema,
  input: groupSchema,
});

export const keyInstallSchema = z.object({
  keyId: idSchema,
  serverId: idSchema,
});

export const hostKeyAcceptSchema = z.object({
  hostKey: hostKeyInfoSchema,
  replace: z.boolean().default(false),
});

export const hostKeyRemoveSchema = z.object({
  host: hostSchema,
  port: portSchema,
  keyType: z.string().min(1).max(80),
});

export type HostKeyInfoInput = z.infer<typeof hostKeyInfoSchema>;
export type ServerIdInput = z.infer<typeof serverIdSchema>;
export type ServerUpdateInput = z.infer<typeof serverUpdateSchema>;
export type ServerDuplicateInput = z.infer<typeof serverDuplicateSchema>;
export type ServerTestInput = z.infer<typeof serverTestSchema>;
export type GroupUpdateInput = z.infer<typeof groupUpdateSchema>;
export type KeyInstallInput = z.infer<typeof keyInstallSchema>;
export type HostKeyAcceptInput = z.infer<typeof hostKeyAcceptSchema>;
export type HostKeyRemoveInput = z.infer<typeof hostKeyRemoveSchema>;

/* -------------------------------------------------------------------------- */
/* Metrics IPC payloads                                                        */
/* -------------------------------------------------------------------------- */

export const metricsHistorySchema = z.object({ serverId: idSchema });

export const metricsRefreshSchema = z.object({
  serverId: idSchema.optional(),
});

export const metricsSetPausedSchema = z.object({ paused: z.boolean() });

export const metricsSearchProcessesSchema = z.object({
  serverId: idSchema,
  query: z
    .string()
    .min(1)
    .max(200)
    .refine((v) => !/[\0\r\n]/.test(v), {
      message: "Process search query must not contain NUL or newline characters",
    }),
  limit: z.number().int().min(1).max(500).optional(),
});

export type MetricsSearchProcessesInput = z.infer<typeof metricsSearchProcessesSchema>;
export type MetricsHistoryInput = z.infer<typeof metricsHistorySchema>;
export type MetricsRefreshInput = z.infer<typeof metricsRefreshSchema>;
export type MetricsSetPausedInput = z.infer<typeof metricsSetPausedSchema>;

/* -------------------------------------------------------------------------- */
/* Terminal (T4a)                                                              */
/* -------------------------------------------------------------------------- */

export const terminalColsSchema = z.number().int().min(1).max(500);
export const terminalRowsSchema = z.number().int().min(1).max(300);

/** Write payload cap in characters (service also enforces the byte cap). */
export const TERMINAL_MAX_WRITE_CHARS = 1_000_000;

export const terminalOpenSchema = z.object({
  serverId: idSchema,
  cols: terminalColsSchema,
  rows: terminalRowsSchema,
  /* T10b (additive): per-open preset override; defaults to the server
   * profile's preset (plain shell when unset). */
  sessionMode: z.enum(["plain", "tmux", "zellij"]).optional(),
  sessionName: z
    .string()
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/,
      "Session name must be 1-32 letters, digits, '_' or '-'",
    )
    .optional(),
});

/** T10b: re-attach to a live (or just-ended) session and fetch its replay. */
export const terminalAttachSchema = z.object({ sessionId: idSchema });

export const terminalWriteSchema = z.object({
  sessionId: idSchema,
  data: z.string().max(TERMINAL_MAX_WRITE_CHARS),
});

export const terminalResizeSchema = z.object({
  sessionId: idSchema,
  cols: terminalColsSchema,
  rows: terminalRowsSchema,
});

export const terminalSessionIdSchema = z.object({
  sessionId: idSchema,
});

/** Alias kept short for the close handler. */
export const terminalCloseSchema = terminalSessionIdSchema;

export const terminalAckSchema = z.object({
  sessionId: idSchema,
  bytes: z.number().int().min(1).max(16_000_000),
});

export type TerminalOpenInput = z.infer<typeof terminalOpenSchema>;
export type TerminalWriteInput = z.infer<typeof terminalWriteSchema>;
export type TerminalResizeInput = z.infer<typeof terminalResizeSchema>;
export type TerminalSessionIdInput = z.infer<typeof terminalSessionIdSchema>;
export type TerminalAckInput = z.infer<typeof terminalAckSchema>;
export type TerminalAttachInput = z.infer<typeof terminalAttachSchema>;

/* -------------------------------------------------------------------------- */
/* Alerts                                                                      */
/* -------------------------------------------------------------------------- */

export const alertRuleUpdateSchema = z.object({
  id: idSchema,
  input: alertRuleSchema,
});

export const alertEventIdSchema = z.object({ id: idSchema });

export type AlertRuleUpdateInput = z.infer<typeof alertRuleUpdateSchema>;
export type AlertEventIdInput = z.infer<typeof alertEventIdSchema>;

/* -------------------------------------------------------------------------- */
/* Process signals                                                             */
/* -------------------------------------------------------------------------- */

export const pidSchema = z.number().int().min(2).max(4_194_304);

export const processSignalNameSchema = z.enum([
  "TERM",
  "KILL",
  "HUP",
  "INT",
  "STOP",
  "CONT",
]);

export const signalProcessSchema = z.object({
  serverId: idSchema,
  pid: pidSchema,
  signal: processSignalNameSchema,
});

export type SignalProcessInput = z.infer<typeof signalProcessSchema>;
/** Alias matching the preload/service method name. */
export type ProcessSignalInput = SignalProcessInput;

/* -------------------------------------------------------------------------- */
/* SFTP (T5a) IPC payloads                                                     */
/* -------------------------------------------------------------------------- */

/** Remote POSIX path: absolute, bounded, no NUL. Service re-validates. */
export const remotePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((v) => v.startsWith("/"), {
    message: "Remote path must be absolute",
  })
  .refine((v) => !v.includes("\0"), {
    message: "Remote path must not contain NUL",
  });

export const sftpHomeSchema = z.object({ serverId: idSchema });

export const sftpListSchema = z.object({
  serverId: idSchema,
  path: remotePathSchema,
});

export const sftpStatSchema = sftpListSchema;

export const sftpMkdirSchema = sftpListSchema;

export const sftpRenameSchema = z.object({
  serverId: idSchema,
  from: remotePathSchema,
  to: remotePathSchema,
});

export const sftpRemoveSchema = z.object({
  serverId: idSchema,
  path: remotePathSchema,
  recursive: z.boolean().default(false),
});

export const sftpChmodSchema = z.object({
  serverId: idSchema,
  path: remotePathSchema,
  mode: z.number().int().min(0).max(0o7777),
});

export const sftpReadTextSchema = sftpListSchema;

export const sftpWriteTextSchema = z.object({
  serverId: idSchema,
  path: remotePathSchema,
  // Byte-size (2 MiB) is enforced by the service with QUOTA; allow headroom
  // here so oversized content yields QUOTA, not VALIDATION.
  content: z.string().max(8_388_608),
  expectedModifiedAt: isoDateTimeSchema.optional(),
  create: z.boolean().default(false),
});

/* Saving as root never creates a file, so there is no `create`. */
export const sftpWriteTextSudoSchema = sftpWriteTextSchema.omit({ create: true });

export const sftpUploadSchema = z.object({
  serverId: idSchema,
  remoteDir: remotePathSchema,
});

/**
 * Absolute local path: POSIX (`/…`), Windows drive (`C:\…` / `C:/…`) or UNC
 * (`\\server\share\…`). The handler additionally stats every path and only
 * uploads regular files.
 */
export function isAbsoluteLocalPath(value: string): boolean {
  return (
    value.startsWith("/") || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\")
  );
}

export const localPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((v) => !v.includes("\0"), {
    message: "Local path must not contain NUL",
  })
  .refine(isAbsoluteLocalPath, {
    message: "Local path must be absolute",
  });

/** Drag-and-drop upload (T5c): 1–200 absolute local paths. */
export const sftpUploadPathsSchema = z.object({
  serverId: idSchema,
  remoteDir: remotePathSchema,
  paths: z.array(localPathSchema).min(1).max(200),
});

export const sftpDownloadSchema = z.object({
  serverId: idSchema,
  remotePath: remotePathSchema,
});

export const sftpCancelTransferSchema = z.object({ id: idSchema });

/* Files extras (T10c) */
export const sftpReadPreviewSchema = z.object({
  serverId: idSchema,
  path: remotePathSchema,
  offset: z
    .number()
    .int()
    .min(0)
    .max(2 ** 53)
    .optional(),
  tail: z.boolean().optional(),
});
export const sftpListBookmarksSchema = z.object({ serverId: idSchema });
export const sftpSaveBookmarkSchema = z.object({
  serverId: idSchema,
  path: remotePathSchema,
  name: z.string().trim().min(1).max(120).optional(),
  kind: z.enum(["folder", "file"]).optional(),
  id: idSchema.optional(),
});
export const sftpRemoveBookmarkSchema = z.object({
  serverId: idSchema,
  id: idSchema,
});
export const sftpListRecentSchema = z.object({ serverId: idSchema });
export const sftpClearRecentSchema = z.object({ serverId: idSchema });
export const sftpRecordRecentSchema = z.object({
  serverId: idSchema,
  path: remotePathSchema,
  kind: z.enum(["folder", "file"]),
});
export const sftpCopySchema = z.object({
  sourceServerId: idSchema,
  sourcePath: remotePathSchema,
  destinationServerId: idSchema,
  destinationDir: remotePathSchema,
  overwrite: z.boolean().default(false),
});
export type SftpReadPreviewInput = z.infer<typeof sftpReadPreviewSchema>;
export type SftpSaveBookmarkInput = z.infer<typeof sftpSaveBookmarkSchema>;
export type SftpRecordRecentInput = z.infer<typeof sftpRecordRecentSchema>;
export type SftpCopyInput = z.infer<typeof sftpCopySchema>;

export type SftpHomeInput = z.infer<typeof sftpHomeSchema>;
export type SftpListInput = z.infer<typeof sftpListSchema>;
export type SftpStatInput = z.infer<typeof sftpStatSchema>;
export type SftpMkdirInput = z.infer<typeof sftpMkdirSchema>;
export type SftpRenameInput = z.infer<typeof sftpRenameSchema>;
export type SftpRemoveInput = z.infer<typeof sftpRemoveSchema>;
export type SftpChmodInput = z.infer<typeof sftpChmodSchema>;
export type SftpReadTextInput = z.infer<typeof sftpReadTextSchema>;
export type SftpWriteTextInput = z.infer<typeof sftpWriteTextSchema>;
export type SftpUploadInput = z.infer<typeof sftpUploadSchema>;
export type SftpUploadPathsInput = z.infer<typeof sftpUploadPathsSchema>;
export type SftpDownloadInput = z.infer<typeof sftpDownloadSchema>;
export type SftpCancelTransferInput = z.infer<typeof sftpCancelTransferSchema>;

/* -------------------------------------------------------------------------- */
/* Containers (T6a) IPC payloads                                               */
/*                                                                             */
/* Regexes mirror the authoritative validators in                              */
/* src/main/containers/commands.ts (the service re-validates every value      */
/* before building a remote command; every argument is shell-quoted).          */
/* -------------------------------------------------------------------------- */

const noBadChars = (v: string): boolean => !/[\0\r\n]/.test(v);

/** Container id or name. */
export const containerIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/, "Invalid container id or name");

/* Mirror of validateImageReference in src/main/containers/commands.ts:
 * `[registry[:port]/]repository[:tag][@digest]` — a ':' followed by
 * digits then '/' is a registry port; the tag ':' is only in the last
 * segment; repository components are lowercase. Keep the two in step. */
function isValidImageReference(v: string): boolean {
  if (!noBadChars(v) || v.startsWith("-") || v.length === 0 || v.length > 255) {
    return false;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._\-/:@]*$/.test(v)) return false;
  if (
    v.includes("//") ||
    v.startsWith("/") ||
    v.endsWith("/") ||
    v.endsWith(":") ||
    v.endsWith("@")
  ) {
    return false;
  }
  let rest = v;
  const at = rest.indexOf("@");
  if (at !== -1) {
    if (rest.indexOf("@", at + 1) !== -1) return false;
    if (!/^[A-Za-z][A-Za-z0-9]*:[A-Fa-f0-9]{32,}$/.test(rest.slice(at + 1))) {
      return false;
    }
    rest = rest.slice(0, at);
    if (rest.length === 0) return false;
  }
  const lastSlash = rest.lastIndexOf("/");
  const lastColon = rest.lastIndexOf(":");
  let namePart = rest;
  if (lastColon > lastSlash) {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(rest.slice(lastColon + 1))) {
      return false;
    }
    namePart = rest.slice(0, lastColon);
    if (namePart.length === 0 || namePart.endsWith("/")) return false;
  }
  const segments = namePart.split("/");
  if (segments.some((s) => s.length === 0)) return false;
  let pathSegments = segments;
  if (segments.length > 1) {
    const first = segments[0]!;
    if (first.includes(".") || first.includes(":") || first === "localhost") {
      const colon = first.indexOf(":");
      let host = first;
      if (colon !== -1) {
        if (first.indexOf(":", colon + 1) !== -1) return false;
        const portText = first.slice(colon + 1);
        host = first.slice(0, colon);
        if (!/^\d{1,5}$/.test(portText)) return false;
        const port = Number(portText);
        if (port < 1 || port > 65535) return false;
      }
      if (host.length === 0 || host.length > 253 || host.includes("..")) return false;
      if (
        host.startsWith(".") ||
        host.endsWith(".") ||
        !host
          .split(".")
          .every((label) => /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label))
      ) {
        return false;
      }
      pathSegments = segments.slice(1);
    }
  }
  if (pathSegments.length === 0) return false;
  return pathSegments.every(
    (segment) =>
      !segment.includes(":") && /^[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*$/.test(segment),
  );
}

export const imageReferenceSchema = z
  .string()
  .min(1)
  .max(255)
  .refine(isValidImageReference, { message: "Invalid image reference" });

export const composeProjectNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,62}$/, "Invalid compose project name");

function isValidPortMapping(v: string): boolean {
  if (!noBadChars(v) || v.startsWith("-")) return false;
  const m = /^(?:([A-Za-z0-9.-]+):)?(\d+):(\d+)(?:\/(tcp|udp))?$/.exec(v);
  if (!m) return false;
  const portOk = (s: string): boolean => {
    const n = Number(s);
    return Number.isInteger(n) && n >= 1 && n <= 65535;
  };
  if (!portOk(m[2]!) || !portOk(m[3]!)) return false;
  const ip = m[1];
  if (ip !== undefined) {
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
      if (!ip.split(".").every((o) => Number(o) <= 255)) return false;
    } else if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(ip)) {
      return false;
    }
  }
  return true;
}

export const portMappingSchema = z
  .string()
  .min(1)
  .max(255)
  .refine(isValidPortMapping, { message: "Invalid port mapping" });

export const envEntrySchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((v) => noBadChars(v) && /^[A-Za-z_][A-Za-z0-9_]*=/.test(v), {
    message: "Invalid environment entry (expected KEY=VALUE)",
  });

function isValidMount(v: string): boolean {
  if (!noBadChars(v) || v.startsWith("-")) return false;
  const parts = v.split(":");
  if (parts.length !== 2 && parts.length !== 3) return false;
  const [source, target, mode] = parts as [string, string, string?];
  if (!target.startsWith("/")) return false;
  if (mode !== undefined && mode !== "ro" && mode !== "rw") return false;
  if (source.startsWith("/")) return true;
  return /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(source);
}

export const mountSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(isValidMount, { message: "Invalid mount (expected source:target[:ro|rw])" });

export const labelSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine((v) => noBadChars(v) && /^[A-Za-z0-9][A-Za-z0-9_.-]*=/.test(v), {
    message: "Invalid label (expected key=value)",
  });

export const networkNameSchema = containerIdSchema;

export const restartPolicySchema = z.enum([
  "no",
  "always",
  "unless-stopped",
  "on-failure",
]);

export const containerRunSpecSchema = z.object({
  name: containerIdSchema.optional(),
  image: imageReferenceSchema,
  command: z
    .string()
    .max(10_000)
    .refine(noBadChars, { message: "Command must not contain NUL or newlines" })
    .optional(),
  ports: z.array(portMappingSchema).max(50),
  env: z.array(envEntrySchema).max(100),
  mounts: z.array(mountSchema).max(50),
  labels: z.array(labelSchema).max(100),
  restartPolicy: restartPolicySchema.optional(),
  network: networkNameSchema.optional(),
});

export const containerTemplateInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .refine(noBadChars, { message: "Template name must not contain NUL or newlines" }),
  image: imageReferenceSchema,
  command: z
    .string()
    .max(10_000)
    .refine(noBadChars, { message: "Command must not contain NUL or newlines" })
    .optional(),
  ports: z.array(portMappingSchema).max(50),
  env: z.array(envEntrySchema).max(100),
  mounts: z.array(mountSchema).max(50),
  labels: z.array(labelSchema).max(100),
  serverIds: z.array(idSchema).max(500),
  restartPolicy: restartPolicySchema.optional(),
  network: networkNameSchema.optional(),
});

export const containerActionNameSchema = z.enum([
  "start",
  "stop",
  "restart",
  "pause",
  "unpause",
  "kill",
  "remove",
]);

export const containersOverviewSchema = z.object({ serverId: idSchema });

export const containersActionSchema = z.object({
  serverId: idSchema,
  containerId: containerIdSchema,
  action: containerActionNameSchema,
  force: z.boolean().default(false),
  removeVolumes: z.boolean().default(false),
});

export const containersInspectSchema = z.object({
  serverId: idSchema,
  containerId: containerIdSchema,
});

const containersLogsOptionsSchema = z.object({
  tail: z.number().int().min(0).max(5000).optional(),
  timestamps: z.boolean().optional(),
});

export const containersLogsSchema = containersLogsOptionsSchema.extend({
  serverId: idSchema,
  containerId: containerIdSchema,
});

export const containersFollowLogsSchema = containersLogsSchema;

export const containersStopLogsSchema = z.object({ streamId: idSchema });

export const containersServerSchema = z.object({ serverId: idSchema });

export const containersPullImageSchema = z.object({
  serverId: idSchema,
  reference: imageReferenceSchema,
});

export const containersRemoveImageSchema = z.object({
  serverId: idSchema,
  imageId: imageReferenceSchema,
  force: z.boolean().default(false),
});

export const containersComposeActionSchema = z.object({
  serverId: idSchema,
  project: composeProjectNameSchema,
  action: z.enum(["up", "down", "restart", "stop"]),
});

export const containersRunSchema = z.object({
  serverId: idSchema,
  spec: containerRunSpecSchema,
});

export const containersSaveTemplateSchema = z.object({
  input: containerTemplateInputSchema,
  id: idSchema.optional(),
});

export const containersDeleteTemplateSchema = z.object({ id: idSchema });

export const containersDeployTemplateSchema = z.object({
  id: idSchema,
  serverIds: z.array(idSchema).max(500),
});

export type ContainerRunSpecInput = z.infer<typeof containerRunSpecSchema>;
export type ContainerTemplateInput = z.infer<typeof containerTemplateInputSchema>;
export type ContainersActionInput = z.infer<typeof containersActionSchema>;
export type ContainersLogsInput = z.infer<typeof containersLogsSchema>;
export type ContainersSaveTemplateInput = z.infer<typeof containersSaveTemplateSchema>;
export type ContainersDeployTemplateInput = z.infer<
  typeof containersDeployTemplateSchema
>;

/* -------------------------------------------------------------------------- */
/* Tunnels / WOL / Discovery (T7b) IPC payloads                                */
/* -------------------------------------------------------------------------- */

/** Tunnel id payload (start/stop/remove). */
export const tunnelIdSchema = z.object({ id: idSchema });

/** Tunnel update payload: flat TunnelInput nested under `input`. */
export const tunnelUpdateSchema = z.object({
  id: idSchema,
  input: tunnelSchema,
});

/** Wake-on-LAN by explicit MAC. MAC format is fully validated by the service. */
export const wolWakeSchema = z.object({
  mac: z.string().trim().min(1).max(64),
  broadcast: z
    .string()
    .regex(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/, "Expected an IPv4 address")
    .refine(
      (v) => v.split(".").every((part) => Number(part) <= 255),
      "Expected an IPv4 address",
    )
    .optional(),
  port: z.number().int().min(1).max(65535).optional(),
});

export const wolWakeServerSchema = z.object({ serverId: idSchema });

/** Discovery scan: CIDR range/privacy limits are enforced by the service. */
export const discoveryScanSchema = z.object({
  cidr: z.string().trim().min(3).max(64),
  port: portSchema.optional(),
});

export const discoveryCancelSchema = z.object({ scanId: idSchema });

export type TunnelIdInput = z.infer<typeof tunnelIdSchema>;
export type TunnelUpdateInput = z.infer<typeof tunnelUpdateSchema>;
export type WolWakeInputPayload = z.infer<typeof wolWakeSchema>;
export type WolWakeServerInput = z.infer<typeof wolWakeServerSchema>;
export type DiscoveryScanInput = z.infer<typeof discoveryScanSchema>;
export type DiscoveryCancelInput = z.infer<typeof discoveryCancelSchema>;

/* -------------------------------------------------------------------------- */
/* Scripts (T7a) IPC payloads                                                  */
/* -------------------------------------------------------------------------- */

export const SCRIPT_COMMAND_MAX_CHARS = 100_000;

export const scriptCommandSchema = z
  .string()
  .min(1)
  .max(SCRIPT_COMMAND_MAX_CHARS)
  .refine((v) => !v.includes("\0"), {
    message: "Command must not contain NUL",
  });

export const scriptsSaveSnippetSchema = z.object({
  input: snippetSchema,
  id: idSchema.optional(),
});

export const scriptsDeleteSnippetSchema = z.object({ id: idSchema });

export const scriptsRunSchema = z
  .object({
    command: scriptCommandSchema.optional(),
    snippetId: idSchema.optional(),
    serverIds: z.array(idSchema).max(500),
    groupIds: z.array(idSchema).max(500).optional(),
    concurrency: z.number().int().min(1).max(16).optional(),
    timeoutSeconds: z.number().int().min(1).max(86_400).optional(),
  })
  // T10d (M5): `command` + `snippetId` together is allowed — snippetId is
  // then only the history label; the command text is what executes.
  .refine((v) => v.command !== undefined || v.snippetId !== undefined, {
    message: "A command or snippetId must be provided",
  });

export const scriptsCancelSchema = z.object({
  batchId: idSchema,
  serverId: idSchema.optional(),
});

export const scriptsOutputSchema = z.object({ runId: idSchema });

export const scriptsDeleteBatchSchema = z.object({ batchId: idSchema });

/* -------------------------------------------------------------------------- */
/* Security backend (T8c): app lock, encrypted backup, audit                    */
/* -------------------------------------------------------------------------- */

export const PASSCODE_MIN_LENGTH = 6;
export const PASSCODE_MAX_LENGTH = 128;

export const passcodeSchema = z
  .string()
  .min(PASSCODE_MIN_LENGTH)
  .max(PASSCODE_MAX_LENGTH);

export const lockSetPasscodeSchema = z.object({
  current: passcodeSchema.optional(),
  next: passcodeSchema,
});

export const lockRemovePasscodeSchema = z.object({
  current: passcodeSchema,
});

export const lockUnlockSchema = z.object({
  passcode: z.string().min(1).max(PASSCODE_MAX_LENGTH),
});

export type LockSetPasscodeInput = z.infer<typeof lockSetPasscodeSchema>;
export type LockRemovePasscodeInput = z.infer<typeof lockRemovePasscodeSchema>;
export type LockUnlockInput = z.infer<typeof lockUnlockSchema>;

/** Backup passphrase: at least 10 characters (never logged or stored). */
export const backupPassphraseSchema = z.string().min(10).max(4096);

export const backupExportEncryptedSchema = z.object({
  passphrase: backupPassphraseSchema,
});

export const backupInspectEncryptedSchema = z.object({
  passphrase: backupPassphraseSchema,
});

export const backupRestoreEncryptedSchema = z.object({
  token: z.string().min(1).max(256),
  mode: z.enum(["merge", "replace"]),
});

export type BackupExportEncryptedInput = z.infer<typeof backupExportEncryptedSchema>;
export type BackupInspectEncryptedInput = z.infer<typeof backupInspectEncryptedSchema>;
export type BackupRestoreEncryptedInput = z.infer<typeof backupRestoreEncryptedSchema>;

/** Decrypted encrypted-backup payload (validated after decryption). */
export const encryptedBackupPayloadSchema = z.object({
  version: z.literal(1),
  data: backupDataSchema,
  secrets: z.record(z.string().min(1).max(512), z.string().max(1_048_576)),
});

export type EncryptedBackupPayload = z.infer<typeof encryptedBackupPayloadSchema>;

/** `.mbak` file envelope: one JSON object; header fields are GCM AAD. */
export const encryptedBackupFileSchema = z.object({
  format: z.literal("meridian-backup"),
  version: z.number().int().min(1),
  createdAt: isoDateTimeSchema,
  appVersion: z.string().min(1).max(64),
  kdf: z.object({
    name: z.literal("scrypt"),
    N: z
      .number()
      .int()
      .min(2)
      .max(2 ** 17),
    r: z.number().int().min(1).max(64),
    p: z.number().int().min(1).max(64),
    salt: z.string().min(1),
  }),
  cipher: z.object({
    name: z.literal("aes-256-gcm"),
    nonce: z.string().min(1),
  }),
  ciphertext: z.string().min(1),
  tag: z.string().min(1),
});

export type EncryptedBackupFile = z.infer<typeof encryptedBackupFileSchema>;

/* Secret store passphrase (T12a): values are secrets — never logged/audited. */
export const SECRETS_PASSPHRASE_MIN_LENGTH = 8;

export const secretsUnlockSchema = z.object({
  passphrase: z.string().min(1).max(4096),
});

export const secretsChangePassphraseSchema = z.object({
  current: z.string().min(1).max(4096),
  next: z.string().min(1).max(4096),
});

export type SecretsUnlockInput = z.infer<typeof secretsUnlockSchema>;
export type SecretsChangePassphraseInput = z.infer<
  typeof secretsChangePassphraseSchema
>;

export const auditListSchema = z.object({
  limit: z.number().int().min(1).max(500).default(100),
  before: z.union([z.string().min(1).max(64), z.number().finite()]).optional(),
  action: z.string().min(1).max(128).optional(),
  outcome: z.enum(["ok", "error"]).optional(),
});

export type AuditListInputValidated = z.infer<typeof auditListSchema>;

export type ScriptsSaveSnippetInput = z.infer<typeof scriptsSaveSnippetSchema>;
export type ScriptsRunInput = z.infer<typeof scriptsRunSchema>;
export type ScriptsCancelInput = z.infer<typeof scriptsCancelSchema>;

/* -------------------------------------------------------------------------- */
/* Assistant (T8a) IPC payloads                                                */
/* -------------------------------------------------------------------------- */

export const aiReasoningEffortSchema = z.enum([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export const aiProviderKindSchema = z.enum([
  "anthropic",
  "openai",
  "openai-compatible",
]);

/** RFC 7230 header field name token. */
export const HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

const RESERVED_HEADER_NAMES = new Set([
  "authorization",
  "content-type",
  "content-length",
  "host",
  "x-api-key",
  "anthropic-version",
]);

export function isValidExtraHeaderName(name: string): boolean {
  return (
    HTTP_HEADER_NAME_RE.test(name) && !RESERVED_HEADER_NAMES.has(name.toLowerCase())
  );
}

export const aiExtraHeadersSchema = z
  .record(z.string(), z.string().min(1).max(4096))
  .refine((v) => Object.keys(v).length <= 10, {
    message: "At most 10 extra headers are allowed",
  })
  .refine(
    (v) =>
      Object.entries(v).every(
        ([name, value]) => isValidExtraHeaderName(name) && !/[\r\n\0]/.test(value),
      ),
    {
      message:
        "Extra header names must be valid HTTP header names and must not override reserved headers (authorization, content-type, x-api-key, anthropic-version, host)",
    },
  );

/**
 * Provider create/update input. `baseUrl`/`model` may be omitted on create
 * (kind defaults apply); on update an omitted field keeps the stored value.
 * `apiKey`: string sets, null clears, undefined keeps. `extraHeaders`:
 * object replaces all, null clears all, undefined keeps.
 */
export const aiProviderInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  kind: aiProviderKindSchema,
  baseUrl: z.string().trim().min(1).max(2048).optional(),
  model: z.string().trim().min(1).max(255).optional(),
  enabled: z.boolean().optional(),
  maxOutputTokens: z.number().int().min(1).max(200_000).optional(),
  apiVersion: z.string().trim().min(1).max(64).optional(),
  reasoningEffort: aiReasoningEffortSchema.optional(),
  allowInsecure: z.boolean().optional(),
  apiKey: z.string().min(1).max(4096).nullable().optional(),
  extraHeaders: aiExtraHeadersSchema.nullable().optional(),
});

export const aiProviderSaveSchema = z.object({
  input: aiProviderInputSchema,
  id: idSchema.optional(),
});

export const aiProviderIdSchema = z.object({ id: idSchema });

export const assistantCreateConversationSchema = z.object({
  providerId: idSchema,
  serverIds: z.array(idSchema).max(500),
  planMode: z.boolean(),
});

export const assistantUpdateConversationSchema = z.object({
  id: idSchema,
  patch: z.object({
    title: z.string().trim().min(1).max(200).optional(),
    providerId: idSchema.optional(),
    serverIds: z.array(idSchema).max(500).optional(),
    planMode: z.boolean().optional(),
  }),
});

export const assistantConversationIdSchema = z.object({ id: idSchema });

export const assistantSendSchema = z.object({
  conversationId: idSchema,
  text: z.string().trim().min(1).max(100_000),
});

export const assistantStopSchema = z.object({ conversationId: idSchema });

export const assistantResolveToolSchema = z.object({
  requestId: idSchema,
  decision: z.enum(["approve", "deny"]),
  note: z.string().max(2000).optional(),
});

/* Assistant skills (T11a) */
export const assistantSkillNameSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9-]{0,31}$/,
    "Skill name must be 1–32 lowercase letters, digits or hyphens, starting with a letter or digit",
  );

export const assistantSkillInputSchema = z.object({
  name: assistantSkillNameSchema,
  description: z.string().trim().max(200),
  prompt: z.string().min(1).max(8000),
  planMode: z.boolean().optional(),
});

export const assistantSaveSkillSchema = z.object({
  input: assistantSkillInputSchema,
  id: idSchema.optional(),
});

export const assistantDeleteSkillSchema = z.object({ id: idSchema });

/* Interactive sign-in prompts (T12b). Answers are secrets: schemas only
 * bound their size; they are never logged or audited. */
export const authRespondSchema = z.object({
  requestId: idSchema,
  answers: z.array(z.string().max(4096)).max(8),
});

export const authCancelSchema = z.object({ requestId: idSchema });

export const authSignInSchema = z.object({ serverId: idSchema });

export type AuthRespondInput = z.infer<typeof authRespondSchema>;
export type AuthCancelInput = z.infer<typeof authCancelSchema>;
export type AuthSignInInput = z.infer<typeof authSignInSchema>;

export type AssistantSkillInput = z.infer<typeof assistantSkillInputSchema>;
export type AssistantSaveSkillInput = z.infer<typeof assistantSaveSkillSchema>;
export type AssistantDeleteSkillInput = z.infer<typeof assistantDeleteSkillSchema>;

export type AiProviderInput = z.infer<typeof aiProviderInputSchema>;
export type AiProviderSaveInput = z.infer<typeof aiProviderSaveSchema>;
export type AssistantCreateConversationInput = z.infer<
  typeof assistantCreateConversationSchema
>;
export type AssistantUpdateConversationInput = z.infer<
  typeof assistantUpdateConversationSchema
>;
export type AssistantSendInput = z.infer<typeof assistantSendSchema>;
export type AssistantResolveToolInput = z.infer<typeof assistantResolveToolSchema>;
