import { z } from "zod";
import type { ZodType } from "zod";
import { MeridianError } from "../../shared/ipc";
import type {
  ContainerOverview,
  Group,
  ServerProfile,
  ServerRuntimeSnapshot,
} from "../../shared/types";
import type { ToolSpec } from "./provider";

/* -------------------------------------------------------------------------- */
/* Assistant (T8a) — tools                                                     */
/*                                                                             */
/* Each tool has a zod input schema (the service validates model-supplied      */
/* input against it) and a hand-written JSON Schema for the wire. Tool         */
/* output is untrusted data: the service wraps it in delimiters, and every     */
/* result is capped before it is stored in the API history.                    */
/* -------------------------------------------------------------------------- */

export const TOOL_RESULT_MAX_BYTES = 64 * 1024;
export const READ_FILE_MAX_BYTES = 64 * 1024;
export const READ_FILE_DEFAULT_BYTES = 16 * 1024;
export const RUN_COMMAND_TIMEOUT_MS = 60_000;
export const RUN_COMMAND_MAX_BYTES = 64 * 1024;

const serverIdField = z.string().min(1).max(128);

export const listServersInputSchema = z.object({}).strict();
export const getServerMetricsInputSchema = z
  .object({ serverId: serverIdField })
  .strict();
export const listContainersInputSchema = z.object({ serverId: serverIdField }).strict();
export const readFileInputSchema = z
  .object({
    serverId: serverIdField,
    path: z.string().min(1).max(4096),
    maxBytes: z.number().int().min(1).max(READ_FILE_MAX_BYTES).optional(),
  })
  .strict();
export const runCommandInputSchema = z
  .object({
    serverId: serverIdField,
    command: z.string().min(1).max(100_000),
    reason: z.string().min(1).max(2000),
  })
  .strict();

export type ListServersInput = z.infer<typeof listServersInputSchema>;
export type GetServerMetricsInput = z.infer<typeof getServerMetricsInputSchema>;
export type ListContainersInput = z.infer<typeof listContainersInputSchema>;
export type ReadFileInput = z.infer<typeof readFileInputSchema>;
export type RunCommandInput = z.infer<typeof runCommandInputSchema>;

function objectSchema(
  properties: Record<string, unknown>,
  required: string[],
): Record<string, unknown> {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
}

const stringProp = (description: string): Record<string, unknown> => ({
  type: "string",
  description,
});

export interface AssistantToolDeps {
  /** Servers in the conversation scope (already filtered by the service). */
  listScopedServers(): ServerProfile[];
  groupName(id: string): string | undefined;
  getGroups(): Group[];
  getMetricsSnapshot(serverId: string): ServerRuntimeSnapshot | null;
  listContainers(serverId: string): Promise<ContainerOverview>;
  readText(
    serverId: string,
    path: string,
  ): Promise<{ content: string; size: number; modifiedAt: string; path: string }>;
  exec(
    serverId: string,
    command: string,
    options: { timeoutMs: number; maxBytes: number },
  ): Promise<{ stdout: string; stderr: string; code: number | null }>;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: ZodType<unknown>;
  jsonSchema: Record<string, unknown>;
  /** True when every call needs human approval before execution. */
  needsApproval: boolean;
  /** Extract the target server id from validated input, if the tool has one. */
  serverIdOf(input: unknown): string | undefined;
}

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "list_servers",
    description:
      "List the servers in scope for this conversation, with id, name, host, groups, tags and a health/status summary.",
    inputSchema: listServersInputSchema,
    jsonSchema: objectSchema({}, []),
    needsApproval: false,
    serverIdOf: () => undefined,
  },
  {
    name: "get_server_metrics",
    description:
      "Get the latest metrics sample for a server in scope: CPU, memory, load, disks, network, top processes, and the sample age.",
    inputSchema: getServerMetricsInputSchema,
    jsonSchema: objectSchema({ serverId: stringProp("Id of a server in scope") }, [
      "serverId",
    ]),
    needsApproval: false,
    serverIdOf: (input) => asServerId(input),
  },
  {
    name: "list_containers",
    description:
      "List containers on a server in scope via the container runtime overview (state, image, ports).",
    inputSchema: listContainersInputSchema,
    jsonSchema: objectSchema({ serverId: stringProp("Id of a server in scope") }, [
      "serverId",
    ]),
    needsApproval: false,
    serverIdOf: (input) => asServerId(input),
  },
  {
    name: "read_file",
    description:
      "Read a text file from a server in scope. Returns at most maxBytes (default 16384, maximum 65536). Needs user approval.",
    inputSchema: readFileInputSchema,
    jsonSchema: objectSchema(
      {
        serverId: stringProp("Id of a server in scope"),
        path: stringProp("Absolute remote path of the file"),
        maxBytes: {
          type: "integer",
          minimum: 1,
          maximum: READ_FILE_MAX_BYTES,
          description: "Maximum bytes to return",
        },
      },
      ["serverId", "path"],
    ),
    needsApproval: true,
    serverIdOf: (input) => asServerId(input),
  },
  {
    name: "run_command",
    description:
      "Run a shell command on a server in scope (60s timeout, 64KB output cap). Always needs user approval; explain why in `reason`.",
    inputSchema: runCommandInputSchema,
    jsonSchema: objectSchema(
      {
        serverId: stringProp("Id of a server in scope"),
        command: stringProp("Shell command to run"),
        reason: stringProp(
          "Why this command is needed (shown to the user for approval)",
        ),
      },
      ["serverId", "command", "reason"],
    ),
    needsApproval: true,
    serverIdOf: (input) => asServerId(input),
  },
];

