import { IPC } from "../../shared/ipc";

/**
 * Declarative audit descriptors (T8c): channel -> how to derive a short
 * `target` and an optional `detail` from the *validated* IPC payload (and,
 * where noted, the handler result). `registerHandler` consults this table
 * after each handler settles and records ok/error centrally — services never
 * write audit entries themselves.
 *
 * SECRET HYGIENE: descriptors must NEVER read secret-bearing fields
 * (passwords, passphrases, private keys, API keys, file contents,
 * environment values, full script text beyond the sanctioned 80-char
 * preview). Only ids, names, paths, modes, counts and fixed enums are used.
 * A unit test feeds every descriptor sentinel secret strings in those
 * secret-bearing fields and asserts none reaches the log.
 */
export interface AuditDescriptorContext {
  /** Handler result on success (undefined on error). */
  result?: unknown;
  /** Serialized handler error code on failure. */
  errorCode?: string;
}

export interface AuditDescriptor {
  channel: string;
  action: string;
  target?: (payload: unknown, ctx: AuditDescriptorContext) => string | undefined;
  detail?: (payload: unknown, ctx: AuditDescriptorContext) => string | undefined;
  /** Default: record on both outcomes. */
  shouldRecord?: (payload: unknown, ctx: AuditDescriptorContext) => boolean;
}

/* -------------------------------------------------------------------------- */
/* Safe payload accessors (validated payloads are `unknown` here by design)   */
/* -------------------------------------------------------------------------- */

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Rec)
    : {};
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function inputRec(payload: unknown): Rec {
  return rec(rec(payload).input);
}

function short(value: string | undefined, max = 256): string | undefined {
  return value === undefined ? undefined : value.slice(0, max);
}

/** serverId target shared by per-server channels. */
function serverTarget(payload: unknown): string | undefined {
  const p = rec(payload);
  return short(str(p.serverId) ?? str(p.id));
}

function joinParts(...parts: (string | number | undefined)[]): string | undefined {
  const kept = parts.filter((p) => p !== undefined && p !== "");
  return kept.length > 0 ? kept.join(":") : undefined;
}

function exposedDetail(payload: unknown): string | undefined {
  const input = inputRec(payload);
  const direct = rec(payload);
  const bindHost =
    str(input.bindHost) ??
    (inputRec(payload).bindHost === undefined ? str(direct.bindHost) : undefined);
  if (bindHost === undefined) return undefined;
  return bindHost === "0.0.0.0" ? "exposed" : "local";
}

const both: AuditDescriptor["shouldRecord"] = () => true;

function d(
  partial: Omit<AuditDescriptor, "shouldRecord"> & Partial<AuditDescriptor>,
): AuditDescriptor {
  return { shouldRecord: both, ...partial };
}

