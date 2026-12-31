import {
  BATCH_PORT_ERROR,
  batchHostError,
  batchIdentityKey,
  batchNameError,
  batchUserError,
  parseBatchPort,
} from "./networking";

/**
 * Read servers from pasted OpenSSH client config text and work out which of
 * them can be added. Pure: no React, no IPC, no file or network access.
 * `Match` and `Include` are not evaluated, only reported.
 */

export interface SshIgnored {
  line: number;
  directive: "Match" | "Include";
  text: string;
}

/** A single-hop ProxyJump as written; `user`/`port` only when given there. */
export interface SshJump {
  name: string;
  user?: string;
  port?: number;
}

export interface SshSettings {
  hostName: string;
  /** Empty when the config names no user. */
  user: string;
  port: number;
  identityFiles: string[];
  jump: SshJump | null;
  /** Problems with HostName, User or Port. */
  errors: { field: "host" | "user" | "port"; message: string }[];
  /** Why the route cannot be reproduced, if it cannot. */
  routeError: string | null;
}

export interface SshHost extends SshSettings {
  alias: string;
  /** 1-based line of the first `Host` line naming the alias. */
  line: number;
}

export interface SshConfig {
  /** In order of first appearance. */
  hosts: SshHost[];
  ignored: SshIgnored[];
  /** The settings OpenSSH would use for any name, listed as a host or not. */
  lookup: (name: string) => SshSettings;
}

interface Option {
  key: string;
  value: string;
  line: number;
  unterminated: boolean;
}

interface Block {
  /** Null for the options before the first `Host`. */
  patterns: string[] | null;
  options: Option[];
}

const OPTION_KEYS = new Set([
  "hostname",
  "user",
  "port",
  "identityfile",
  "proxyjump",
  "proxycommand",
]);

/** Split arguments: quotes group, an unquoted `#` starts a comment. */
function splitArguments(text: string): { args: string[]; unterminated: boolean } {
  const args: string[] = [];
  let current: string | null = null;
  /** The quote character that is open, if any. */
  let quote: string | null = null;
  for (const char of text) {
    if (char === quote) {
      quote = null;
    } else if (quote === null && (char === '"' || char === "'")) {
      quote = char;
      current ??= "";
    } else if (quote === null && /\s/.test(char)) {
      if (current !== null) args.push(current);
      current = null;
    } else if (quote === null && char === "#" && current === null) {
      break;
    } else {
      current = (current ?? "") + char;
    }
  }
  if (current !== null) args.push(current);
  return { args, unterminated: quote !== null };
}

