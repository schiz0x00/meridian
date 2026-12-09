import { serverInputSchema, type ServerInput } from "@shared/schemas";
import type {
  AuthType,
  ContainerRuntime,
  ServerSnapshot,
  TerminalSessionMode,
  TerminalType,
} from "@shared/types";
import { broadcastFieldError, macFieldError, normalizeMac } from "./networking";

/**
 * Pure form-state <-> ServerInput mapping and validation for the server
 * create/edit form. No React, no IPC: safe to unit test in isolation.
 *
 * Secrets: the renderer only ever holds what the user typed into the form.
 * Blank password/passphrase fields are omitted from the input entirely so
 * the main process keeps the stored secret on update. The clear flags map
 * to the update options understood by `servers.update`.
 */

export interface ServerFormState {
  name: string;
  host: string;
  /** Text so an empty/invalid field can surface a field error. */
  port: string;
  username: string;
  authType: AuthType;
  password: string;
  keyId: string;
  passphrase: string;
  clearPassword: boolean;
  clearPassphrase: boolean;
  groupIds: string[];
  /** Free text; parsed by {@link parseTags} (comma separated). */
  tagsText: string;
  notes: string;
  jumpServerId: string;
  failoverHost: string;
  failoverPort: string;
  failoverJumpServerId: string;
  startupScript: string;
  /** T10b: per-server terminal session preset. */
  terminalSessionMode: TerminalSessionMode;
  terminalSessionName: string;
  sftpDefaultDir: string;
  metricsEnabled: boolean;
  containersEnabled: boolean;
  containerRuntime: ContainerRuntime;
  agentForwarding: boolean;
  keepaliveSeconds: string;
  wolMac: string;
  wolBroadcast: string;
  terminalType: TerminalType;
  /** SOCKS5 proxy profile id ("" = none). Edited in the Advanced section. */
  proxyId: string;
  defaultInterface: string;
  hiddenDisks: string[];
  /** T10d M7: editable custom-metric rows (thresholds as text). */
  customMetrics: CustomMetricFormRow[];
}

/** One editable custom-metric row in the server form (T10d M7). */
export interface CustomMetricFormRow {
  label: string;
  command: string;
  unit: string;
  warnThreshold: string;
  criticalThreshold: string;
}

export const MAX_CUSTOM_METRICS = 8;

export function emptyCustomMetricRow(): CustomMetricFormRow {
  return { label: "", command: "", unit: "", warnThreshold: "", criticalThreshold: "" };
}

export type ServerFormErrors = Partial<Record<string, string>>;

export interface ServerFormContext {
  /** Editing an existing server (blank secrets keep the stored value). */
  isEdit?: boolean;
  hasPassword?: boolean;
  hasKeyPassphrase?: boolean;
}

export interface ServerUpdateOptions {
  clearPassword: boolean;
  clearPassphrase: boolean;
}

export interface BuildServerInputResult {
  input: ServerInput | null;
  errors: ServerFormErrors;
  options: ServerUpdateOptions;
}

export function createDefaultServerForm(): ServerFormState {
  return {
    name: "",
    host: "",
    port: "22",
    username: "",
    authType: "password",
    password: "",
    keyId: "",
    passphrase: "",
    clearPassword: false,
    clearPassphrase: false,
    groupIds: [],
    tagsText: "",
    notes: "",
    jumpServerId: "",
    failoverHost: "",
    failoverPort: "",
    failoverJumpServerId: "",
    startupScript: "",
    terminalSessionMode: "plain",
    terminalSessionName: "",
    sftpDefaultDir: "/",
    metricsEnabled: true,
    containersEnabled: false,
    containerRuntime: "docker",
    agentForwarding: false,
    keepaliveSeconds: "30",
    wolMac: "",
    wolBroadcast: "",
    terminalType: "ssh",
    proxyId: "",
    defaultInterface: "",
    hiddenDisks: [],
    customMetrics: [],
  };
}

/** Alias kept short for call sites that prefer it. */
export const defaultServerForm = createDefaultServerForm;