function asServerId(input: unknown): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const value = (input as Record<string, unknown>).serverId;
  return typeof value === "string" ? value : undefined;
}

export function toolByName(name: string): ToolDefinition | undefined {
  return TOOL_DEFINITIONS.find((t) => t.name === name);
}

/** Tool specs offered to the model (run_command withheld in plan mode). */
export function offeredToolSpecs(
  planMode: boolean,
  toolsUnavailable: boolean,
): ToolSpec[] {
  if (toolsUnavailable) return [];
  return TOOL_DEFINITIONS.filter((t) => !(planMode && t.name === "run_command")).map(
    (t) => ({ name: t.name, description: t.description, jsonSchema: t.jsonSchema }),
  );
}

/** First `maxBytes` UTF-8 bytes of `text`, never splitting a code point. */
export function sliceUtf8Start(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

/** Capped result preview stored on visible tool-call records (4 KB). */
export function captureToolResultPreview(text: string): string {
  return sliceUtf8Start(text, 4 * 1024);
}

export function capTextBytes(text: string, maxBytes: number, note: string): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  const reserve = Buffer.byteLength(note, "utf8") + 1;
  const body = sliceUtf8Start(text, Math.max(0, maxBytes - reserve));
  return `${body}\n${note}`;
}

function percent(used: number, total: number): string {
  if (!Number.isFinite(used) || !Number.isFinite(total) || total <= 0) return "unknown";
  return `${((used / total) * 100).toFixed(1)}%`;
}

