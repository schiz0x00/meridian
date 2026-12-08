import { MeridianError } from "../../shared/ipc";
import type { HostKeyInfo, KnownHost, PersistedState } from "../../shared/types";
import { parseHostKeyBlob } from "./keys";

/* -------------------------------------------------------------------------- */
/* Known-hosts store shape                                                     */
/* -------------------------------------------------------------------------- */

/** Minimal shape needed for host-key verification. */
export interface KnownHostsState {
  knownHosts: Record<string, KnownHost>;
}

export type HostKeyVerification =
  | { status: "trusted"; info: HostKeyInfo }
  | { status: "unknown"; info: HostKeyInfo }
  | { status: "mismatch"; info: HostKeyInfo };

/**
 * `${host}:${port}:${keyType}` — the persisted known-hosts key.
 * Host is trimmed/lowercased (DNS is case-insensitive) so the same host
 * can't be recorded under two spellings. Callers must still cross-check
 * the stored record's fields (see verifyHostKey): the `:`-joined form is
 * ambiguous for IPv6 hosts containing colons.
 */
export function hostKeyRecordKey(host: string, port: number, keyType: string): string {
  return `${host.trim().toLowerCase()}:${port}:${keyType}`;
}

/* -------------------------------------------------------------------------- */
/* Pure verification helpers                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Verify a raw host-key blob against persisted known hosts.
 * Never mutates `state`; never auto-accepts an unknown key.
 */
export function verifyHostKey(
  state: KnownHostsState | PersistedState,
  host: string,
  port: number,
  blob: Buffer,
): HostKeyVerification {
  const info = parseHostKeyBlob(blob, host, port);
  const key = hostKeyRecordKey(host, port, info.keyType);
  const known = state.knownHosts?.[key];
  if (!known) return { status: "unknown", info };
  // Cross-check fields: a crafted host containing ':' could collide in the
  // record key with a different (host, port, type) triple. Never trust a
  // record whose stored fields don't exactly describe this endpoint.
  const fieldsMatch =
    known.host.trim().toLowerCase() === host.trim().toLowerCase() &&
    known.port === port &&
    known.keyType === info.keyType;
  if (!fieldsMatch) return { status: "mismatch", info };
  if (known.fingerprint === info.fingerprint) return { status: "trusted", info };
  return { status: "mismatch", info };
}

/**
 * Record an accepted host key. Throws CONFLICT if a different key is already
 * recorded for `${host}:${port}:${keyType}` and `replace` is not set.
 * Returns the next knownHosts map (does not mutate `state`).
 */
export function acceptHostKey(
  state: KnownHostsState | PersistedState,
  info: HostKeyInfo,
  replace: boolean,
): Record<string, KnownHost> {
  const next: Record<string, KnownHost> = { ...(state.knownHosts ?? {}) };
  const key = hostKeyRecordKey(info.host, info.port, info.keyType);
  const existing = next[key];
  if (existing && existing.fingerprint !== info.fingerprint && !replace) {
    throw new MeridianError(
      "CONFLICT",
      `A different ${info.keyType} key is already trusted for ${info.host}:${info.port}; ` +
        "explicitly replace it to accept the new key.",
      { existing, incoming: info },
    );
  }
  next[key] = {
    host: info.host,
    port: info.port,
    keyType: info.keyType,
    fingerprint: info.fingerprint,
    addedAt: new Date().toISOString(),
  };
  return next;
}

/** Remove a known host key. Returns the next map plus whether anything was removed. */
export function removeHostKey(
  state: KnownHostsState | PersistedState,
  host: string,
  port: number,
  keyType: string,
): { knownHosts: Record<string, KnownHost>; removed: boolean } {
  const key = hostKeyRecordKey(host, port, keyType);
  const current = state.knownHosts ?? {};
  if (!(key in current)) {
    return { knownHosts: { ...current }, removed: false };
  }
  const next = { ...current };
  delete next[key];
  return { knownHosts: next, removed: true };
}
