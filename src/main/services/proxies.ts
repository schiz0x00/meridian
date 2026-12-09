import { randomUUID } from "node:crypto";
import { connect } from "node:net";
import type { Socket } from "node:net";
import { isIP } from "node:net";
import { MeridianError } from "../../shared/ipc";
import type { MeridianEvent } from "../../shared/ipc";
import type { ProxyProfileInput, ProxyTestInput } from "../../shared/schemas";
import type {
  ProxyProfile,
  ProxySnapshot,
  ProxyTestResult,
  ProxyTestStage,
} from "../../shared/types";
import type { SecretStore } from "../store/secrets";
import type { JsonStore } from "../store/store";
import type { PersistedState } from "../../shared/types";

/* -------------------------------------------------------------------------- */
/* Secret refs (deterministic per profile, mirroring inventory.ts)             */
/* -------------------------------------------------------------------------- */

export function proxyPasswordSecretRef(proxyId: string): string {
  return `proxypass:${proxyId}`;
}

/** Strip the secret ref; expose only `hasPassword`. */
export function toProxySnapshot(profile: ProxyProfile): ProxySnapshot {
  const { passwordRef, ...rest } = profile;
  return { ...rest, hasPassword: Boolean(passwordRef) };
}

export interface ProxyServiceDeps {
  store: JsonStore<PersistedState>;
  secrets: SecretStore;
  emit: (event: MeridianEvent) => void;
}

export const PROXY_TEST_TIMEOUT_MS = 10_000;

interface ResolvedProxy {
  id?: string;
  name: string;
  host: string;
  port: number;
  username: string;
  password?: string;
}

export class ProxyService {
  private readonly store: JsonStore<PersistedState>;
  private readonly secrets: SecretStore;
  private readonly emit: (event: MeridianEvent) => void;

  constructor(deps: ProxyServiceDeps) {
    this.store = deps.store;
    this.secrets = deps.secrets;
    this.emit = deps.emit;
  }

  list(): ProxySnapshot[] {
    return this.store.data.proxyProfiles.map(toProxySnapshot);
  }

  /** Servers that reference a proxy profile (for "used by N" + delete guard). */
  serversUsing(proxyId: string): { id: string; name: string }[] {
    return this.store.data.servers
      .filter((s) => s.proxyId === proxyId)
      .map((s) => ({ id: s.id, name: s.name }));
  }

