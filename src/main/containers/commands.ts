import { MeridianError } from "../../shared/ipc";
import type {
  ContainerAction,
  ContainerRunSpec,
  ContainerRuntime,
} from "../../shared/types";
import { shellQuote } from "../services/keys";

/* -------------------------------------------------------------------------- */
/* Containers (T6a) — command layer                                            */
/*                                                                             */
/* Pure validation + remote-command construction. The runtime binary comes    */
/* only from the ContainerRuntime enum; EVERY other argument is passed        */
/* through shellQuote — no exceptions, including validated values. Caller     */
/* input is never interpolated into a command unquoted.                        */
/* -------------------------------------------------------------------------- */

const CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const COMPOSE_PROJECT_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LABEL_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const VOLUME_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

const MAX_PORTS = 50;
const MAX_ENV = 100;
const MAX_MOUNTS = 50;
const MAX_LABELS = 100;

function validation(message: string): MeridianError {
  return new MeridianError("VALIDATION", message);
}

/** Reject NUL and newline characters in any caller-supplied value. */
export function assertNoNulOrNewline(value: string, label: string): void {
  if (typeof value !== "string") {
    throw validation(`${label} must be a string`);
  }
  if (/[\0\r\n]/.test(value)) {
    throw validation(`${label} must not contain NUL or newline characters`);
  }
}

/** The binary name comes only from the enum — never from caller input. */
export function runtimeBinary(runtime: ContainerRuntime): string {
  if (runtime !== "docker" && runtime !== "podman") {
    throw validation(`Unsupported container runtime '${String(runtime)}'`);
  }
  return runtime;
}

export function validateContainerIdOrName(
  value: string,
  label = "Container id",
): string {
  assertNoNulOrNewline(value, label);
  if (!CONTAINER_RE.test(value)) {
    throw validation(
      `${label} '${value}' is invalid (expected [a-zA-Z0-9][a-zA-Z0-9_.-]{0,127})`,
    );
  }
  return value;
}

/** One lowercase repository path component: alphanumerics joined by single
 *  `.`/`_`/`__` separators or runs of `-` (so `..`, leading/trailing
 *  separators and uppercase are all rejected). */
const IMAGE_COMPONENT_RE = /^[a-z0-9]+(?:(?:\.|_|__|-+)[a-z0-9]+)*$/;
const IMAGE_TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const IMAGE_DIGEST_RE = /^[A-Za-z][A-Za-z0-9]*:[A-Fa-f0-9]{32,}$/;
const HOST_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;

function isValidRegistryHost(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) return false;
  return host.split(".").every((label) => HOST_LABEL_RE.test(label));
}

/**
 * Grammar for a Docker/OCI image reference:
 *   `[registry[:port]/]repository[/component…][:tag][@algo:hexdigest]`
 * A `:` followed by digits and then `/` is a registry port; the tag is
 * only the `:` after the last `/` segment. The registry is present only
 * when the first segment contains `.` or `:` or is exactly `localhost`.
 * Repository components are lowercase (uppercase is invalid there).
 */