export const AUDIT_DESCRIPTORS: AuditDescriptor[] = [
  /* Servers */
  d({
    channel: IPC.serversCreate,
    action: "server.create",
    target: (p) => short(str(rec(p).name)),
  }),
  d({
    channel: IPC.serversCreateMany,
    action: "server.createMany",
    target: (p) => {
      const lines = rec(p).lines;
      return Array.isArray(lines) ? `${lines.length} line(s)` : undefined;
    },
    detail: (p, ctx) => {
      const created = rec(ctx.result).created;
      const auth = short(str(rec(p).authType));
      const count = Array.isArray(created) ? `${created.length} created` : undefined;
      return joinParts(auth, count);
    },
  }),
  d({
    channel: IPC.serversUpdate,
    action: "server.update",
    target: (p) => short(str(rec(p).id) ?? str(inputRec(p).name)),
  }),
  d({
    channel: IPC.serversDelete,
    action: "server.delete",
    target: (p) => short(str(rec(p).id)),
  }),
  /* Keys (never privateKey / passphrase) */
  d({
    channel: IPC.keysGenerate,
    action: "key.generate",
    target: (p) => short(str(rec(p).name)),
    detail: (p) => short(str(rec(p).algorithm)),
  }),
  d({
    channel: IPC.keysImport,
    action: "key.import",
    target: (p) => short(str(rec(p).name)),
  }),
  d({
    channel: IPC.keysDelete,
    action: "key.delete",
    target: (p) => short(str(rec(p).id)),
  }),
  d({
    channel: IPC.keysInstall,
    action: "key.install",
    target: (p) => joinParts(str(rec(p).keyId), str(rec(p).serverId)),
  }),
  /* Proxy profiles (T10e): name only, never credentials */
  d({
    channel: IPC.proxiesSave,
    action: "proxy.save",
    target: (p) => short(str(inputRec(p).name) ?? str(inputRec(p).host)),
  }),
  d({
    channel: IPC.proxiesDelete,
    action: "proxy.delete",
    target: (p) => short(str(rec(p).id)),
  }),
  /* Host keys */
  d({
    channel: IPC.hostKeysAccept,
    action: "hostkey.accept",
    target: (p) => {
      const hk = rec(rec(p).hostKey);
      return joinParts(str(hk.host), num(hk.port));
    },
    detail: (p) => short(str(rec(rec(p).hostKey).fingerprint)),
  }),
  d({
    channel: IPC.hostKeysRemove,
    action: "hostkey.remove",
    target: (p) => joinParts(str(rec(p).host), num(rec(p).port)),
  }),
  /* SFTP (paths only — never file contents) */
  d({
    channel: IPC.sftpRemove,
    action: "sftp.remove",
    target: (p) => serverTarget(p),
    detail: (p) => short(str(rec(p).path)),
  }),
  d({
    channel: IPC.sftpRename,
    action: "sftp.rename",
    target: (p) => serverTarget(p),
    detail: (p) => {
      const from = str(rec(p).from);
      const to = str(rec(p).to);
      return from && to ? `${from} -> ${to}`.slice(0, 512) : short(from ?? to);
    },
  }),
  d({
    channel: IPC.sftpChmod,
    action: "sftp.chmod",
    target: (p) => serverTarget(p),
    detail: (p) => {
      const path = str(rec(p).path);
      const mode = num(rec(p).mode);
      if (path === undefined || mode === undefined) return short(path);
      return `${path} mode=${mode.toString(8)}`;
    },
  }),
  d({
    channel: IPC.sftpWriteText,
    action: "sftp.writeText",
    target: (p) => serverTarget(p),
    detail: (p) => short(str(rec(p).path)),
  }),
  d({
    channel: IPC.sftpWriteTextSudo,
    action: "sftp.writeTextSudo",
    target: (p) => serverTarget(p),
    detail: (p) => short(str(rec(p).path)),
  }),
  d({
    channel: IPC.sftpUpload,
    action: "sftp.upload",
    target: (p) => serverTarget(p),
    detail: (p) => short(str(rec(p).remoteDir)),
  }),
  d({
    channel: IPC.sftpUploadPaths,
    action: "sftp.upload",
    target: (p) => serverTarget(p),
    detail: (p) => {
      const dir = str(rec(p).remoteDir);
      const paths = rec(p).paths;
      const count = Array.isArray(paths) ? paths.length : 0;
      return short(dir ? `${dir} (${count} dropped)` : undefined);
    },
  }),
  d({
    channel: IPC.sftpDownload,
    action: "sftp.download",
    target: (p) => serverTarget(p),
    detail: (p) => short(str(rec(p).remotePath)),
  }),
  d({
    channel: IPC.sftpCopy,
    action: "sftp.copy",
    target: (p) =>
      joinParts(str(rec(p).sourceServerId), str(rec(p).destinationServerId)),
    detail: (p) => short(str(rec(p).sourcePath)),
  }),
  d({
    channel: IPC.sftpSaveBookmark,
    action: "sftp.bookmark.save",
    target: (p) => serverTarget(p),
    detail: (p) => short(str(rec(p).path)),
  }),
  d({
    channel: IPC.sftpRemoveBookmark,
    action: "sftp.bookmark.remove",
    target: (p) => serverTarget(p),
    detail: (p) => short(str(rec(p).id)),
  }),
  d({
    channel: IPC.sftpClearRecent,
    action: "sftp.recent.clear",
    target: (p) => serverTarget(p),
  }),
  /* Processes */
  d({
    channel: IPC.metricsSignalProcess,
    action: "process.signal",
    target: (p) => joinParts(str(rec(p).serverId), num(rec(p).pid)),
    detail: (p) => short(str(rec(p).signal)),
  }),
  /* Containers (never env values or run commands) */
  d({
    channel: IPC.containersAction,
    action: "container.action",
    target: (p) => joinParts(str(rec(p).serverId), str(rec(p).containerId)),
    detail: (p) => short(str(rec(p).action)),
  }),
  d({
    channel: IPC.containersRun,
    action: "container.run",
    target: (p) => serverTarget(p),
    detail: (p) => short(str(rec(rec(p).spec).image)),
  }),
  d({
    channel: IPC.containersRemoveImage,
    action: "container.removeImage",
    target: (p) => serverTarget(p),
    detail: (p) => short(str(rec(p).imageId)),
  }),
  d({
    channel: IPC.containersPullImage,
    action: "container.pullImage",
    target: (p) => serverTarget(p),
    detail: (p) => short(str(rec(p).reference)),
  }),
  d({
    channel: IPC.containersComposeAction,
    action: "container.compose",
    target: (p) => serverTarget(p),
    detail: (p) => {
      const project = str(rec(p).project);
      const action = str(rec(p).action);
      return project && action ? `${project}:${action}` : short(project ?? action);
    },
  }),
  d({
    channel: IPC.containersDeployTemplate,
    action: "container.deployTemplate",
    target: (p) => short(str(rec(p).id)),
    detail: (p) => {
      const ids = rec(p).serverIds;
      return Array.isArray(ids) ? `${ids.length} server(s)` : undefined;
    },
  }),
  /* Scripts: target = server count; detail = snippet name (from the batch
     result) or the first 80 characters of an ad-hoc command. */
  d({
    channel: IPC.scriptsRun,
    action: "scripts.run",
    target: (p) => {
      const ids = rec(p).serverIds;
      return Array.isArray(ids) ? `${ids.length} server(s)` : undefined;
    },
    detail: (p, ctx) => {
      const batch = rec(ctx.result);
      const name = str(batch.name);
      if (name !== undefined && name !== "Ad-hoc command") return short(name);
      const command = str(rec(p).command);
      return command === undefined ? short(name) : command.slice(0, 80);
    },
  }),
  d({
    channel: IPC.scriptsCancel,
    action: "scripts.cancel",
    target: (p) => short(str(rec(p).batchId)),
    detail: (p) => short(str(rec(p).serverId)),
  }),
  /* Tunnels (flag exposed binds) */
  d({
    channel: IPC.tunnelsCreate,
    action: "tunnel.create",
    target: (p) => short(str(rec(p).name)),
    detail: (p) => exposedDetail(p),
  }),
  d({
    channel: IPC.tunnelsUpdate,
    action: "tunnel.update",
    target: (p) => short(str(rec(p).id) ?? str(inputRec(p).name)),
    detail: (p) => exposedDetail(p),
  }),
  d({
    channel: IPC.tunnelsRemove,
    action: "tunnel.delete",
    target: (p) => short(str(rec(p).id)),
  }),
  d({
    channel: IPC.tunnelsStart,
    action: "tunnel.start",
    target: (p) => short(str(rec(p).id)),
    detail: (_p, ctx) => {
      const result = rec(ctx.result);
      return result.exposed === true ? "exposed" : undefined;
    },
  }),
  /* Wake-on-LAN / discovery */
  d({
    channel: IPC.wolWake,
    action: "wol.wake",
    target: (p) => short(str(rec(p).mac)),
  }),
  d({
    channel: IPC.wolWakeServer,
    action: "wol.wakeServer",
    target: (p) => short(str(rec(p).serverId)),
  }),
  d({
    channel: IPC.discoveryScan,
    action: "discovery.scan",
    target: (p) => short(str(rec(p).cidr)),
  }),
  /* Settings: security-relevant changes only (keys changed, never secrets —
     security patch fields are numbers/booleans by schema). */
  d({
    channel: IPC.settingsUpdate,
    action: "settings.security",
    target: () => "security",
    detail: (p) => {
      const security = rec(rec(p).security);
      const keys = Object.keys(security).filter((k) =>
        ["autoLockMinutes", "lockOnMinimize"].includes(k),
      );
      return keys.length > 0 ? keys.join(",") : undefined;
    },
    shouldRecord: (p) =>
      rec(rec(p).security) !== undefined &&
      Object.keys(rec(rec(p).security)).length > 0,
  }),
  /* Backup (never the passphrase) */
  d({
    channel: IPC.backupExportConfig,
    action: "backup.export",
  }),
  d({
    channel: IPC.backupImportConfig,
    action: "backup.import",
    detail: (p) => short(str(rec(p).mode)),
  }),
  d({
    channel: IPC.backupExportEncrypted,
    action: "backup.exportEncrypted",
  }),
  d({
    channel: IPC.backupInspectEncrypted,
    action: "backup.inspectEncrypted",
  }),
  d({
    channel: IPC.backupRestoreEncrypted,
    action: "backup.restoreEncrypted",
    detail: (p) => short(str(rec(p).mode)),
  }),
  /* Assistant: tool approval decisions and provider changes (never keys). */
  d({
    channel: IPC.assistantResolveTool,
    action: "assistant.toolApproval",
    target: (p) => short(str(rec(p).requestId)),
    detail: (p) => {
      const decision = str(rec(p).decision);
      return decision === "approve"
        ? "approved"
        : decision === "deny"
          ? "denied"
          : undefined;
    },
  }),
  d({
    channel: IPC.assistantSaveProvider,
    action: "assistant.saveProvider",
    target: (p) => short(str(rec(rec(p).input).name)),
    detail: (p) => short(str(rec(rec(p).input).kind)),
  }),
  d({
    channel: IPC.assistantDeleteProvider,
    action: "assistant.deleteProvider",
    target: (p) => short(str(rec(p).id)),
  }),
  /* Assistant skills (T11a): name only, never the prompt. */
  d({
    channel: IPC.assistantSaveSkill,
    action: "assistant.saveSkill",
    target: (p) => short(str(inputRec(p).name)),
    detail: (p) => (inputRec(p).planMode === true ? "plan mode" : undefined),
  }),
  d({
    channel: IPC.assistantDeleteSkill,
    action: "assistant.deleteSkill",
    /* Prefer the deleted skill's name from the handler result (the record
       no longer exists by the time the audit runs); fall back to the id. */
    target: (p, ctx) => short(str(rec(ctx.result).name) ?? str(rec(p).id)),
  }),
  /* App lock: set/remove always; unlock only failures (incl. lockout). */
  d({
    channel: IPC.lockSetPasscode,
    action: "lock.setPasscode",
  }),
  d({
    channel: IPC.lockRemovePasscode,
    action: "lock.removePasscode",
  }),
  /* Secret-store passphrase (T12a): never the passphrase values. Unlock is
     recorded only on failure (the success is a plain logger line); change
     is recorded with no target/detail at all. */
  d({
    channel: IPC.secretsUnlock,
    action: "secrets.unlockFailed",
    detail: (_p, ctx) => {
      const result = rec(ctx.result);
      const retry = num(result.retryAfterMs);
      return retry !== undefined && retry > 0
        ? `lockout retryAfterMs=${Math.round(retry)}`
        : undefined;
    },
    shouldRecord: (_p, ctx) => {
      if (ctx.errorCode !== undefined) return true;
      const result = rec(ctx.result);
      return result.ok === false;
    },
  }),
  d({
    channel: IPC.secretsChangePassphrase,
    action: "secrets.changePassphrase",
  }),
  d({
    channel: IPC.lockUnlock,
    action: "lock.unlockFailed",
    detail: (_p, ctx) => {
      const result = rec(ctx.result);
      const retry = num(result.retryAfterMs);
      return retry !== undefined && retry > 0
        ? `lockout retryAfterMs=${Math.round(retry)}`
        : undefined;
    },
    shouldRecord: (_p, ctx) => {
      if (ctx.errorCode !== undefined) return true;
      const result = rec(ctx.result);
      return result.ok === false;
    },
  }),
];

const byChannel = new Map<string, AuditDescriptor>();
for (const descriptor of AUDIT_DESCRIPTORS) {
  byChannel.set(descriptor.channel, descriptor);
}

export function auditDescriptorForChannel(
  channel: string,
): AuditDescriptor | undefined {
  return byChannel.get(channel);
}

/**
 * Derive `{ action, target?, detail? }` for a settled handler call, or null
 * when the channel is not audited / should not be recorded this time.
 */
export function deriveAuditFields(
  channel: string,
  payload: unknown,
  ctx: AuditDescriptorContext,
): { action: string; target?: string; detail?: string } | null {
  const descriptor = byChannel.get(channel);
  if (!descriptor) return null;
  try {
    if (descriptor.shouldRecord && !descriptor.shouldRecord(payload, ctx)) return null;
    const target = descriptor.target?.(payload, ctx);
    const detail = descriptor.detail?.(payload, ctx);
    const out: { action: string; target?: string; detail?: string } = {
      action: descriptor.action,
    };
    if (target !== undefined) out.target = target;
    if (detail !== undefined) out.detail = detail;
    return out;
  } catch {
    // Derivation must never break the handler or leak via an exception.
    return null;
  }
}
