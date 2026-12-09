import type {
  ContainerAction,
  ContainerRunSpec,
  ContainerStats,
  ContainerTemplate,
  ContainerUnavailableReason,
  DockerContainer,
  DockerPort,
} from "@shared/types";
import { imageReferenceSchema, type ContainerTemplateInput } from "@shared/schemas";

/** Badge tones (mirrors components/ui/Badge without importing a .tsx here). */
export type BadgeTone =
  "neutral" | "mint" | "amber" | "red" | "blue" | "violet" | "accent";

/* -------------------------------------------------------------------------- */
/* Pure helpers for the containers workbench. Validation mirrors the         */
/* authoritative grammar in src/main/containers/commands.ts.                   */
/* -------------------------------------------------------------------------- */

export const MAX_LOG_LINES = 5000;

const CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LABEL_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const VOLUME_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

export const MAX_PORTS = 50;
export const MAX_ENV = 100;
export const MAX_MOUNTS = 50;
export const MAX_LABELS = 100;

/* -------------------------------------------------------------------------- */
/* State presentation                                                          */
/* -------------------------------------------------------------------------- */

export type ContainerState = DockerContainer["state"];

export function stateLabel(state: ContainerState): string {
  switch (state) {
    case "running":
      return "Running";
    case "exited":
      return "Exited";
    case "paused":
      return "Paused";
    case "created":
      return "Created";
    case "restarting":
      return "Restarting";
    case "dead":
      return "Dead";
  }
}

export function stateTone(state: ContainerState): BadgeTone {
  switch (state) {
    case "running":
      return "mint";
    case "paused":
      return "amber";
    case "restarting":
      return "amber";
    case "dead":
      return "red";
    case "created":
      return "blue";
    case "exited":
      return "neutral";
  }
}

/** Actions valid for a container in the given state. */
export function validActionsForState(state: ContainerState): ContainerAction[] {
  switch (state) {
    case "running":
      return ["stop", "restart", "pause", "kill", "remove"];
    case "paused":
      return ["unpause", "kill", "remove"];
    case "restarting":
      return ["stop", "kill", "remove"];
    case "exited":
      return ["start", "restart", "remove"];
    case "created":
      return ["start", "remove"];
    case "dead":
      return ["remove"];
  }
}

export function actionLabel(action: ContainerAction): string {
  switch (action) {
    case "start":
      return "Start";
    case "stop":
      return "Stop";
    case "restart":
      return "Restart";
    case "pause":
      return "Pause";
    case "unpause":
      return "Unpause";
    case "kill":
      return "Kill";
    case "remove":
      return "Remove";
  }
}

/** Actions that must be confirmed before running. */
export function requiresConfirm(action: ContainerAction): boolean {
  return action === "stop" || action === "kill" || action === "remove";
}

/* -------------------------------------------------------------------------- */
/* Filtering / sorting / formatting                                            */
/* -------------------------------------------------------------------------- */

export interface ContainerFilter {
  query: string;
  state: string; // "all" or a ContainerState
}

export function filterContainers(
  containers: DockerContainer[],
  filter: ContainerFilter,
): DockerContainer[] {
  const q = filter.query.trim().toLowerCase();
  return containers.filter((c) => {
    if (filter.state !== "all" && c.state !== filter.state) return false;
    if (!q) return true;
    return (
      c.name.toLowerCase().includes(q) ||
      c.image.toLowerCase().includes(q) ||
      c.id.toLowerCase().includes(q) ||
      c.status.toLowerCase().includes(q)
    );
  });
}

const STATE_RANK: Record<ContainerState, number> = {
  running: 0,
  paused: 1,
  restarting: 2,
  created: 3,
  exited: 4,
  dead: 5,
};

/** Running first, then by name. */
export function sortContainers(containers: DockerContainer[]): DockerContainer[] {
  return [...containers].sort((a, b) => {
    const byState = (STATE_RANK[a.state] ?? 9) - (STATE_RANK[b.state] ?? 9);
    if (byState !== 0) return byState;
    return a.name.localeCompare(b.name);
  });
}

