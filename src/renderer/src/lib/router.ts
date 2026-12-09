import { useSyncExternalStore } from "react";

/* -------------------------------------------------------------------------- */
/* Route model                                                                 */
/* -------------------------------------------------------------------------- */

export type Route =
  | { name: "overview" }
  | { name: "servers" }
  | { name: "server"; id: string }
  | { name: "alerts" }
  | { name: "terminal"; serverId?: string }
  | { name: "files"; serverId?: string }
  | { name: "containers"; serverId?: string }
  | { name: "processes"; serverId?: string }
  | { name: "scripts" }
  | { name: "tunnels" }
  | { name: "assistant" }
  | { name: "keys" }
  | { name: "settings"; section?: string }
  | { name: "logs" }
  | { name: "discovery" }
  | { name: "notFound" };

export const OVERVIEW_ROUTE: Route = { name: "overview" };
export const NOT_FOUND_ROUTE: Route = { name: "notFound" };

export const SETTINGS_SECTIONS = [
  "appearance",
  "monitoring",
  "terminal",
  "security",
  "notifications",
  "network",
  "assistant",
  "data",
  "logs",
  "about",
] as const;

export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

export function isSettingsSection(value: string): value is SettingsSection {
  return (SETTINGS_SECTIONS as readonly string[]).includes(value);
}

/* -------------------------------------------------------------------------- */
/* Format                                                                      */
/* -------------------------------------------------------------------------- */

function encode(segment: string): string {
  return encodeURIComponent(segment);
}

/** Serialize a route to a `#/...` hash string. */
export function formatRoute(route: Route): string {
  switch (route.name) {
    case "overview":
      return "#/overview";
    case "servers":
      return "#/servers";
    case "server":
      return `#/servers/${encode(route.id)}`;
    case "alerts":
      return "#/alerts";
    case "terminal":
      return route.serverId ? `#/terminal/${encode(route.serverId)}` : "#/terminal";
    case "files":
      return route.serverId ? `#/files/${encode(route.serverId)}` : "#/files";
    case "containers":
      return route.serverId ? `#/containers/${encode(route.serverId)}` : "#/containers";
    case "processes":
      return route.serverId ? `#/processes/${encode(route.serverId)}` : "#/processes";
    case "scripts":
      return "#/scripts";
    case "tunnels":
      return "#/tunnels";
    case "assistant":
      return "#/assistant";
    case "keys":
      return "#/keys";
    case "settings":
      return route.section ? `#/settings/${encode(route.section)}` : "#/settings";
    case "logs":
      return "#/logs";
    case "discovery":
      return "#/discovery";
    case "notFound":
      return "#/not-found";
  }
}

/* -------------------------------------------------------------------------- */
/* Parse                                                                       */
/* -------------------------------------------------------------------------- */

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function segmentsOf(hash: string): string[] {
  let raw = hash;
  // Strip a leading "#" and any leading "/".
  if (raw.startsWith("#")) raw = raw.slice(1);
  if (raw.startsWith("/")) raw = raw.slice(1);
  // Drop a trailing slash.
  if (raw.endsWith("/")) raw = raw.slice(0, -1);
  if (raw === "") return [];
  return raw.split("/").map(decode);
}

/** Parse a `#/...` hash string into a route. Unknown routes -> notFound. */
export function parseRoute(hash: string): Route {
  const parts = segmentsOf(hash);
  const [head, ...rest] = parts;

  if (head === undefined || head === "") return OVERVIEW_ROUTE;

  switch (head) {
    case "overview":
      return rest.length === 0 ? { name: "overview" } : NOT_FOUND_ROUTE;
    case "servers":
      if (rest.length === 0) return { name: "servers" };
      if (rest.length === 1 && rest[0]) return { name: "server", id: rest[0] };
      return NOT_FOUND_ROUTE;
    case "alerts":
      return rest.length === 0 ? { name: "alerts" } : NOT_FOUND_ROUTE;
    case "terminal":
      return rest.length === 0
        ? { name: "terminal" }
        : rest.length === 1 && rest[0]
          ? { name: "terminal", serverId: rest[0] }
          : NOT_FOUND_ROUTE;
    case "files":
      return rest.length === 0
        ? { name: "files" }
        : rest.length === 1 && rest[0]
          ? { name: "files", serverId: rest[0] }
          : NOT_FOUND_ROUTE;
    case "containers":
      return rest.length === 0
        ? { name: "containers" }
        : rest.length === 1 && rest[0]
          ? { name: "containers", serverId: rest[0] }
          : NOT_FOUND_ROUTE;
    case "processes":
      return rest.length === 0
        ? { name: "processes" }
        : rest.length === 1 && rest[0]
          ? { name: "processes", serverId: rest[0] }
          : NOT_FOUND_ROUTE;
    case "scripts":
      return rest.length === 0 ? { name: "scripts" } : NOT_FOUND_ROUTE;
    case "tunnels":
      return rest.length === 0 ? { name: "tunnels" } : NOT_FOUND_ROUTE;
    case "assistant":
      return rest.length === 0 ? { name: "assistant" } : NOT_FOUND_ROUTE;
    case "keys":
      return rest.length === 0 ? { name: "keys" } : NOT_FOUND_ROUTE;
    case "settings":
      if (rest.length === 0) return { name: "settings" };
      if (rest.length === 1 && rest[0]) {
        return { name: "settings", section: rest[0] };
      }
      return NOT_FOUND_ROUTE;
    case "logs":
      return rest.length === 0 ? { name: "logs" } : NOT_FOUND_ROUTE;
    case "discovery":
      return rest.length === 0 ? { name: "discovery" } : NOT_FOUND_ROUTE;
    case "not-found":
      return NOT_FOUND_ROUTE;
    default:
      return NOT_FOUND_ROUTE;
  }
}

/* -------------------------------------------------------------------------- */
/* Navigation                                                                  */
/* -------------------------------------------------------------------------- */

/** Navigate by setting location.hash (adds a history entry). */
export function navigate(route: Route): void {
  const next = formatRoute(route);
  if (window.location.hash === next) return;
  window.location.hash = next;
}

/* -------------------------------------------------------------------------- */
/* Hook                                                                        */
/* -------------------------------------------------------------------------- */

let cachedHash: string | null = null;
let cachedRoute: Route = OVERVIEW_ROUTE;

function readSnapshot(): Route {
  const hash = window.location.hash;
  if (hash !== cachedHash) {
    cachedHash = hash;
    cachedRoute = parseRoute(hash);
  }
  return cachedRoute;
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}

/** Subscribe to the current route; re-render on hashchange. */
export function useRoute(): Route {
  return useSyncExternalStore(subscribe, readSnapshot, () => OVERVIEW_ROUTE);
}

/* -------------------------------------------------------------------------- */
/* Titles                                                                      */
/* -------------------------------------------------------------------------- */

export function routeTitle(route: Route): string {
  switch (route.name) {
    case "overview":
      return "Fleet overview";
    case "servers":
      return "Servers";
    case "server":
      return "Server detail";
    case "alerts":
      return "Alerts";
    case "terminal":
      return "Terminal";
    case "files":
      return "Files";
    case "containers":
      return "Containers";
    case "processes":
      return "Processes";
    case "scripts":
      return "Scripts";
    case "tunnels":
      return "Tunnels";
    case "assistant":
      return "Assistant";
    case "keys":
      return "Keys";
    case "settings":
      return "Settings";
    case "logs":
      return "Logs";
    case "discovery":
      return "Discovery";
    case "notFound":
      return "Not found";
  }
}
