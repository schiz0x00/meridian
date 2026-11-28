import type { ReactNode } from "react";
import type { Route } from "../lib/router";
import { Overview } from "./Overview";
import { Servers } from "./Servers";
import { ServerDetail } from "./ServerDetail";
import { Alerts } from "./Alerts";
import { Terminal } from "./Terminal";
import { Files } from "./Files";
import { Containers } from "./Containers";
import { Processes } from "./Processes";
import { Scripts } from "./Scripts";
import { Tunnels } from "./Tunnels";
import { Assistant } from "./Assistant";
import { Keys } from "./Keys";
import { Settings } from "./Settings";
import { Logs } from "./Logs";
import { Discovery } from "./Discovery";
import { NotFound } from "./NotFound";

/** Map a route to its page element. */
export function renderRoute(route: Route): ReactNode {
  switch (route.name) {
    case "overview":
      return <Overview />;
    case "servers":
      return <Servers />;
    case "server":
      return <ServerDetail id={route.id} />;
    case "alerts":
      return <Alerts />;
    case "terminal":
      return <Terminal serverId={route.serverId} />;
    case "files":
      return <Files serverId={route.serverId} />;
    case "containers":
      return <Containers serverId={route.serverId} />;
    case "processes":
      return <Processes serverId={route.serverId} />;
    case "scripts":
      return <Scripts />;
    case "tunnels":
      return <Tunnels />;
    case "assistant":
      return <Assistant />;
    case "keys":
      return <Keys />;
    case "settings":
      return <Settings section={route.section} />;
    case "logs":
      return <Logs />;
    case "discovery":
      return <Discovery />;
    case "notFound":
      return <NotFound />;
  }
}