export function countRunning(containers: DockerContainer[]): number {
  return containers.filter((c) => c.state === "running").length;
}

/** `0.0.0.0:8080→80/tcp` style; DockerPort has no bind IP, so host port leads. */
export function formatPort(port: DockerPort): string {
  const proto = port.type ? `/${port.type}` : "";
  if (port.publicPort !== undefined) {
    return `${port.publicPort}->${port.privatePort}${proto}`;
  }
  return `${port.privatePort}${proto}`;
}

export function formatPorts(ports: DockerPort[]): string {
  if (ports.length === 0) return "—";
  return ports.map(formatPort).join(", ");
}

/** Merge a one-shot stats sample into the container list (returns new rows). */
export function mergeStats(
  containers: DockerContainer[],
  stats: ContainerStats[],
): DockerContainer[] {
  if (stats.length === 0) return containers;
  const byId = new Map<string, ContainerStats>();
  const byName = new Map<string, ContainerStats>();
  for (const s of stats) {
    byId.set(s.id, s);
    byName.set(s.name, s);
  }
  return containers.map((c) => {
    const found =
      byId.get(c.id) ??
      stats.find((s) => s.id.startsWith(c.id) || c.id.startsWith(s.id)) ??
      byName.get(c.name);
    if (!found) return c;
    return {
      ...c,
      cpuPercent: found.cpuPercent,
      memoryUsed: found.memoryUsed,
      memoryLimit: found.memoryLimit,
    };
  });
}

export function findStats(
  stats: ContainerStats[],
  container: DockerContainer,
): ContainerStats | undefined {
  return (
    stats.find((s) => s.id === container.id) ??
    stats.find((s) => s.id.startsWith(container.id) || container.id.startsWith(s.id)) ??
    stats.find((s) => s.name === container.name)
  );
}

/* -------------------------------------------------------------------------- */
/* Log buffer                                                                  */
/* -------------------------------------------------------------------------- */

export interface LogBuffer {
  lines: string[];
  /** Trailing partial line (no newline seen yet). */
  partial: string;
}

export function emptyLogBuffer(): LogBuffer {
  return { lines: [], partial: "" };
}

/**
 * Append a chunk, handling partial lines across chunks and capping the
 * buffer to the last `cap` complete lines.
 */
export function appendToLogBuffer(
  buffer: LogBuffer,
  chunk: string,
  cap: number = MAX_LOG_LINES,
): LogBuffer {
  const combined = buffer.partial + chunk;
  if (combined.length === 0) return buffer;
  const endsWithNewline = combined.endsWith("\n");
  const parts = combined.split("\n");
  let complete: string[];
  let partial: string;
  if (endsWithNewline) {
    complete = parts.slice(0, -1);
    partial = "";
  } else {
    complete = parts.slice(0, -1);
    partial = parts[parts.length - 1] ?? "";
  }
  const cleaned = complete.map((l) => l.replace(/\r$/, ""));
  const lines = [...buffer.lines, ...cleaned];
  return {
    lines: lines.length > cap ? lines.slice(lines.length - cap) : lines,
    partial,
  };
}

/** Split one-shot log text into a capped buffer. */
export function logTextToBuffer(text: string, cap: number = MAX_LOG_LINES): LogBuffer {
  return appendToLogBuffer(emptyLogBuffer(), text, cap);
}

export function filterLogLines(lines: string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return lines;
  return lines.filter((l) => l.toLowerCase().includes(q));
}

/** Display form of a line: ANSI escapes stripped, trailing CR removed. */
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI_RE = new RegExp(
  `${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^${BEL}]*${BEL}|${ESC}[@-_]`,
  "g",
);

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

/* -------------------------------------------------------------------------- */
/* Validation (mirrors src/main/containers/commands.ts)                        */
/* -------------------------------------------------------------------------- */

function noBadChars(v: string): boolean {
  return !/[\0\r\n]/.test(v);
}

export function validateContainerName(value: string): string | null {
  if (!noBadChars(value)) return "Name must not contain NUL or newline characters";
  if (!CONTAINER_RE.test(value)) {
    return "Name must match [a-zA-Z0-9][a-zA-Z0-9_.-]{0,127} (letters, digits, -, _, .; must not start with - or _)";
  }
  return null;
}