/** `*` and `?` matching with a single backtrack point; case-sensitive. */
export function matchSshPattern(pattern: string, name: string): boolean {
  let p = 0;
  let n = 0;
  let star = -1;
  let resume = 0;
  while (n < name.length) {
    if (pattern[p] === "*") {
      star = p++;
      resume = n;
    } else if (pattern[p] === "?" || pattern[p] === name[n]) {
      p++;
      n++;
    } else if (star >= 0) {
      p = star + 1;
      n = ++resume;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

function blockApplies(block: Block, name: string): boolean {
  if (block.patterns === null) return true;
  let matched = false;
  for (const pattern of block.patterns) {
    if (pattern.startsWith("!")) {
      if (matchSshPattern(pattern.slice(1), name)) return false;
    } else if (matchSshPattern(pattern, name)) {
      matched = true;
    }
  }
  return matched;
}

const UNPARSEABLE_JUMP = "ProxyJump could not be read";

function parseJump(value: string): SshJump | string {
  if (value.includes(",")) {
    return "Multiple jump hosts (ProxyJump with a comma) are not supported";
  }
  if (value.includes("%") || value.includes("${")) {
    return "Tokens and variables in ProxyJump are not supported";
  }
  const uri = /^ssh:\/\//i.exec(value);
  let rest = uri ? value.slice(uri[0].length).replace(/\/$/, "") : value;
  let user: string | undefined;
  const at = rest.lastIndexOf("@");
  if (at >= 0) {
    user = rest.slice(0, at);
    rest = rest.slice(at + 1);
    if (!user || batchUserError(user)) return UNPARSEABLE_JUMP;
  }
  const match = /^(?:\[([^\][]+)\]|([^\][:]+))(?::(.*))?$/.exec(rest);
  const name = match?.[1] ?? match?.[2];
  if (!match || !name || name.includes("/") || batchHostError(name)) {
    return UNPARSEABLE_JUMP;
  }
  let port: number | undefined;
  if (match[3] !== undefined) {
    const parsed = /^\d+$/.test(match[3]) ? parseBatchPort(match[3]) : null;
    if (parsed === null) return UNPARSEABLE_JUMP;
    port = parsed;
  }
  return {
    name,
    ...(user !== undefined ? { user } : {}),
    ...(port !== undefined ? { port } : {}),
  };
}

function expandHostName(value: string, name: string): string | null {
  let unsupported = false;
  const expanded = value.replace(/%(.?)/g, (_, token: string) => {
    if (token === "h") return name;
    if (token === "%") return "%";
    unsupported = true;
    return "";
  });
  return unsupported ? null : expanded;
}

/** `ProxyJump none` or `ProxyCommand none`. */
function isNoRoute(option: Option): boolean {
  return !option.unterminated && option.value.toLowerCase() === "none";
}

/** Apply every matching block from top to bottom; the first value wins. */
function resolveSettings(blocks: Block[], name: string): SshSettings {
  const first = new Map<string, Option>();
  let route: Option | undefined;
  const identityFiles = new Set<string>();
  for (const block of blocks) {
    if (!blockApplies(block, name)) continue;
    for (const option of block.options) {
      if (option.key === "identityfile") {
        if (option.value && option.value.toLowerCase() !== "none") {
          identityFiles.add(option.value);
        }
        continue;
      }
      if (option.key === "proxyjump" || option.key === "proxycommand") {
        // The two compete for one route, with one exception: `ProxyJump none`
        // shuts out later ProxyJump lines only, and OpenSSH still takes a
        // ProxyCommand that follows it.
        const replaces =
          route === undefined ||
          (route.key === "proxyjump" &&
            isNoRoute(route) &&
            option.key === "proxycommand");
        if (replaces) route = option;
        continue;
      }
      if (!first.has(option.key)) first.set(option.key, option);
    }
  }

  const errors: SshSettings["errors"] = [];
  const read = (field: "host" | "user" | "port", key: string): string | undefined => {
    const option = first.get(key);
    if (option?.unterminated) {
      errors.push({ field, message: `Unterminated quote on line ${option.line}` });
      return undefined;
    }
    return option?.value;
  };

  let hostName = name;
  const rawHostName = read("host", "hostname");
  if (rawHostName !== undefined) {
    const expanded = expandHostName(rawHostName, name);
    if (expanded === null) {
      errors.push({ field: "host", message: "Unsupported % token in HostName" });
    }
    hostName = expanded ?? rawHostName;
  }
  if (!errors.some((e) => e.field === "host")) {
    const message = batchHostError(hostName);
    if (message) errors.push({ field: "host", message });
  }

  const user = read("user", "user") ?? "";
  if (user.includes("%") || user.includes("${")) {
    errors.push({
      field: "user",
      message: "Tokens and variables in User are not supported",
    });
  } else if (user) {
    const message = batchUserError(user);
    if (message) errors.push({ field: "user", message });
  }

  let port = 22;
  const rawPort = read("port", "port");
  if (rawPort !== undefined) {
    const parsed = /^\d+$/.test(rawPort) ? parseBatchPort(rawPort) : null;
    if (parsed === null) errors.push({ field: "port", message: BATCH_PORT_ERROR });
    else port = parsed;
  }

  let jump: SshJump | null = null;
  let routeError: string | null = null;
  if (route && !isNoRoute(route)) {
    if (route.key === "proxycommand") {
      routeError = "ProxyCommand is not supported";
    } else {
      const parsed = route.unterminated ? UNPARSEABLE_JUMP : parseJump(route.value);
      if (typeof parsed === "string") routeError = parsed;
      else jump = parsed;
    }
  }

  return {
    hostName,
    user,
    port,
    identityFiles: [...identityFiles],
    jump,
    errors,
    routeError,
  };
}

export function parseSshConfig(text: string): SshConfig {
  const blocks: Block[] = [{ patterns: null, options: [] }];
  const aliases = new Map<string, number>();
  const ignored: SshIgnored[] = [];
  /** Null while inside a `Match` block. */
  let block: Block | null = blocks[0]!;

  text.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) return;
    const parts = /^([^\s=]+)(?:\s*=\s*|\s+)?(.*)$/.exec(trimmed);
    if (!parts) return;
    const key = parts[1]!.toLowerCase();
    const { args, unterminated } = splitArguments(parts[2]!);

    if (key === "match") {
      ignored.push({ line, directive: "Match", text: trimmed });
      block = null;
    } else if (key === "include") {
      ignored.push({ line, directive: "Include", text: trimmed });
    } else if (key === "host") {
      block = { patterns: args, options: [] };
      blocks.push(block);
      for (const pattern of args) {
        const alias = pattern.trim();
        if (!alias || alias.startsWith("!") || /[*?]/.test(alias)) continue;
        if (!aliases.has(alias)) aliases.set(alias, line);
      }
    } else if (block && OPTION_KEYS.has(key)) {
      // A command line is kept whole; only "none" matters.
      const value = args.join(" ");
      block.options.push({ key, value, line, unterminated });
    }
  });

  const lookup = (name: string): SshSettings => resolveSettings(blocks, name);
  return {
    hosts: [...aliases].map(([alias, line]) => ({ alias, line, ...lookup(alias) })),
    ignored,
    lookup,
  };
}