export function serverFormFromSnapshot(server: ServerSnapshot): ServerFormState {
  return {
    name: server.name,
    host: server.host,
    port: String(server.port),
    username: server.username,
    authType: server.authType,
    // Secrets are never returned to the renderer: start blank so an
    // untouched field keeps the stored value on update.
    password: "",
    keyId: server.keyId ?? "",
    passphrase: "",
    clearPassword: false,
    clearPassphrase: false,
    groupIds: [...server.groupIds],
    tagsText: server.tags.join(", "),
    notes: server.notes,
    jumpServerId: server.jumpServerId ?? "",
    failoverHost: server.failover?.host ?? "",
    failoverPort: server.failover ? String(server.failover.port) : "",
    failoverJumpServerId: server.failover?.jumpServerId ?? "",
    startupScript: server.startupScript ?? "",
    terminalSessionMode: server.terminalSessionMode ?? "plain",
    terminalSessionName: server.terminalSessionName ?? "",
    sftpDefaultDir: server.sftpDefaultDir || "/",
    metricsEnabled: server.metricsEnabled,
    containersEnabled: server.containersEnabled,
    containerRuntime: server.containerRuntime,
    agentForwarding: server.agentForwarding,
    keepaliveSeconds: String(server.keepaliveSeconds),
    wolMac: server.wolMac ?? "",
    wolBroadcast: server.wolBroadcast ?? "",
    terminalType: server.terminalType,
    proxyId: server.proxyId ?? "",
    defaultInterface: server.defaultInterface ?? "",
    hiddenDisks: [...server.hiddenDisks],
    customMetrics: (server.customMetrics ?? []).map((m) => ({
      label: m.label,
      command: m.command,
      unit: m.unit,
      warnThreshold: m.warnThreshold !== undefined ? String(m.warnThreshold) : "",
      criticalThreshold:
        m.criticalThreshold !== undefined ? String(m.criticalThreshold) : "",
    })),
  };
}

/** Parse the tags text field: comma separated, trimmed, de-duplicated. */
export function parseTags(tagsText: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const raw of tagsText.split(",")) {
    const tag = raw.trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
  }
  return tags;
}

/**
 * Map form state to a ServerInput. Optional fields left empty are omitted
 * (never sent as empty strings). Blank secrets are omitted so updates keep
 * the stored value. Assumes the caller validated first; numeric fields are
 * parsed with `Number(...)` (validation rejects non-numeric text).
 */
export function toServerInput(state: ServerFormState): ServerInput {
  const name = state.name.trim();
  const host = state.host.trim();
  const username = state.username.trim();
  const sftpDefaultDir = state.sftpDefaultDir.trim() || "/";
  const wolMac = state.wolMac.trim();
  const startupScript = state.startupScript;
  const failoverHost = state.failoverHost.trim();

  const input: ServerInput = {
    name,
    host,
    port: Number(state.port),
    username,
    authType: state.authType,
    groupIds: [...state.groupIds],
    tags: parseTags(state.tagsText),
    notes: state.notes,
    terminalType: state.terminalType,
    sftpDefaultDir,
    metricsEnabled: state.metricsEnabled,
    containersEnabled: state.containersEnabled,
    containerRuntime: state.containerRuntime,
    agentForwarding: state.agentForwarding,
    keepaliveSeconds: Number(state.keepaliveSeconds),
    hiddenDisks: [...state.hiddenDisks],
  };

  if (state.authType === "key" && state.keyId.trim()) {
    input.keyId = state.keyId.trim();
  }
  if (state.password) {
    input.password = state.password;
  }
  if (state.passphrase) {
    input.passphrase = state.passphrase;
  }
  if (state.jumpServerId.trim()) {
    input.jumpServerId = state.jumpServerId.trim();
  }
  if (state.proxyId.trim()) {
    input.proxyId = state.proxyId.trim();
  }
  if (state.defaultInterface.trim()) {
    input.defaultInterface = state.defaultInterface.trim();
  }
  if (failoverHost) {
    input.failover = {
      host: failoverHost,
      port: Number(state.failoverPort),
      ...(state.failoverJumpServerId.trim()
        ? { jumpServerId: state.failoverJumpServerId.trim() }
        : {}),
    };
  }
  if (startupScript.trim()) {
    input.startupScript = startupScript;
  }
  // T10b preset: plain is the default (omitted); a name is only meaningful
  // with tmux/zellij and is validated by the shared schema.
  if (state.terminalSessionMode !== "plain") {
    input.terminalSessionMode = state.terminalSessionMode;
    const sessionName = state.terminalSessionName.trim();
    if (sessionName) input.terminalSessionName = sessionName;
  }
  if (wolMac) {
    input.wolMac = normalizeMac(wolMac) ?? wolMac;
  }
  const wolBroadcast = state.wolBroadcast.trim();
  if (wolBroadcast) {
    input.wolBroadcast = wolBroadcast;
  }
  const customMetrics = state.customMetrics
    .filter((row) => row.label.trim() || row.command.trim())
    .map((row) => ({
      label: row.label.trim(),
      command: row.command.trim(),
      unit: row.unit.trim(),
      ...(row.warnThreshold.trim()
        ? { warnThreshold: Number(row.warnThreshold.trim()) }
        : {}),
      ...(row.criticalThreshold.trim()
        ? { criticalThreshold: Number(row.criticalThreshold.trim()) }
        : {}),
    }));
  if (customMetrics.length > 0) {
    input.customMetrics = customMetrics;
  }
  return input;
}