export function validateImageReference(value: string): string | null {
  if (!noBadChars(value))
    return "Image reference must not contain NUL or newline characters";
  if (value.length === 0 || value.length > 255) {
    return "Image reference must be between 1 and 255 characters";
  }
  if (value.startsWith("-")) return "Image reference must not start with '-'";
  // Same grammar the main process enforces, so the form never accepts a
  // reference the backend rejects (or the reverse).
  if (!imageReferenceSchema.safeParse(value).success) {
    return "Image reference is not valid. Expected [registry[:port]/]name[:tag] or name@digest, with a lowercase name";
  }
  return null;
}

export function validatePortMapping(value: string): string | null {
  if (!noBadChars(value))
    return "Port mapping must not contain NUL or newline characters";
  if (value.startsWith("-") || value.length === 0 || value.length > 255) {
    return "Port mapping is invalid";
  }
  const m = /^(?:([A-Za-z0-9.-]+):)?(\d+):(\d+)(?:\/(tcp|udp))?$/.exec(value);
  if (!m) {
    return "Port mapping is invalid (expected [ip:]hostPort:containerPort[/tcp|udp], e.g. 8080:80)";
  }
  const inRange = (s: string): boolean => {
    const n = Number(s);
    return Number.isInteger(n) && n >= 1 && n <= 65535;
  };
  if (!inRange(m[2]!) || !inRange(m[3]!)) {
    return "Port mapping has an out-of-range port (1–65535)";
  }
  const ip = m[1];
  if (ip !== undefined) {
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) {
      if (!ip.split(".").every((o) => Number(o) <= 255)) {
        return "Port mapping has an invalid IP address";
      }
    } else if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(ip) || ip.includes("..")) {
      return "Port mapping has an invalid IP/host";
    }
  }
  return null;
}

export function validateEnvEntry(value: string): string | null {
  if (!noBadChars(value))
    return "Environment entry must not contain NUL or newline characters";
  const eq = value.indexOf("=");
  if (eq === -1) return "Environment entry is invalid (expected KEY=VALUE)";
  if (!ENV_KEY_RE.test(value.slice(0, eq))) {
    return "Environment entry has an invalid key (expected [A-Za-z_][A-Za-z0-9_]*)";
  }
  return null;
}

export function validateMount(value: string): string | null {
  if (!noBadChars(value)) return "Mount must not contain NUL or newline characters";
  if (value.startsWith("-") || value.length === 0) return "Mount is invalid";
  const parts = value.split(":");
  if (parts.length !== 2 && parts.length !== 3) {
    return "Mount is invalid (expected source:target[:ro|rw])";
  }
  const [source, target, mode] = parts as [string, string, string?];
  if (!target.startsWith("/")) return "Mount target must be an absolute path";
  if (mode !== undefined && mode !== "ro" && mode !== "rw") {
    return "Mount mode must be 'ro' or 'rw'";
  }
  if (source.startsWith("/")) {
    if (source === "/") return "Mount source must not be '/'";
  } else if (!VOLUME_NAME_RE.test(source)) {
    return "Mount source must be an absolute path or a volume name";
  }
  return null;
}

export function validateLabel(value: string): string | null {
  if (!noBadChars(value)) return "Label must not contain NUL or newline characters";
  const eq = value.indexOf("=");
  if (eq === -1) return "Label is invalid (expected key=value)";
  if (!LABEL_KEY_RE.test(value.slice(0, eq))) return "Label has an invalid key";
  return null;
}

export function validateNetworkName(value: string): string | null {
  if (!noBadChars(value)) return "Network must not contain NUL or newline characters";
  if (!CONTAINER_RE.test(value)) return "Network name is invalid";
  return null;
}