  save(
    input: ProxyProfileInput,
    id?: string,
    options: { clearPassword?: boolean } = {},
  ): ProxySnapshot {
    const clearPassword = options.clearPassword ?? false;
    const existing = id ? this.findProfile(id) : null;
    if (id && !existing) {
      throw new MeridianError("NOT_FOUND", `Proxy profile '${id}' was not found`);
    }
    const validated = this.validate(input, existing, clearPassword);

    const profileId = existing?.id ?? randomUUID();
    const now = new Date().toISOString();
    const ref = proxyPasswordSecretRef(profileId);
    const newPassword =
      !clearPassword && input.password !== undefined && input.password.length > 0
        ? input.password
        : undefined;

    // Final password state is computed before any secret mutation (same
    // convention as InventoryService.updateServer).
    const keepStored =
      !clearPassword &&
      newPassword === undefined &&
      existing?.passwordRef !== undefined;
    const finalPasswordRef = clearPassword
      ? undefined
      : newPassword !== undefined
        ? ref
        : keepStored
          ? existing!.passwordRef
          : undefined;

    if (clearPassword) {
      this.secrets.delete(ref);
      if (existing?.passwordRef && existing.passwordRef !== ref) {
        this.secrets.delete(existing.passwordRef);
      }
    } else if (newPassword !== undefined) {
      this.secrets.set(ref, newPassword);
      if (existing?.passwordRef && existing.passwordRef !== ref) {
        this.secrets.delete(existing.passwordRef);
      }
    }

    const profile: ProxyProfile = {
      id: profileId,
      name: validated.name,
      host: validated.host,
      port: validated.port,
      authType: "password",
      username: validated.username,
      ...(finalPasswordRef !== undefined ? { passwordRef: finalPasswordRef } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    this.store.update((draft) => {
      if (existing) {
        const index = draft.proxyProfiles.findIndex((p) => p.id === profileId);
        if (index < 0) {
          throw new MeridianError(
            "NOT_FOUND",
            `Proxy profile '${profileId}' was not found`,
          );
        }
        draft.proxyProfiles[index] = profile;
      } else {
        draft.proxyProfiles.push(profile);
      }
    });
    this.store.flush();
    this.emitChanged();
    return toProxySnapshot(profile);
  }

  remove(id: string): { deleted: true } {
    const existing = this.findProfile(id);
    if (!existing) {
      throw new MeridianError("NOT_FOUND", `Proxy profile '${id}' was not found`);
    }
    const users = this.serversUsing(id);
    if (users.length > 0) {
      const names = users.map((s) => s.name).join(", ");
      throw new MeridianError(
        "CONFLICT",
        `Proxy '${existing.name}' is used by ${users.length} server(s): ${names}. ` +
          `Clear the proxy on those servers before deleting this profile.`,
        { servers: users },
      );
    }
    const ref = proxyPasswordSecretRef(id);
    this.secrets.delete(ref);
    if (existing.passwordRef && existing.passwordRef !== ref) {
      this.secrets.delete(existing.passwordRef);
    }
    this.store.update((draft) => {
      draft.proxyProfiles = draft.proxyProfiles.filter((p) => p.id !== id);
    });
    this.store.flush();
    this.emitChanged();
    return { deleted: true };
  }

  /** Alias mirroring the IPC channel name. */
  delete(id: string): { deleted: true } {
    return this.remove(id);
  }

  async test(args: ProxyTestInput): Promise<ProxyTestResult> {
    const resolved = this.resolveForTest(args);
    const target = this.resolveTarget(args, resolved.id);
    return runSocksTest(resolved, target);
  }

  /* ---------------------------------------------------------------- */
  /* Internals                                                         */
  /* ---------------------------------------------------------------- */

  private findProfile(id: string): ProxyProfile | null {
    return this.store.data.proxyProfiles.find((p) => p.id === id) ?? null;
  }

  private validate(
    input: ProxyProfileInput,
    existing: ProxyProfile | null,
    clearPassword: boolean,
  ): { name: string; host: string; port: number; username: string } {
    if (input.authType === "key") {
      throw new MeridianError(
        "UNSUPPORTED",
        "Key authentication is not supported for SOCKS5 proxies; use a username and password or no authentication.",
      );
    }
    const name = input.name.trim();
    if (name.length < 1 || name.length > 64) {
      throw new MeridianError(
        "VALIDATION",
        "Proxy name must be between 1 and 64 characters",
      );
    }
    const clash = this.store.data.proxyProfiles.find(
      (p) => p.id !== existing?.id && p.name.toLowerCase() === name.toLowerCase(),
    );
    if (clash) {
      throw new MeridianError(
        "CONFLICT",
        `A proxy profile named '${name}' already exists`,
      );
    }
    const host = input.host.trim();
    if (host.length < 1 || host.length > 255 || /[\s\p{Cc}]/u.test(host)) {
      throw new MeridianError(
        "VALIDATION",
        "Proxy host must not be empty or contain whitespace",
      );
    }
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
      throw new MeridianError(
        "VALIDATION",
        "Proxy port must be a whole number between 1 and 65535",
      );
    }
    const username = (input.username ?? "").trim();
    if (username.length > 128 || /[\p{Cc}]/u.test(username)) {
      throw new MeridianError("VALIDATION", "Proxy username is invalid");
    }
    if ((input.password ?? "").length > 4096) {
      throw new MeridianError("VALIDATION", "Proxy password is too long");
    }
    const hasNewPassword =
      !clearPassword && input.password !== undefined && input.password.length > 0;
    const keepsStored =
      !clearPassword && !hasNewPassword && existing?.passwordRef !== undefined;
    if (!username && (hasNewPassword || keepsStored)) {
      throw new MeridianError(
        "VALIDATION",
        "A proxy username is required when a password is set. Clear the password or enter a username.",
      );
    }
    return { name, host, port: input.port, username };
  }

  private resolveForTest(args: ProxyTestInput): ResolvedProxy {
    const existing = args.id ? this.findProfile(args.id) : null;
    if (args.id && !existing) {
      throw new MeridianError("NOT_FOUND", `Proxy profile '${args.id}' was not found`);
    }
    if (args.input) {
      // Validate the (possibly unsaved) input, allowing kept stored password
      // when editing an existing profile.
      const clearPassword = args.clearPassword ?? false;
      this.validate(args.input, existing, clearPassword);
      let password: string | undefined;
      if (!clearPassword) {
        if (args.input.password !== undefined && args.input.password.length > 0) {
          password = args.input.password;
        } else if (existing?.passwordRef) {
          password = this.secrets.get(existing.passwordRef) ?? undefined;
        }
      }
      return {
        ...(existing ? { id: existing.id } : {}),
        name: args.input.name.trim(),
        host: args.input.host.trim(),
        port: args.input.port,
        username: (args.input.username ?? "").trim(),
        ...(password !== undefined ? { password } : {}),
      };
    }
    // Saved profile only.
    const profile = existing!;
    let password: string | undefined;
    if (!(args.clearPassword ?? false) && profile.passwordRef) {
      password = this.secrets.get(profile.passwordRef) ?? undefined;
    }
    return {
      id: profile.id,
      name: profile.name,
      host: profile.host,
      port: profile.port,
      username: profile.username,
      ...(password !== undefined ? { password } : {}),
    };
  }

  private resolveTarget(
    args: ProxyTestInput,
    proxyId: string | undefined,
  ): { host: string; port: number } {
    if (args.targetServerId) {
      const server = this.store.data.servers.find((s) => s.id === args.targetServerId);
      if (!server) {
        throw new MeridianError(
          "NOT_FOUND",
          `Server '${args.targetServerId}' was not found`,
        );
      }
      return { host: server.host, port: server.port };
    }
    if (args.targetHost !== undefined || args.targetPort !== undefined) {
      if (args.targetHost === undefined || args.targetPort === undefined) {
        throw new MeridianError(
          "VALIDATION",
          "Target host and port must be provided together",
        );
      }
      return { host: args.targetHost, port: args.targetPort };
    }
    if (proxyId) {
      const first = this.store.data.servers.find((s) => s.proxyId === proxyId);
      if (first) return { host: first.host, port: first.port };
    }
    throw new MeridianError(
      "VALIDATION",
      "Choose a target host and port for the proxy test",
    );
  }

  private emitChanged(): void {
    this.emit({ type: "proxies:changed", proxies: this.list() });
  }
}

/* -------------------------------------------------------------------------- */
/* Staged SOCKS5 probe (manual handshake so each stage can be reported)        */
/* -------------------------------------------------------------------------- */

const REP_MESSAGES: Record<number, string> = {
  0x01: "general SOCKS server failure",
  0x02: "proxy refused the connection (rule set does not allow it)",
  0x03: "network is unreachable",
  0x04: "proxy could not reach target (host is unreachable)",
  0x05: "proxy could not reach target (connection refused)",
  0x06: "proxy could not reach target (TTL expired)",
  0x07: "proxy does not support the requested command",
  0x08: "proxy does not support the requested address type",
};

function stageFail(
  id: ProxyTestStage["id"],
  label: string,
  message: string,
  durationMs: number,
): ProxyTestStage {
  return { id, label, status: "failed", durationMs, message };
}

export async function runSocksTest(
  proxy: ResolvedProxy,
  target: { host: string; port: number },
  timeoutMs = PROXY_TEST_TIMEOUT_MS,
): Promise<ProxyTestResult> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const stages: ProxyTestStage[] = [];
  const base = {
    target,
    proxy: { host: proxy.host, port: proxy.port },
  };
  const fail = (
    stage: ProxyTestStage,
    code: string,
    message: string,
    reachable: boolean,
    authenticated: boolean,
  ): ProxyTestResult => {
    stages.push(stage);
    for (const id of ["tcp", "greeting", "connect"] as const) {
      if (!stages.some((s) => s.id === id)) {
        stages.push({
          id,
          label: labelFor(id),
          status: "skipped",
          message: "Not attempted",
        });
      }
    }
    return {
      ok: false,
      reachable,
      authenticated,
      connected: false,
      latencyMs: Date.now() - startedAt,
      ...base,
      stages,
      error: { code, message },
    };
  };