/**
 * Map form state to the `servers.update` options object.
 *
 * Beyond the explicit clear flags, a stored secret that no longer matches
 * the chosen auth type is cleared automatically: the backend's
 * `updateServer` drops a key passphrase when auth switches away from key,
 * but it keeps a stored password when auth switches to key — so on an edit
 * with key auth we send `clearPassword` when a password is stored, and on
 * an edit with password auth we send `clearPassphrase` when a passphrase
 * is stored. Both are harmless if the backend already dropped the secret.
 */
export function toUpdateOptions(
  state: ServerFormState,
  context: ServerFormContext = {},
): ServerUpdateOptions {
  const isEdit = context.isEdit ?? false;
  return {
    clearPassword:
      state.clearPassword ||
      (isEdit && state.authType === "key" && Boolean(context.hasPassword)),
    clearPassphrase:
      state.clearPassphrase ||
      (isEdit && state.authType === "password" && Boolean(context.hasKeyPassphrase)),
  };
}

function parsePortField(
  value: string,
  label: string,
  errors: ServerFormErrors,
  key: string,
): void {
  const trimmed = value.trim();
  if (!trimmed) {
    errors[key] = `${label} is required`;
    return;
  }
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    errors[key] = `${label} must be a whole number between 1 and 65535`;
  }
}

/**
 * Validate form state. Returns per-field error messages keyed by form field
 * name (e.g. `name`, `port`, `keyId`, `failoverHost`). Combines explicit
 * form rules (key auth requires a key, failover completeness, secret
 * handling) with `serverInputSchema` issues mapped back to form fields.
 */