/** Mirrors the backend tokenizer's quoting rules (unterminated quote check). */
export function validateCommand(value: string): string | null {
  if (value.includes("\0")) return "Command must not contain NUL";
  if (/[\r\n]/.test(value)) return "Command must not contain newlines";
  let i = 0;
  while (i < value.length) {
    const ch = value[i]!;
    if (ch === "'") {
      i += 1;
      let closed = false;
      while (i < value.length) {
        if (value[i] === "'") {
          closed = true;
          i += 1;
          break;
        }
        i += 1;
      }
      if (!closed) return "Command has an unterminated single quote";
      continue;
    }
    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < value.length) {
        const c = value[i]!;
        if (c === '"') {
          closed = true;
          i += 1;
          break;
        }
        if (c === "\\" && i + 1 < value.length) {
          i += 2;
          continue;
        }
        i += 1;
      }
      if (!closed) return "Command has an unterminated double quote";
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= value.length) return "Command ends with a lone backslash";
      i += 2;
      continue;
    }
    i += 1;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Run / template form                                                         */
/* -------------------------------------------------------------------------- */

export interface RunFormState {
  image: string;
  /** Container name (run) or template name (template mode). */
  name: string;
  command: string;
  ports: string[];
  env: string[];
  mounts: string[];
  labels: string[];
  restartPolicy: string; // "", "no", "always", "unless-stopped", "on-failure"
  network: string;
}

export function emptyRunForm(): RunFormState {
  return {
    image: "",
    name: "",
    command: "",
    ports: [""],
    env: [""],
    mounts: [""],
    labels: [""],
    restartPolicy: "no",
    network: "",
  };
}

export interface RunFormErrors {
  image?: string;
  name?: string;
  command?: string;
  network?: string;
  ports: Record<number, string>;
  env: Record<number, string>;
  mounts: Record<number, string>;
  labels: Record<number, string>;
  form?: string;
}

function cleanList(values: string[]): string[] {
  return values.map((v) => v.trim()).filter((v) => v.length > 0);
}

function validateList(
  values: string[],
  max: number,
  validate: (v: string) => string | null,
  label: string,
): { errors: Record<number, string>; form?: string } {
  const errors: Record<number, string> = {};
  const cleaned = values.map((v) => v.trim());
  const nonEmpty = cleaned.filter((v) => v.length > 0);
  let form: string | undefined;
  if (nonEmpty.length > max) form = `${label} must contain at most ${max} entries`;
  cleaned.forEach((v, i) => {
    if (v.length === 0) return;
    const err = validate(v);
    if (err) errors[i] = err;
  });
  return form ? { errors, form } : { errors };
}

/**
 * Validate a run form. `mode: "run"` — name is an optional container name.
 * `mode: "template"` — name is a required template name (1–120 chars).
 */
export function validateRunForm(
  form: RunFormState,
  mode: "run" | "template" = "run",
): RunFormErrors {
  const errors: RunFormErrors = { ports: {}, env: {}, mounts: {}, labels: {} };
  const image = form.image.trim();
  const imageError =
    image.length === 0 ? "Image is required" : validateImageReference(image);
  if (imageError) errors.image = imageError;
  if (mode === "run") {
    const name = form.name.trim();
    if (name.length > 0) {
      const nameError = validateContainerName(name);
      if (nameError) errors.name = nameError;
    }
  } else {
    const name = form.name.trim();
    if (name.length === 0) errors.name = "Template name is required";
    else if (name.length > 120)
      errors.name = "Template name must be at most 120 characters";
    else if (!noBadChars(name))
      errors.name = "Template name must not contain NUL or newline characters";
  }

  const command = form.command;
  if (command.trim().length > 0) {
    const err = validateCommand(command);
    if (err) errors.command = err;
  }
  const network = form.network.trim();
  if (network.length > 0) {
    const err = validateNetworkName(network);
    if (err) errors.network = err;
  }
  const ports = validateList(form.ports, MAX_PORTS, validatePortMapping, "Ports");
  const env = validateList(form.env, MAX_ENV, validateEnvEntry, "Env");
  const mounts = validateList(form.mounts, MAX_MOUNTS, validateMount, "Mounts");
  const labels = validateList(form.labels, MAX_LABELS, validateLabel, "Labels");
  errors.ports = ports.errors;
  errors.env = env.errors;
  errors.mounts = mounts.errors;
  errors.labels = labels.errors;
  const listForm = [ports.form, env.form, mounts.form, labels.form]
    .filter(Boolean)
    .join("; ");
  if (listForm) errors.form = listForm;
  return errors;
}