function bytes(n: number): string {
  if (!Number.isFinite(n)) return "unknown";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/** Human-readable one-line summary of a tool call for approval prompts. */
export function describeToolCall(
  toolName: string,
  input: unknown,
  serverNameOf: (serverId: string) => string | undefined,
): {
  display: string;
  serverId?: string;
  serverName?: string;
  command?: string;
  path?: string;
  reason?: string;
} {
  const serverId = asServerId(input);
  const serverName =
    serverId !== undefined ? (serverNameOf(serverId) ?? serverId) : undefined;
  const record =
    typeof input === "object" && input !== null
      ? (input as Record<string, unknown>)
      : {};
  const command = typeof record.command === "string" ? record.command : undefined;
  const path = typeof record.path === "string" ? record.path : undefined;
  const reason = typeof record.reason === "string" ? record.reason : undefined;
  let display: string;
  switch (toolName) {
    case "run_command":
      display = `Run on ${serverName ?? "server"}: ${command ?? ""}`;
      break;
    case "read_file":
      display = `Read ${path ?? ""} on ${serverName ?? "server"}`;
      break;
    default:
      display = serverName !== undefined ? `${toolName} on ${serverName}` : toolName;
      break;
  }
  return {
    display,
    ...(serverId !== undefined ? { serverId } : {}),
    ...(serverName !== undefined ? { serverName } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(path !== undefined ? { path } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

/** Wrap a tool result as untrusted data with clear delimiters. */
export function wrapToolResult(toolName: string, content: string): string {
  const capped = capTextBytes(
    content,
    TOOL_RESULT_MAX_BYTES,
    `[... tool output truncated at ${TOOL_RESULT_MAX_BYTES} bytes ...]`,
  );
  return `<tool_result name="${toolName}">\n${capped}\n</tool_result>`;
}

function errorText(error: unknown): string {
  if (error instanceof MeridianError) return `${error.code}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

/** Execute an auto-run (or approved) tool. Returns the raw result text. */
export async function executeTool(
  toolName: string,
  input: unknown,
  deps: AssistantToolDeps,
): Promise<string> {
  switch (toolName) {
    case "list_servers": {
      const servers = deps.listScopedServers();
      if (servers.length === 0) return "No servers are in scope for this conversation.";
      const lines = servers.map((server) => {
        const snapshot = deps.getMetricsSnapshot(server.id);
        const groupNames = server.groupIds
          .map((id) => deps.groupName(id) ?? id)
          .join(", ");
        const status = snapshot
          ? `${snapshot.status}, health ${snapshot.health.state} (score ${snapshot.health.score})`
          : "status unknown";
        return [
          `- ${server.name} (id: ${server.id})`,
          `  host: ${server.username}@${server.host}:${server.port}`,
          `  groups: ${groupNames || "none"}; tags: ${server.tags.join(", ") || "none"}`,
          `  status: ${status}`,
        ].join("\n");
      });
      return lines.join("\n");
    }
    case "get_server_metrics": {
      const parsed = getServerMetricsInputSchema.parse(input);
      const snapshot = deps.getMetricsSnapshot(parsed.serverId);
      const sample = snapshot?.lastSample ?? null;
      if (!sample) {
        return `No metrics sample is available for server ${parsed.serverId} yet.`;
      }
      const ageMs = Math.max(0, Date.now() - Date.parse(sample.timestamp));
      const mem = sample.memory;
      const lines = [
        `Server metrics for ${sample.hostname} (sample age: ${(ageMs / 1000).toFixed(0)}s, source ${sample.source})`,
        `CPU: ${sample.cpu.usagePercent.toFixed(1)}% of ${sample.cpu.coreCount} cores (${sample.cpu.model || "unknown model"})`,
        `Load: ${sample.load.one.toFixed(2)} / ${sample.load.five.toFixed(2)} / ${sample.load.fifteen.toFixed(2)}`,
        `Memory: ${bytes(mem.used)} used of ${bytes(mem.total)} (${percent(mem.used, mem.total)}), available ${bytes(mem.available)}, swap ${bytes(mem.swapUsed)} of ${bytes(mem.swapTotal)}`,
        `Uptime: ${Math.round(sample.uptimeSeconds)}s`,
        "Disks:",
        ...sample.disks
          .slice(0, 10)
          .map(
            (d) =>
              `  - ${d.mount} (${d.filesystem || d.device}): ${bytes(d.used)} of ${bytes(d.total)} (${d.usagePercent.toFixed(1)}%), read ${bytes(d.readBytesPerSecond)}/s, write ${bytes(d.writeBytesPerSecond)}/s`,
          ),
        `Network: default interface ${sample.network.defaultInterface ?? "none"}`,
        ...sample.network.interfaces
          .slice(0, 5)
          .map(
            (iface) =>
              `  - ${iface.name}: rx ${bytes(iface.rxBytesPerSecond)}/s, tx ${bytes(iface.txBytesPerSecond)}/s`,
          ),
        "Top processes:",
        ...[...sample.processes]
          .sort((a, b) => b.cpuPercent - a.cpuPercent)
          .slice(0, 15)
          .map(
            (p) =>
              `  - pid ${p.pid} ${p.command}: cpu ${p.cpuPercent.toFixed(1)}%, mem ${p.memoryPercent.toFixed(1)}%`,
          ),
      ];
      return lines.join("\n");
    }
    case "list_containers": {
      const parsed = listContainersInputSchema.parse(input);
      const overview = await deps.listContainers(parsed.serverId);
      if (!overview.available) {
        return `Containers unavailable on server ${parsed.serverId}: ${overview.message ?? overview.unavailableReason ?? "unknown"}`;
      }
      if (overview.containers.length === 0)
        return "No containers found on this server.";
      return overview.containers
        .map(
          (c) =>
            `- ${c.name || c.id}: ${c.state} (${c.status}), image ${c.image}, ports ${
              c.ports
                .map(
                  (p) =>
                    `${p.privatePort}${p.publicPort ? `->${p.publicPort}` : ""}/${p.type}`,
                )
                .join(", ") || "none"
            }`,
        )
        .join("\n");
    }
    case "read_file": {
      const parsed = readFileInputSchema.parse(input);
      const maxBytes = Math.min(
        parsed.maxBytes ?? READ_FILE_DEFAULT_BYTES,
        READ_FILE_MAX_BYTES,
      );
      const file = await deps.readText(parsed.serverId, parsed.path);
      const content = capTextBytes(
        file.content,
        maxBytes,
        `[... file content truncated at ${maxBytes} bytes (file size ${file.size} bytes) ...]`,
      );
      return `File ${file.path} (${file.size} bytes, modified ${file.modifiedAt}):\n${content}`;
    }
    case "run_command": {
      const parsed = runCommandInputSchema.parse(input);
      const result = await deps.exec(parsed.serverId, parsed.command, {
        timeoutMs: RUN_COMMAND_TIMEOUT_MS,
        maxBytes: RUN_COMMAND_MAX_BYTES,
      });
      const combined = `exit code: ${result.code === null ? "unknown" : result.code}\n--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`;
      return capTextBytes(
        combined,
        RUN_COMMAND_MAX_BYTES,
        `[... command output truncated at ${RUN_COMMAND_MAX_BYTES} bytes ...]`,
      );
    }
    default:
      throw new MeridianError("VALIDATION", `Unknown tool '${toolName}'`);
  }
}

export function toolErrorText(error: unknown): string {
  return errorText(error);
}