export function validateImageReference(
  value: string,
  label = "Image reference",
): string {
  assertNoNulOrNewline(value, label);
  if (value.length === 0 || value.length > 255) {
    throw validation(`${label} must be between 1 and 255 characters`);
  }
  if (value.startsWith("-")) {
    throw validation(`${label} must not start with '-'`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._\-/:@]*$/.test(value)) {
    throw validation(`${label} '${value}' contains invalid characters`);
  }
  if (
    value.includes("//") ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.endsWith(":") ||
    value.endsWith("@")
  ) {
    throw validation(`${label} '${value}' is malformed`);
  }
  const original = value;
  // Digest (`@<algo>:<hex>`) when present: exactly one `@`, validated, then
  // stripped for the name/tag checks (the original reference is returned).
  let rest = value;
  const at = rest.indexOf("@");
  if (at !== -1) {
    if (rest.indexOf("@", at + 1) !== -1) {
      throw validation(`${label} '${value}' has an invalid digest`);
    }
    const digest = rest.slice(at + 1);
    if (!IMAGE_DIGEST_RE.test(digest)) {
      throw validation(`${label} '${value}' has an invalid digest`);
    }
    rest = rest.slice(0, at);
    if (rest.length === 0) {
      throw validation(`${label} '${value}' is malformed`);
    }
  }
  // Tag: only a ':' in the last path segment introduces one, and there may
  // be at most one ':' in that segment.
  const lastSlash = rest.lastIndexOf("/");
  const lastColon = rest.lastIndexOf(":");
  let namePart = rest;
  if (lastColon > lastSlash) {
    const tag = rest.slice(lastColon + 1);
    if (!IMAGE_TAG_RE.test(tag)) {
      throw validation(`${label} '${value}' has an invalid tag`);
    }
    namePart = rest.slice(0, lastColon);
    if (namePart.length === 0 || namePart.endsWith("/")) {
      throw validation(`${label} '${value}' is malformed`);
    }
  }
  const segments = namePart.split("/");
  if (segments.some((segment) => segment.length === 0)) {
    throw validation(`${label} '${value}' is malformed`);
  }
  // Registry (first segment) when it looks like a host: contains '.' or
  // ':' or is exactly 'localhost'. A ':' there must be a numeric port
  // followed by '/' (which is exactly this segment position).
  let pathSegments = segments;
  if (segments.length > 1) {
    const first = segments[0]!;
    if (first.includes(".") || first.includes(":") || first === "localhost") {
      const colon = first.indexOf(":");
      let host = first;
      if (colon !== -1) {
        if (first.indexOf(":", colon + 1) !== -1) {
          throw validation(`${label} '${value}' has an invalid registry port`);
        }
        const portText = first.slice(colon + 1);
        host = first.slice(0, colon);
        if (
          !/^\d{1,5}$/.test(portText) ||
          Number(portText) < 1 ||
          Number(portText) > 65535
        ) {
          throw validation(`${label} '${value}' has an invalid registry port`);
        }
      }
      if (!isValidRegistryHost(host)) {
        throw validation(`${label} '${value}' has an invalid registry host`);
      }
      pathSegments = segments.slice(1);
    }
  }
  if (pathSegments.length === 0) {
    throw validation(`${label} '${value}' is malformed`);
  }
  for (const segment of pathSegments) {
    if (segment.includes(":")) {
      throw validation(`${label} '${value}' is malformed`);
    }
    if (!IMAGE_COMPONENT_RE.test(segment)) {
      throw validation(
        `${label} '${value}' has an invalid repository path (lowercase alphanumerics separated by '.', '_' or '-')`,
      );
    }
  }
  return original;
}

export function validateComposeProject(value: string): string {
  assertNoNulOrNewline(value, "Compose project");
  if (!COMPOSE_PROJECT_RE.test(value)) {
    throw validation(
      `Compose project '${value}' is invalid (expected ^[a-z0-9][a-z0-9_-]{0,62}$)`,
    );
  }
  return value;
}

function parsePortNumber(text: string, whole: string): number {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw validation(`Port mapping '${whole}' has an out-of-range port`);
  }
  return n;
}

export function validatePortMapping(value: string): string {
  assertNoNulOrNewline(value, "Port mapping");
  if (value.startsWith("-") || value.length === 0 || value.length > 255) {
    throw validation(`Port mapping '${value}' is invalid`);
  }
  const m = /^(?:([A-Za-z0-9.-]+):)?(\d+):(\d+)(?:\/(tcp|udp))?$/.exec(value);
  if (!m) {
    throw validation(
      `Port mapping '${value}' is invalid (expected [ip:]hostPort:containerPort[/tcp|udp])`,
    );
  }
  parsePortNumber(m[2]!, value);
  parsePortNumber(m[3]!, value);
  const ip = m[1];
  if (ip !== undefined) {
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
      if (!ip.split(".").every((octet) => Number(octet) <= 255)) {
        throw validation(`Port mapping '${value}' has an invalid IP address`);
      }
    } else if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(ip) || ip.includes("..")) {
      throw validation(`Port mapping '${value}' has an invalid IP/host`);
    }
  }
  return value;
}