export function hasRunFormErrors(errors: RunFormErrors): boolean {
  return Boolean(
    errors.image ||
    errors.name ||
    errors.command ||
    errors.network ||
    errors.form ||
    Object.keys(errors.ports).length > 0 ||
    Object.keys(errors.env).length > 0 ||
    Object.keys(errors.mounts).length > 0 ||
    Object.keys(errors.labels).length > 0,
  );
}

export function formToRunSpec(form: RunFormState): ContainerRunSpec {
  const name = form.name.trim();
  const command = form.command.trim();
  const network = form.network.trim();
  const spec: ContainerRunSpec = {
    ...(name.length > 0 ? { name } : {}),
    image: form.image.trim(),
    ...(command.length > 0 ? { command: form.command } : {}),
    ports: cleanList(form.ports),
    env: cleanList(form.env),
    mounts: cleanList(form.mounts),
    labels: cleanList(form.labels),
    ...(form.restartPolicy && form.restartPolicy !== "no"
      ? {
          restartPolicy: form.restartPolicy as ContainerRunSpec["restartPolicy"],
        }
      : {}),
    ...(network.length > 0 ? { network } : {}),
  };
  return spec;
}

export function formToTemplateInput(
  form: RunFormState,
  serverIds: string[],
): ContainerTemplateInput {
  const command = form.command.trim();
  const network = form.network.trim();
  return {
    name: form.name.trim(),
    image: form.image.trim(),
    ...(command.length > 0 ? { command: form.command } : {}),
    ports: cleanList(form.ports),
    env: cleanList(form.env),
    mounts: cleanList(form.mounts),
    labels: cleanList(form.labels),
    serverIds: [...serverIds],
    ...(form.restartPolicy && form.restartPolicy !== "no"
      ? {
          restartPolicy: form.restartPolicy as ContainerTemplateInput["restartPolicy"],
        }
      : {}),
    ...(network.length > 0 ? { network } : {}),
  };
}

function withRow(values: string[]): string[] {
  return values.length > 0 ? [...values] : [""];
}

export function templateToForm(t: ContainerTemplate): RunFormState {
  return {
    image: t.image,
    name: t.name,
    command: t.command ?? "",
    ports: withRow(t.ports),
    env: withRow(t.env),
    mounts: withRow(t.mounts),
    labels: withRow(t.labels),
    restartPolicy: t.restartPolicy ?? "no",
    network: t.network ?? "",
  };
}

/* -------------------------------------------------------------------------- */
/* Unavailable states                                                          */
/* -------------------------------------------------------------------------- */

export interface UnavailableInfo {
  title: string;
  body: string;
}

export function unavailableInfo(
  reason: ContainerUnavailableReason,
  runtime: string,
  username?: string,
): UnavailableInfo {
  const rt = runtime.charAt(0).toUpperCase() + runtime.slice(1);
  switch (reason) {
    case "disabled":
      return {
        title: "Containers are disabled for this server",
        body: "Enable containers in this server's settings to manage its Docker/Podman runtime here.",
      };
    case "not-installed":
      return {
        title: `${rt} is not installed`,
        body: `Install ${runtime} on this server, then refresh. Meridian runs ${runtime} commands over SSH and does not install anything itself.`,
      };
    case "permission-denied":
      return {
        title: `No permission to use ${runtime}`,
        body: username
          ? `The SSH user '${username}' cannot access the ${runtime} socket. Add the user to the ${runtime} group (sudo usermod -aG ${runtime} ${username}), then sign out and back in on the server.`
          : `The SSH user cannot access the ${runtime} socket. Add the user to the ${runtime} group (sudo usermod -aG ${runtime} <user>), then sign out and back in on the server.`,
      };
    case "daemon-unavailable":
      return {
        title: `${rt} daemon is unavailable`,
        body: `Meridian reached the server but could not talk to the ${runtime} daemon. Check that the daemon is running (for example: systemctl status ${runtime}), then refresh.`,
      };
  }
}