  // Stage 1: TCP to proxy.
  const tcpStart = Date.now();
  let socket: Socket;
  try {
    socket = await new Promise<Socket>((resolve, reject) => {
      const remaining = Math.max(1, deadline - Date.now());
      const s = connect({ host: proxy.host, port: proxy.port });
      const timer = setTimeout(() => {
        s.destroy();
        reject(
          new MeridianError(
            "TIMEOUT",
            `No route to proxy at ${proxy.host}:${proxy.port} (connection timed out)`,
          ),
        );
      }, remaining);
      s.once("error", (err) => {
        clearTimeout(timer);
        reject(
          new MeridianError(
            "NETWORK",
            `No route to proxy at ${proxy.host}:${proxy.port} (${err.message})`,
          ),
        );
      });
      s.once("connect", () => {
        clearTimeout(timer);
        resolve(s);
      });
    });
  } catch (error) {
    const e =
      error instanceof MeridianError
        ? error
        : new MeridianError(
            "NETWORK",
            `No route to proxy at ${proxy.host}:${proxy.port}`,
          );
    return fail(
      stageFail("tcp", labelFor("tcp"), e.message, Date.now() - tcpStart),
      e.code,
      e.message,
      false,
      false,
    );
  }

  return runStages(
    socket,
    proxy,
    target,
    startedAt,
    deadline,
    stages,
    fail,
    tcpStart,
    base,
  );
}