/* -------------------------------------------------------------------------- */
/* Linking                                                                     */
/* -------------------------------------------------------------------------- */

export interface SshExistingServer {
  id: string;
  name: string;
  username: string;
  host: string;
  port: number;
}

export interface SshLinkRow {
  host: SshHost;
  /** 1-based position among the hosts; the batch line number. */
  position: number;
  /** The config user, or the default user. */
  username: string;
  status: "ok" | "error";
  reason: string;
  /** Where the row connects through, for display and for the request. */
  jump: { name: string; serverId?: string; line?: number } | null;
  /** False when no choice of ticked rows would make the row addable. */
  selectable: boolean;
}

type Target =
  | { kind: "direct" }
  | { kind: "server"; server: SshExistingServer }
  /* `named` is set when the jump name is itself a host with that identity. That
   * host then has to be addable too: another alias for the same address may be
   * reached by a different route. */
  | { kind: "batch"; key: string; named?: string }
  | { kind: "error"; reason: string };

interface Candidate {
  host: SshHost;
  username: string;
  /** `user@host:port`, or null when the row has no usable address. */
  key: string | null;
  /** Problems that no choice of rows can fix. */
  error: string | null;
  target: Target;
}

const NO_USER = "User is required — set the Default user field";

function identity(server: { username: string; host: string; port: number }): string {
  return batchIdentityKey(server.username, server.host, server.port);
}

function resolveTarget(
  config: SshConfig,
  row: { alias: string; key: string },
  jump: SshJump,
  defaultUser: string,
  existing: SshExistingServer[],
  batchKeys: Map<string, string[]>,
): Target {
  const name = jump.name;
  const loop: Target = {
    kind: "error",
    reason: `Jump host loop: '${name}' jumps through itself. Add 'ProxyJump none' to its own Host block, above 'Host *'`,
  };
  const fail = (reason: string): Target => ({ kind: "error", reason });
  if (name === row.alias) return loop;

  const settings = config.lookup(name);
  const user = jump.user ?? (settings.user || defaultUser);
  const port = jump.port ?? settings.port;
  const errors = settings.errors.filter(
    (e) =>
      !(e.field === "user" && jump.user !== undefined) &&
      !(e.field === "port" && jump.port !== undefined),
  );
  const key =
    user && errors.length === 0
      ? batchIdentityKey(user, settings.hostName, port)
      : null;

  if (key !== null) {
    const same = existing.filter((s) => identity(s) === key);
    if (same.length === 1) return { kind: "server", server: same[0]! };
    if (same.length > 1) {
      const named = same.filter((s) => s.name === name);
      return named.length === 1
        ? { kind: "server", server: named[0]! }
        : fail(`Jump host '${name}' matches more than one server`);
    }
    if (key === row.key) return loop;
    const aliases = batchKeys.get(key);
    if (aliases) {
      return aliases.includes(name)
        ? { kind: "batch", key, named: name }
        : { kind: "batch", key };
    }
  }

  const listed = config.hosts.some((h) => h.alias === name);
  if (!listed) {
    const named = existing.filter(
      (s) =>
        s.name === name &&
        (jump.user === undefined || s.username === jump.user) &&
        (jump.port === undefined || s.port === jump.port),
    );
    if (named.length === 1) return { kind: "server", server: named[0]! };
    if (named.length > 1) {
      return fail(`Jump host '${name}' matches more than one server`);
    }
  }
  if (errors.length > 0) return fail(`Jump host '${name}' can't be added`);
  if (!user) return fail(`Jump host '${name}': ${NO_USER}`);
  return fail(`Jump host '${name}' was not found`);
}

/**
 * Which of the given rows can be created (`ready`, by alias) and which row
 * creates each identity (`owners`). A row only becomes ready through rows that
 * were ready before it, so the chosen rows never form a loop.
 */
function reachRows(rows: Candidate[]): {
  ready: Set<string>;
  owners: Map<string, Candidate>;
} {
  const ready = new Set<string>();
  const owners = new Map<string, Candidate>();
  const canAdd = ({ error, target }: Candidate): boolean => {
    if (error !== null) return false;
    if (target.kind !== "batch") return true;
    return target.named !== undefined
      ? ready.has(target.named)
      : owners.has(target.key);
  };
  for (;;) {
    const found = rows.filter(
      (c) => c.key !== null && !ready.has(c.host.alias) && canAdd(c),
    );
    if (found.length === 0) break;
    for (const c of found) {
      ready.add(c.host.alias);
      if (!owners.has(c.key!)) owners.set(c.key!, c);
    }
  }

  // Prefer the earliest row for each identity, unless that would close a loop.
  const settled = new Set<string>();
  for (const c of rows) {
    if (c.key === null || settled.has(c.key) || !canAdd(c)) continue;
    let next = c.target;
    while (next.kind === "batch" && next.key !== c.key) {
      next = owners.get(next.key)!.target;
    }
    if (next.kind === "batch") continue;
    owners.set(c.key, c);
    settled.add(c.key);
  }
  return { ready, owners };
}