export function validateServerForm(
  state: ServerFormState,
  context: ServerFormContext = {},
): ServerFormErrors {
  const errors: ServerFormErrors = {};
  const isEdit = context.isEdit ?? false;

  if (!state.name.trim()) errors.name = "Name is required";
  if (!state.host.trim()) errors.host = "Host is required";
  if (!state.username.trim()) errors.username = "Username is required";
  parsePortField(state.port, "Port", errors, "port");

  const keepalive = state.keepaliveSeconds.trim();
  if (!keepalive) {
    errors.keepaliveSeconds = "Keepalive is required";
  } else {
    const n = Number(keepalive);
    if (!Number.isInteger(n) || n < 0 || n > 3600) {
      errors.keepaliveSeconds = "Keepalive must be a whole number between 0 and 3600";
    }
  }

  // T10d M7 custom metrics: blank rows are ignored; started rows must be
  // complete (label + single-line command ≤512 chars, unit ≤12 chars).
  const startedRows = state.customMetrics.filter(
    (row) => row.label.trim() || row.command.trim() || row.unit.trim(),
  );
  if (startedRows.length > MAX_CUSTOM_METRICS) {
    errors.customMetrics = `At most ${MAX_CUSTOM_METRICS} custom metrics are allowed`;
  }
  for (const [i, row] of state.customMetrics.entries()) {
    if (!row.label.trim() && !row.command.trim() && !row.unit.trim()) continue;
    if (!row.label.trim()) errors[`customMetrics.${i}.label`] = "Label is required";
    if (row.label.trim().length > 64) {
      errors[`customMetrics.${i}.label`] = "Label must be at most 64 characters";
    }
    if (!row.command.trim()) {
      errors[`customMetrics.${i}.command`] = "Command is required";
    } else if (row.command.trim().length > 512) {
      errors[`customMetrics.${i}.command`] = "Command must be at most 512 characters";
    } else if (/[\n\r\0]/.test(row.command)) {
      errors[`customMetrics.${i}.command`] = "Command must be a single line";
    }
    if (row.unit.trim().length > 12) {
      errors[`customMetrics.${i}.unit`] = "Unit must be at most 12 characters";
    }
    for (const key of ["warnThreshold", "criticalThreshold"] as const) {
      const text = row[key].trim();
      if (text && !Number.isFinite(Number(text))) {
        errors[`customMetrics.${i}.${key}`] = "Threshold must be a number";
      }
    }
  }

  if (
    state.terminalSessionMode !== "plain" &&
    state.terminalSessionName.trim() &&
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(state.terminalSessionName.trim())
  ) {
    errors.terminalSessionName =
      "Session name must be 1-32 letters, digits, '_' or '-'";
  }

  if (!state.sftpDefaultDir.trim()) {
    errors.sftpDefaultDir = "SFTP directory is required";
  } else if (!state.sftpDefaultDir.trim().startsWith("/")) {
    errors.sftpDefaultDir = "SFTP directory must be an absolute path";
  }

  if (state.authType === "key" && !state.keyId.trim()) {
    errors.keyId = "Select a key for key authentication";
  }

  if (state.authType === "password" && !state.password) {
    // Blank keeps the stored secret on edit — unless the user explicitly
    // cleared it, in which case a password-auth server would be left with
    // no credential at all, so a new password is required.
    const keptStored = isEdit && context.hasPassword && !state.clearPassword;
    if (!keptStored) {
      errors.password = "Password is required";
    }
  }

  // Failover is all-or-nothing: host + port together.
  const failoverHost = state.failoverHost.trim();
  const failoverPort = state.failoverPort.trim();
  if (failoverHost && !failoverPort) {
    errors.failoverPort = "Failover port is required when a failover host is set";
  } else if (!failoverHost && failoverPort) {
    errors.failoverHost = "Failover host is required when a failover port is set";
  }
  if (failoverPort) {
    parsePortField(state.failoverPort, "Failover port", errors, "failoverPort");
  }

  const wolMacError = macFieldError(state.wolMac);
  if (wolMacError) {
    errors.wolMac = wolMacError;
  }
  const wolBroadcastError = broadcastFieldError(state.wolBroadcast);
  if (wolBroadcastError) {
    errors.wolBroadcast = wolBroadcastError;
  }

  // Schema validation on the mapped input; map issues back to form fields.
  // Numeric fields that failed form validation are mapped too, but form
  // messages (above) win so the wording stays field-specific.
  const input = toServerInput(state);
  const result = serverInputSchema.safeParse(input);
  if (!result.success) {
    for (const issue of result.error.issues) {
      const path = issue.path.map(String);
      const field = formFieldForPath(path);
      if (field && !errors[field]) {
        errors[field] = issue.message;
      }
    }
  }

  return errors;
}

function formFieldForPath(path: string[]): string | null {
  if (path.length === 0) return null;
  if (path[0] === "failover") {
    if (path[1] === "host") return "failoverHost";
    if (path[1] === "port") return "failoverPort";
    if (path[1] === "jumpServerId") return "failoverJumpServerId";
    return "failoverHost";
  }
  if (path[0] === "tags") return "tagsText";
  if (path[0] === "jumpServerId") return "jumpServerId";
  if (path[0] === "proxyId") return "proxyId";
  return path[0] ?? null;
}

/* -------------------------------------------------------------------------- */
/* Display order / error visibility (for touched + attempted UX)              */
/* -------------------------------------------------------------------------- */

