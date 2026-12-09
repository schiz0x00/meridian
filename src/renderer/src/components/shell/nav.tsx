import type { ReactNode } from "react";
import {
  Activity,
  Bell,
  Cable,
  Container,
  Cpu,
  Folder,
  KeyRound,
  LayoutDashboard,
  Radio,
  ScrollText,
  Server,
  Settings,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react";
import type { Route } from "../../lib/router";

export interface NavItem {
  id: string;
  label: string;
  route: Route;
  icon: ReactNode;
  /** keyboard hint shown beside the item: the real go-to chord, e.g. "G O" */
  shortcut?: string;
  /** match active state */
  match: (route: Route) => boolean;
}

export interface NavGroup {
  label: string;
  items: NavItem[];
}

const nameIs =
  (names: string[]) =>
  (route: Route): boolean =>
    names.includes(route.name);

export const NAV_GROUPS: NavGroup[] = [
  {
    label: "Fleet",
    items: [
      {
        id: "overview",
        label: "Overview",
        route: { name: "overview" },
        icon: <LayoutDashboard size={18} />,
        shortcut: "G O",
        match: nameIs(["overview"]),
      },
      {
        id: "servers",
        label: "Servers",
        route: { name: "servers" },
        icon: <Server size={18} />,
        shortcut: "G S",
        match: nameIs(["servers", "server"]),
      },
      {
        id: "alerts",
        label: "Alerts",
        route: { name: "alerts" },
        icon: <Bell size={18} />,
        shortcut: "G A",
        match: nameIs(["alerts"]),
      },
    ],
  },
  {
    label: "Operate",
    items: [
      {
        id: "terminal",
        label: "Terminal",
        route: { name: "terminal" },
        icon: <Terminal size={18} />,
        match: nameIs(["terminal"]),
      },
      {
        id: "files",
        label: "Files",
        route: { name: "files" },
        icon: <Folder size={18} />,
        match: nameIs(["files"]),
      },
      {
        id: "containers",
        label: "Containers",
        route: { name: "containers" },
        icon: <Container size={18} />,
        match: nameIs(["containers"]),
      },
      {
        id: "processes",
        label: "Processes",
        route: { name: "processes" },
        icon: <Activity size={18} />,
        match: nameIs(["processes"]),
      },
      {
        id: "scripts",
        label: "Scripts",
        route: { name: "scripts" },
        icon: <Wrench size={18} />,
        match: nameIs(["scripts"]),
      },
      {
        id: "tunnels",
        label: "Tunnels",
        route: { name: "tunnels" },
        icon: <Cable size={18} />,
        match: nameIs(["tunnels"]),
      },
    ],
  },
  {
    label: "Tools",
    items: [
      {
        id: "assistant",
        label: "Assistant",
        route: { name: "assistant" },
        icon: <Sparkles size={18} />,
        match: nameIs(["assistant"]),
      },
      {
        id: "keys",
        label: "Keys",
        route: { name: "keys" },
        icon: <KeyRound size={18} />,
        match: nameIs(["keys"]),
      },
    ],
  },
];

export const NAV_SETTINGS: NavItem = {
  id: "settings",
  label: "Settings",
  route: { name: "settings" },
  icon: <Settings size={18} />,
  match: nameIs(["settings"]),
};

export const NAV_LOGS: NavItem = {
  id: "logs",
  label: "Logs",
  route: { name: "logs" },
  icon: <ScrollText size={18} />,
  match: nameIs(["logs"]),
};

export const NAV_DISCOVERY: NavItem = {
  id: "discovery",
  label: "Discovery",
  route: { name: "discovery" },
  icon: <Radio size={18} />,
  match: nameIs(["discovery"]),
};

export const MONITORING_ICON = <Cpu size={14} />;
