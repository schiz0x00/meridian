import type { ServerSnapshot, Group } from "@shared/types";

/** Build the real SSH command for a server. */
export function sshCommand(server: ServerSnapshot): string {
  const user = server.username ? `${server.username}@` : "";
  const port = server.port && server.port !== 22 ? ` -p ${server.port}` : "";
  return `ssh ${user}${server.host}${port}`;
}

/** host:port */
export function hostPort(server: ServerSnapshot): string {
  return `${server.host}:${server.port}`;
}

/** Resolve group names for a server. */
export function groupNames(server: ServerSnapshot, groups: Group[]): string[] {
  const byId = new Map(groups.map((g) => [g.id, g.name]));
  return server.groupIds.map((id) => byId.get(id) ?? id);
}

export function authLabel(server: ServerSnapshot): string {
  if (server.authType === "key") return server.hasKey ? "Key" : "Key (missing)";
  return server.hasPassword ? "Password" : "Password (not set)";
}

export function keyName(
  server: ServerSnapshot,
  keys: { id: string; name: string }[],
): string | null {
  if (!server.keyId) return null;
  return keys.find((k) => k.id === server.keyId)?.name ?? server.keyId;
}

export function jumpServerName(
  server: ServerSnapshot,
  servers: ServerSnapshot[],
): string | null {
  if (!server.jumpServerId) return null;
  return servers.find((s) => s.id === server.jumpServerId)?.name ?? server.jumpServerId;
}