/** True when the row's jump hosts lead back to its own identity. */
function inLoop(row: Candidate, byKey: Map<string, Candidate[]>): boolean {
  const seen = new Set<string>();
  const queue = row.target.kind === "batch" ? [row.target.key] : [];
  for (let key = queue.pop(); key !== undefined; key = queue.pop()) {
    if (key === row.key) return true;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const c of byKey.get(key) ?? []) {
      if (c.target.kind === "batch") queue.push(c.target.key);
    }
  }
  return false;
}

export function linkSshHosts(
  config: SshConfig,
  options: {
    defaultUser: string;
    /** Aliases the user ticked. */
    ticked: ReadonlySet<string>;
    existing: SshExistingServer[];
  },
): SshLinkRow[] {
  const { ticked, existing } = options;
  const defaultUser = options.defaultUser.trim();
  const taken = new Set(existing.map(identity));

  const basics = config.hosts.map((host) => {
    const username = host.user || defaultUser;
    const key =
      username && host.errors.length === 0
        ? batchIdentityKey(username, host.hostName, host.port)
        : null;
    const problems = host.errors.map((e) => e.message);
    const nameError = batchNameError(host.alias);
    if (nameError) problems.unshift(nameError);
    if (!username) problems.push(NO_USER);
    else if (!host.user) {
      const userError = batchUserError(username);
      if (userError) problems.push(userError);
    }
    if (host.routeError) problems.push(host.routeError);
    return { host, username, key, problems };
  });

  /** Identity -> aliases of the rows that have it. */
  const batchKeys = new Map<string, string[]>();
  for (const { host, key } of basics) {
    if (key !== null) batchKeys.set(key, [...(batchKeys.get(key) ?? []), host.alias]);
  }

  const rows: Candidate[] = basics.map(({ host, username, key, problems }) => {
    let error = problems.length > 0 ? problems.join("; ") : null;
    if (error === null && key !== null && taken.has(key)) error = "already exists";
    let target: Target = { kind: "direct" };
    if (error === null && key !== null && host.jump) {
      target = resolveTarget(
        config,
        { alias: host.alias, key },
        host.jump,
        defaultUser,
        existing,
        batchKeys,
      );
      if (target.kind === "error") error = target.reason;
    }
    return { host, username, key, error, target };
  });

  const byKey = new Map<string, Candidate[]>();
  for (const row of rows) {
    if (row.key !== null) byKey.set(row.key, [...(byKey.get(row.key) ?? []), row]);
  }
  const chosen = reachRows(rows.filter((r) => ticked.has(r.host.alias)));
  const possible = reachRows(rows);
  const positions = new Map(rows.map((r, i) => [r, i + 1]));

  return rows.map((row, index): SshLinkRow => {
    const { host, username, target } = row;
    const selectable = possible.ready.has(host.alias);
    let reason = row.error ?? "";
    let jump: SshLinkRow["jump"] = host.jump ? { name: host.jump.name } : null;

    if (!reason && target.kind === "server") {
      jump = { name: target.server.name, serverId: target.server.id };
    }
    if (!reason && target.kind === "batch") {
      const name = host.jump!.name;
      const { key, named } = target;
      const owner = chosen.owners.get(key);
      if (owner && (named === undefined || chosen.ready.has(named))) {
        jump = { name: owner.host.alias, line: positions.get(owner)! };
      } else if (!selectable && inLoop(row, byKey)) {
        reason = `Jump host loop through '${name}'. Add 'ProxyJump none' to the Host block that should connect directly, above 'Host *'`;
      } else if (
        named === undefined
          ? possible.owners.has(key) &&
            !byKey.get(key)!.some((c) => ticked.has(c.host.alias))
          : possible.ready.has(named) && !ticked.has(named)
      ) {
        reason = `Jump host '${name}' is not selected`;
      } else {
        reason = `Jump host '${name}' can't be added`;
      }
    }
    const owner = row.key === null ? undefined : chosen.owners.get(row.key);
    if (!reason && owner && owner !== row) reason = "already exists";

    return {
      host,
      position: index + 1,
      username,
      status: reason ? "error" : "ok",
      reason,
      jump,
      selectable,
    };
  });
}