function labelFor(id: ProxyTestStage["id"]): string {
  if (id === "tcp") return "TCP connection to proxy";
  if (id === "greeting") return "SOCKS greeting and authentication";
  return "CONNECT to target";
}

async function runStages(
  socket: Socket,
  proxy: ResolvedProxy,
  target: { host: string; port: number },
  startedAt: number,
  deadline: number,
  stages: ProxyTestStage[],
  fail: (
    stage: ProxyTestStage,
    code: string,
    message: string,
    reachable: boolean,
    authenticated: boolean,
  ) => ProxyTestResult,
  tcpStart: number,
  base: {
    target: { host: string; port: number };
    proxy: { host: string; port: number };
  },
): Promise<ProxyTestResult> {
  let buffer = Buffer.alloc(0);
  const waitFor = (n: number, stageStart: number): Promise<Buffer> =>
    new Promise<Buffer>((resolveWait, rejectWait) => {
      const timer = setTimeout(
        () => {
          cleanup();
          rejectWait(new Error("timeout"));
        },
        Math.max(1, deadline - Date.now()),
      );
      const onData = (chunk: Buffer): void => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length >= n) {
          cleanup();
          const out = Buffer.from(buffer.subarray(0, n));
          buffer = buffer.subarray(n);
          resolveWait(out);
        }
      };
      const onError = (err: Error): void => {
        cleanup();
        rejectWait(err);
      };
      const onClose = (): void => {
        cleanup();
        rejectWait(new Error("closed"));
      };
      const cleanup = (): void => {
        clearTimeout(timer);
        socket.off("data", onData);
        socket.off("error", onError);
        socket.off("close", onClose);
        void stageStart;
      };
      socket.on("data", onData);
      socket.on("error", onError);
      socket.on("close", onClose);
      if (buffer.length >= n) {
        const out = Buffer.from(buffer.subarray(0, n));
        buffer = buffer.subarray(n);
        cleanup();
        resolveWait(out);
      }
    });

  try {
    stages.push({
      id: "tcp",
      label: labelFor("tcp"),
      status: "ok",
      durationMs: Date.now() - tcpStart,
    });

    // Stage 2: greeting + optional username/password auth.
    const greetingStart = Date.now();
    const methods = proxy.username
      ? Buffer.from([0x05, 0x02, 0x00, 0x02])
      : Buffer.from([0x05, 0x01, 0x00]);
    socket.write(methods);
    let reply: Buffer;
    try {
      reply = await waitFor(2, greetingStart);
    } catch {
      socket.destroy();
      return fail(
        stageFail(
          "greeting",
          labelFor("greeting"),
          "Proxy closed the connection during the SOCKS greeting",
          Date.now() - greetingStart,
        ),
        "NETWORK",
        "Proxy closed the connection during the SOCKS greeting",
        true,
        false,
      );
    }
    if (reply[0] !== 0x05) {
      socket.destroy();
      return fail(
        stageFail(
          "greeting",
          labelFor("greeting"),
          "Host at the proxy address is not a SOCKS5 proxy",
          Date.now() - greetingStart,
        ),
        "NETWORK",
        `Host at ${proxy.host}:${proxy.port} did not speak SOCKS5`,
        true,
        false,
      );
    }
    const method = reply[1]!;
    if (method === 0xff) {
      socket.destroy();
      return fail(
        stageFail(
          "greeting",
          labelFor("greeting"),
          "Proxy refused the credentials (no acceptable authentication method)",
          Date.now() - greetingStart,
        ),
        "AUTH_FAILED",
        "Proxy refused the credentials (no acceptable authentication method)",
        true,
        false,
      );
    }
    if (method === 0x02) {
      const uname = Buffer.from(proxy.username, "utf8");
      const passwd = Buffer.from(proxy.password ?? "", "utf8");
      socket.write(
        Buffer.concat([
          Buffer.from([0x01, uname.length]),
          uname,
          Buffer.from([passwd.length]),
          passwd,
        ]),
      );
      let authReply: Buffer;
      try {
        authReply = await waitFor(2, greetingStart);
      } catch {
        socket.destroy();
        return fail(
          stageFail(
            "greeting",
            labelFor("greeting"),
            "Proxy closed the connection during authentication",
            Date.now() - greetingStart,
          ),
          "NETWORK",
          "Proxy closed the connection during authentication",
          true,
          false,
        );
      }
      if (authReply[1] !== 0x00) {
        socket.destroy();
        return fail(
          stageFail(
            "greeting",
            labelFor("greeting"),
            "Proxy refused the credentials",
            Date.now() - greetingStart,
          ),
          "AUTH_FAILED",
          "Proxy refused the credentials",
          true,
          false,
        );
      }
    } else if (method !== 0x00) {
      socket.destroy();
      return fail(
        stageFail(
          "greeting",
          labelFor("greeting"),
          `Proxy selected an unsupported authentication method (${method})`,
          Date.now() - greetingStart,
        ),
        "UNSUPPORTED",
        "Proxy selected an unsupported authentication method",
        true,
        false,
      );
    }
    stages.push({
      id: "greeting",
      label: labelFor("greeting"),
      status: "ok",
      durationMs: Date.now() - greetingStart,
    });

    // Stage 3: CONNECT.
    const connectStart = Date.now();
    socket.write(buildConnectRequest(target.host, target.port));
    // Reply header: VER REP RSV ATYP, then address + port depending on ATYP.
    let head: Buffer;
    try {
      head = await waitFor(4, connectStart);
    } catch {
      socket.destroy();
      return fail(
        stageFail(
          "connect",
          labelFor("connect"),
          "Proxy closed the connection instead of reaching the target",
          Date.now() - connectStart,
        ),
        "NETWORK",
        "Proxy closed the connection instead of reaching the target",
        true,
        true,
      );
    }
    const rep = head[1]!;
    const atyp = head[3]!;
    const addrLen = atyp === 0x01 ? 4 : atyp === 0x04 ? 16 : atyp === 0x03 ? null : 0;
    try {
      if (addrLen === null) {
        const lenBuf = await waitFor(1, connectStart);
        await waitFor(lenBuf[0]! + 2, connectStart);
      } else if (addrLen > 0) {
        await waitFor(addrLen + 2, connectStart);
      }
    } catch {
      // Reply address incomplete; REP above still decides the outcome.
    }
    if (rep !== 0x00) {
      const detail = REP_MESSAGES[rep] ?? `SOCKS error ${rep}`;
      socket.destroy();
      const message = detail.includes("could not reach")
        ? `Proxy could not reach target ${target.host}:${target.port} — ${detail}`
        : `Proxy could not reach target ${target.host}:${target.port}: ${detail}`;
      return fail(
        stageFail("connect", labelFor("connect"), message, Date.now() - connectStart),
        "NETWORK",
        message,
        true,
        true,
      );
    }
    stages.push({
      id: "connect",
      label: labelFor("connect"),
      status: "ok",
      durationMs: Date.now() - connectStart,
    });
    socket.destroy();
    return {
      ok: true,
      reachable: true,
      authenticated: true,
      connected: true,
      latencyMs: Date.now() - startedAt,
      ...base,
      stages,
    };
  } catch (error) {
    socket.destroy();
    const message = error instanceof Error ? error.message : String(error);
    return fail(
      stageFail("greeting", labelFor("greeting"), message, Date.now() - tcpStart),
      "NETWORK",
      message,
      true,
      false,
    );
  }
}

function buildConnectRequest(host: string, port: number): Buffer {
  const ipVersion = isIP(host);
  let addr: Buffer;
  if (ipVersion === 4) {
    addr = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x01]),
      Buffer.from(host.split(".").map((p) => Number(p))),
    ]);
  } else if (ipVersion === 6) {
    // IPv6 domain form is avoided; encode as domain would also work for most
    // servers, but use ATYP=0x04 with expanded bytes when parseable simply.
    const domain = Buffer.from(host, "utf8");
    addr = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03, domain.length]),
      domain,
    ]);
  } else {
    const domain = Buffer.from(host, "utf8");
    addr = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, 0x03, domain.length]),
      domain,
    ]);
  }
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port, 0);
  return Buffer.concat([addr, portBuf]);
}