/** Fields in the order they appear in the server form (top to bottom). */
export const SERVER_FORM_FIELD_ORDER = [
  "name",
  "username",
  "host",
  "port",
  "authType",
  "password",
  "keyId",
  "passphrase",
  "groupIds",
  "tagsText",
  "notes",
  "jumpServerId",
  "proxyId",
  "failoverHost",
  "failoverPort",
  "failoverJumpServerId",
  "startupScript",
  "sftpDefaultDir",
  "containerRuntime",
  "keepaliveSeconds",
  "wolMac",
  "wolBroadcast",
] as const;

export type ServerFormField = (typeof SERVER_FORM_FIELD_ORDER)[number];

/** Fields rendered inside the collapsible "Advanced" section. */
export const ADVANCED_SERVER_FORM_FIELDS: readonly ServerFormField[] = [
  "jumpServerId",
  "proxyId",
  "failoverHost",
  "failoverPort",
  "failoverJumpServerId",
  "startupScript",
  "sftpDefaultDir",
  "containerRuntime",
  "keepaliveSeconds",
  "wolMac",
  "wolBroadcast",
];

export function isAdvancedServerField(field: string): boolean {
  return (ADVANCED_SERVER_FORM_FIELDS as readonly string[]).includes(field);
}

/**
 * The first field with an error, in display order. Unknown error keys (not
 * in {@link SERVER_FORM_FIELD_ORDER}) are returned only when no known field
 * has an error. Returns null when there are no errors.
 */
export function firstInvalidServerField(errors: ServerFormErrors): string | null {
  for (const field of SERVER_FORM_FIELD_ORDER) {
    if (errors[field]) return field;
  }
  for (const key of Object.keys(errors)) {
    if (errors[key]) return key;
  }
  return null;
}

/**
 * Which errors to show: a field's error is visible once the field is
 * touched (blurred) or after a submit/test attempt (`attempted`).
 */
export function visibleServerFieldErrors(
  errors: ServerFormErrors,
  touched: ReadonlySet<string> | Record<string, boolean | undefined>,
  attempted: boolean,
): ServerFormErrors {
  if (attempted) return { ...errors };
  const visible: ServerFormErrors = {};
  for (const [field, message] of Object.entries(errors)) {
    const isTouched =
      touched instanceof Set
        ? touched.has(field)
        : Boolean((touched as Record<string, boolean | undefined>)[field]);
    if (isTouched && message) visible[field] = message;
  }
  return visible;
}

/**
 * Inline precedence help for the Proxy field, mirroring
 * `SshConnection.resolveSocket` in the main process: a jump server takes
 * precedence over a SOCKS5 proxy; only when no jump server is set does the
 * proxy apply. On a network/timeout failure of the primary target the
 * failover target is tried once — its own jump server (if set) takes
 * precedence there too, otherwise this server's proxy still applies.
 */
export function serverProxyHelpText(state: ServerFormState): string {
  const hasJump = Boolean(state.jumpServerId.trim());
  const hasProxy = Boolean(state.proxyId.trim());
  let text: string;
  if (hasJump && hasProxy) {
    text =
      "Both a jump server and a proxy are set: the jump server will be used and the proxy will not apply to this hop — a jump server takes precedence over a proxy.";
  } else if (hasProxy) {
    text =
      "Connections route through this SOCKS5 proxy. A jump server, if set, takes precedence over the proxy.";
  } else if (hasJump) {
    text = "A jump server takes precedence over a proxy when both are set.";
  } else {
    text =
      "Optional SOCKS5 proxy profile. A jump server takes precedence over a proxy when both are set.";
  }
  if (state.failoverHost.trim()) {
    text +=
      " If the primary target fails, the failover is tried once; its jump server (if set) takes precedence, otherwise this proxy still applies.";
  }
  return text;
}

/**
 * Validate and build the ServerInput for create/update/test calls.
 * `input` is null when there are any field errors.
 */
export function buildServerInput(
  state: ServerFormState,
  context: ServerFormContext = {},
): BuildServerInputResult {
  const errors = validateServerForm(state, context);
  const options = toUpdateOptions(state, context);
  if (Object.keys(errors).length > 0) {
    return { input: null, errors, options };
  }
  return { input: toServerInput(state), errors, options };
}