export function validateEnvEntry(value: string): string {
  assertNoNulOrNewline(value, "Environment entry");
  const eq = value.indexOf("=");
  if (eq === -1) {
    throw validation(`Environment entry '${value}' is invalid (expected KEY=VALUE)`);
  }
  const key = value.slice(0, eq);
  if (!ENV_KEY_RE.test(key)) {
    throw validation(`Environment entry '${value}' has an invalid key`);
  }
  return value;
}

export function validateMount(value: string): string {
  assertNoNulOrNewline(value, "Mount");
  if (value.startsWith("-") || value.length === 0) {
    throw validation(`Mount '${value}' is invalid`);
  }
  const parts = value.split(":");
  if (parts.length !== 2 && parts.length !== 3) {
    throw validation(`Mount '${value}' is invalid (expected source:target[:ro|rw])`);
  }
  const [source, target, mode] = parts as [string, string, string?];
  if (!target.startsWith("/")) {
    throw validation(`Mount '${value}' target must be an absolute path`);
  }
  if (mode !== undefined && mode !== "ro" && mode !== "rw") {
    throw validation(`Mount '${value}' mode must be 'ro' or 'rw'`);
  }
  if (source.startsWith("/")) {
    // Absolute path source. Reject a bare "/" source (would shadow the FS).
    if (source === "/") {
      throw validation(`Mount '${value}' source must not be '/'`);
    }
  } else if (!VOLUME_NAME_RE.test(source)) {
    throw validation(
      `Mount '${value}' source must be an absolute path or a volume name`,
    );
  }
  return value;
}

export function validateLabel(value: string): string {
  assertNoNulOrNewline(value, "Label");
  const eq = value.indexOf("=");
  if (eq === -1) {
    throw validation(`Label '${value}' is invalid (expected key=value)`);
  }
  if (!LABEL_KEY_RE.test(value.slice(0, eq))) {
    throw validation(`Label '${value}' has an invalid key`);
  }
  return value;
}

export function validateNetworkName(value: string): string {
  assertNoNulOrNewline(value, "Network");
  if (!CONTAINER_RE.test(value)) {
    throw validation(`Network '${value}' is invalid`);
  }
  return value;
}

export function validateRestartPolicy(value: string): string {
  if (
    value !== "no" &&
    value !== "always" &&
    value !== "unless-stopped" &&
    value !== "on-failure"
  ) {
    throw validation(`Restart policy '${value}' is invalid`);
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Shell-like tokenizer for the container `command` string                     */
/* -------------------------------------------------------------------------- */

/**
 * Tokenise a command string the way a POSIX shell would for quoting
 * purposes: whitespace separates tokens, single quotes are literal, double
 * quotes allow backslash escapes, and a backslash outside quotes escapes
 * the next character. No expansion of any kind is performed (`$`, backticks
 * and friends are ordinary characters). Throws VALIDATION on an
 * unterminated quote.
 */
export function tokenizeCommand(command: string): string[] {
  if (typeof command !== "string") {
    throw validation("Command must be a string");
  }
  if (command.includes("\0")) {
    throw validation("Command must not contain NUL");
  }
  const tokens: string[] = [];
  let current = "";
  let hasCurrent = false;
  let i = 0;
  const push = (): void => {
    if (hasCurrent) {
      tokens.push(current);
      current = "";
      hasCurrent = false;
    }
  };
  while (i < command.length) {
    const ch = command[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      push();
      i += 1;
      continue;
    }
    if (ch === "'") {
      hasCurrent = true;
      i += 1;
      let closed = false;
      while (i < command.length) {
        const c = command[i]!;
        if (c === "'") {
          closed = true;
          i += 1;
          break;
        }
        current += c;
        i += 1;
      }
      if (!closed) throw validation("Command has an unterminated single quote");
      continue;
    }
    if (ch === '"') {
      hasCurrent = true;
      i += 1;
      let closed = false;
      while (i < command.length) {
        const c = command[i]!;
        if (c === '"') {
          closed = true;
          i += 1;
          break;
        }
        if (c === "\\" && i + 1 < command.length) {
          const next = command[i + 1]!;
          // Inside double quotes a backslash escapes ", \, $ and ` (POSIX);
          // before any other character it stays literal. We keep it simple
          // and predictable: backslash escapes the next character.
          current += next;
          i += 2;
          continue;
        }
        current += c;
        i += 1;
      }
      if (!closed) throw validation("Command has an unterminated double quote");
      continue;
    }
    if (ch === "\\") {
      hasCurrent = true;
      if (i + 1 >= command.length) {
        throw validation("Command ends with a lone backslash");
      }
      current += command[i + 1]!;
      i += 2;
      continue;
    }
    hasCurrent = true;
    current += ch;
    i += 1;
  }
  push();
  return tokens;
}

/* -------------------------------------------------------------------------- */
/* Run-spec validation                                                         */
/* -------------------------------------------------------------------------- */

function validateStringArray(
  values: unknown,
  max: number,
  validate: (v: string) => string,
  label: string,
): string[] {
  if (!Array.isArray(values)) {
    throw validation(`${label} must be an array`);
  }
  if (values.length > max) {
    throw validation(`${label} must contain at most ${max} entries`);
  }
  return values.map((v) => {
    if (typeof v !== "string") throw validation(`${label} entries must be strings`);
    return validate(v);
  });
}

/**
 * Validate a full run spec. Returns a normalised copy (arrays default to
 * empty when absent at runtime, even though the TS type requires them).
 */
export function validateRunSpec(spec: ContainerRunSpec): Required<
  Omit<ContainerRunSpec, "name" | "command" | "restartPolicy" | "network">
> & {
  name?: string;
  command?: string;
  restartPolicy?: ContainerRunSpec["restartPolicy"];
  network?: string;
} {
  if (typeof spec !== "object" || spec === null) {
    throw validation("Container spec must be an object");
  }
  const name =
    spec.name !== undefined
      ? validateContainerIdOrName(spec.name, "Container name")
      : undefined;
  if (typeof spec.image !== "string") {
    throw validation("Image must be a string");
  }
  const image = validateImageReference(spec.image);
  let command: string | undefined;
  if (spec.command !== undefined) {
    if (typeof spec.command !== "string") throw validation("Command must be a string");
    assertNoNulOrNewline(spec.command, "Command");
    // Tokenise now so malformed quoting fails before any remote call.
    tokenizeCommand(spec.command);
    command = spec.command;
  }
  const ports = validateStringArray(
    spec.ports ?? [],
    MAX_PORTS,
    validatePortMapping,
    "Ports",
  );
  const env = validateStringArray(spec.env ?? [], MAX_ENV, validateEnvEntry, "Env");
  const mounts = validateStringArray(
    spec.mounts ?? [],
    MAX_MOUNTS,
    validateMount,
    "Mounts",
  );
  const labels = validateStringArray(
    spec.labels ?? [],
    MAX_LABELS,
    validateLabel,
    "Labels",
  );
  const restartPolicy =
    spec.restartPolicy !== undefined
      ? (validateRestartPolicy(spec.restartPolicy) as ContainerRunSpec["restartPolicy"])
      : undefined;
  const network =
    spec.network !== undefined ? validateNetworkName(spec.network) : undefined;
  return {
    ...(name !== undefined ? { name } : {}),
    image,
    ...(command !== undefined ? { command } : {}),
    ports,
    env,
    mounts,
    labels,
    ...(restartPolicy !== undefined ? { restartPolicy } : {}),
    ...(network !== undefined ? { network } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* Command builders                                                            */
/*                                                                             */
/* Every value derived from caller input passes through shellQuote. `--` is   */
/* placed before positional arguments where the CLI supports it.               */
/* -------------------------------------------------------------------------- */

const q = shellQuote;

export function buildVersionCommand(runtime: ContainerRuntime): string {
  return `${runtimeBinary(runtime)} version --format ${q("{{json .}}")}`;
}

export function buildInfoCommand(runtime: ContainerRuntime): string {
  return `${runtimeBinary(runtime)} info --format ${q("{{json .}}")}`;
}

export function buildListContainersCommand(runtime: ContainerRuntime): string {
  const bin = runtimeBinary(runtime);
  if (runtime === "podman") {
    return `${bin} ps -a --format ${q("json")}`;
  }
  return `${bin} ps -a --no-trunc --format ${q("{{json .}}")}`;
}

const ACTION_COMMANDS: Record<ContainerAction, string> = {
  start: "start",
  stop: "stop",
  restart: "restart",
  pause: "pause",
  unpause: "unpause",
  kill: "kill",
  remove: "rm",
};

export const CONTAINER_ACTIONS = Object.keys(ACTION_COMMANDS) as ContainerAction[];

export function validateContainerAction(value: string): ContainerAction {
  if (!CONTAINER_ACTIONS.includes(value as ContainerAction)) {
    throw validation(`Container action '${value}' is invalid`);
  }
  return value as ContainerAction;
}

export function buildActionCommand(
  runtime: ContainerRuntime,
  containerId: string,
  action: ContainerAction,
  options: { force?: boolean; removeVolumes?: boolean } = {},
): string {
  const bin = runtimeBinary(runtime);
  const id = validateContainerIdOrName(containerId);
  validateContainerAction(action);
  const verb = ACTION_COMMANDS[action];
  const flags: string[] = [];
  if (action === "remove") {
    if (options.force) flags.push("-f");
    if (options.removeVolumes) flags.push("-v");
  }
  const flagText = flags.length > 0 ? ` ${flags.join(" ")}` : "";
  return `${bin} ${verb}${flagText} -- ${q(id)}`;
}

export function buildInspectCommand(
  runtime: ContainerRuntime,
  containerId: string,
): string {
  const bin = runtimeBinary(runtime);
  const id = validateContainerIdOrName(containerId);
  return `${bin} inspect -- ${q(id)}`;
}

export interface LogsCommandOptions {
  tail?: number;
  timestamps?: boolean;
  follow?: boolean;
}

/** Clamp/validate a `--tail` value: default 500, max 5000. */
export function normalizeTail(tail: number | undefined): number {
  if (tail === undefined) return 500;
  if (!Number.isInteger(tail) || tail < 0) {
    throw validation("Log tail must be a non-negative integer");
  }
  return Math.min(tail, 5000);
}

export function buildLogsCommand(
  runtime: ContainerRuntime,
  containerId: string,
  options: LogsCommandOptions = {},
): string {
  const bin = runtimeBinary(runtime);
  const id = validateContainerIdOrName(containerId);
  const tail = normalizeTail(options.tail);
  const parts = [`${bin} logs`, `--tail ${q(String(tail))}`];
  if (options.timestamps) parts.push("--timestamps");
  if (options.follow) parts.push("-f");
  // Merge stderr into stdout at the remote shell so one-shot logs keep
  // arrival order and streaming logs surface CLI errors as log output.
  return `${parts.join(" ")} -- ${q(id)} 2>&1`;
}

export function buildStatsCommand(runtime: ContainerRuntime): string {
  const bin = runtimeBinary(runtime);
  return `${bin} stats --no-stream --format ${q("{{json .}}")}`;
}

export function buildImagesCommand(runtime: ContainerRuntime): string {
  const bin = runtimeBinary(runtime);
  if (runtime === "podman") {
    return `${bin} images --format ${q("json")}`;
  }
  return `${bin} images --format ${q("{{json .}}")}`;
}

export function buildPullCommand(runtime: ContainerRuntime, reference: string): string {
  const bin = runtimeBinary(runtime);
  const ref = validateImageReference(reference);
  return `${bin} pull -- ${q(ref)}`;
}

export function buildRemoveImageCommand(
  runtime: ContainerRuntime,
  imageId: string,
  force = false,
): string {
  const bin = runtimeBinary(runtime);
  const ref = validateImageReference(imageId, "Image id");
  return `${bin} rmi${force ? " -f" : ""} -- ${q(ref)}`;
}

export function buildVolumesCommand(runtime: ContainerRuntime): string {
  const bin = runtimeBinary(runtime);
  if (runtime === "podman") {
    return `${bin} volume ls --format ${q("json")}`;
  }
  return `${bin} volume ls --format ${q("{{json .}}")}`;
}

export function buildNetworksCommand(runtime: ContainerRuntime): string {
  const bin = runtimeBinary(runtime);
  if (runtime === "podman") {
    return `${bin} network ls --format ${q("json")}`;
  }
  return `${bin} network ls --format ${q("{{json .}}")}`;
}

export function buildSystemDfCommand(runtime: ContainerRuntime): string {
  const bin = runtimeBinary(runtime);
  return `${bin} system df --format ${q("{{json .}}")}`;
}

export function buildComposeLsCommand(runtime: ContainerRuntime): string {
  const bin = runtimeBinary(runtime);
  return `${bin} compose ls --all --format ${q("json")}`;
}

export type ComposeAction = "up" | "down" | "restart" | "stop";

export function validateComposeAction(value: string): ComposeAction {
  if (value !== "up" && value !== "down" && value !== "restart" && value !== "stop") {
    throw validation(`Compose action '${value}' is invalid`);
  }
  return value;
}

/** Absolute only: a relative path would resolve against the login folder and
 *  `-` would make Compose read standard input. */
function validateComposeFile(path: string): string {
  assertNoNulOrNewline(path, "Compose config file");
  if (!path.startsWith("/")) {
    throw validation(`Compose config file '${path}' must be an absolute path`);
  }
  return path;
}

/** Exits 0 when the path is a file the login user can read, 1 when not. */
export function buildComposeFileCheckCommand(path: string): string {
  const file = q(validateComposeFile(path));
  return `test -f ${file} && test -r ${file}`;
}

/** `configFiles` is required for `up` and ignored by the other actions, which
 *  find the project's containers by name. */
export function buildComposeActionCommand(
  runtime: ContainerRuntime,
  project: string,
  action: ComposeAction,
  configFiles: readonly string[] = [],
): string {
  const bin = runtimeBinary(runtime);
  const proj = validateComposeProject(project);
  validateComposeAction(action);
  if (action !== "up") return `${bin} compose -p ${q(proj)} ${action}`;
  if (configFiles.length === 0) {
    throw validation("Compose up needs at least one config file");
  }
  const files = configFiles.map((path) => `-f ${q(validateComposeFile(path))}`);
  return `${bin} compose -p ${q(proj)} ${files.join(" ")} up -d`;
}

export function buildRunCommand(
  runtime: ContainerRuntime,
  spec: ContainerRunSpec,
): string {
  const bin = runtimeBinary(runtime);
  const valid = validateRunSpec(spec);
  const parts: string[] = [`${bin} run`, "-d"];
  if (valid.name !== undefined) parts.push("--name", q(valid.name));
  if (valid.network !== undefined) parts.push("--network", q(valid.network));
  if (valid.restartPolicy !== undefined) {
    parts.push("--restart", q(valid.restartPolicy));
  }
  for (const port of valid.ports) parts.push("-p", q(port));
  for (const entry of valid.env) parts.push("-e", q(entry));
  for (const mount of valid.mounts) parts.push("-v", q(mount));
  for (const label of valid.labels) parts.push("--label", q(label));
  parts.push(q(valid.image));
  if (valid.command !== undefined) {
    for (const token of tokenizeCommand(valid.command)) {
      parts.push(q(token));
    }
  }
  return parts.join(" ");
}
