import { z } from "zod";
import { IPC } from "../../shared/ipc";
import type { KnownHostSnapshot } from "../../shared/types";
import { hostKeyAcceptSchema, hostKeyRemoveSchema } from "../../shared/schemas";
import type { KnownHost } from "../../shared/types";
import { acceptHostKey, hostKeyRecordKey, removeHostKey } from "../ssh/host-keys";
import { fingerprintOfBlob, keyTypeOfBlob, parseHostKeyBlob } from "../ssh/keys";
import { MeridianError } from "../../shared/ipc";
import { broadcast, registerHandler, type IpcContext } from "./index";

const voidSchema = z.void();

function toSnapshot(known: KnownHost): KnownHostSnapshot {
  return {
    host: known.host,
    port: known.port,
    keyType: known.keyType,
    fingerprint: known.fingerprint,
    addedAt: known.addedAt,
  };
}

function listKnownHosts(ctx: IpcContext): KnownHostSnapshot[] {
  return Object.values(ctx.store.data.knownHosts).map(toSnapshot);
}

function broadcastHostKeysChanged(ctx: IpcContext): void {
  broadcast({ type: "hostkeys:changed", knownHosts: listKnownHosts(ctx) });
}

export function registerHostKeysIpc(ctx: IpcContext): void {
  const logger = ctx.logger;

  registerHandler(IPC.hostKeysList, voidSchema, () => listKnownHosts(ctx), { logger });

  registerHandler(
    IPC.hostKeysAccept,
    hostKeyAcceptSchema,
    ({ hostKey, replace }) => {
      // Never trust the renderer's fingerprint/publicKey strings: recompute
      // both from the blob in main, and store only the recomputed values.
      // A compromised/buggy renderer must not be able to make a future
      // connection trust a key it never actually verified.
      const parts = hostKey.publicKey.trim().split(/\s+/);
      const blob = parts[1] ? Buffer.from(parts[1], "base64") : Buffer.alloc(0);
      let canonical;
      try {
        canonical = parseHostKeyBlob(blob, hostKey.host, hostKey.port);
      } catch {
        throw new MeridianError(
          "VALIDATION",
          "Host key publicKey is not a valid SSH public key blob",
        );
      }
      if (
        parts[0] !== canonical.keyType ||
        hostKey.keyType !== canonical.keyType ||
        hostKey.fingerprint !== fingerprintOfBlob(blob) ||
        keyTypeOfBlob(blob) !== canonical.keyType
      ) {
        throw new MeridianError(
          "VALIDATION",
          "Host key fingerprint/type does not match its public key",
        );
      }
      let snapshot: KnownHostSnapshot | null = null;
      ctx.store.update((draft) => {
        const next = acceptHostKey(draft, canonical, replace);
        draft.knownHosts = next;
        const key = hostKeyRecordKey(canonical.host, canonical.port, canonical.keyType);
        snapshot = toSnapshot(next[key]!);
      });
      ctx.store.flush();
      broadcastHostKeysChanged(ctx);
      return snapshot!;
    },
    { logger },
  );

  registerHandler(
    IPC.hostKeysRemove,
    hostKeyRemoveSchema,
    ({ host, port, keyType }) => {
      let removed = false;
      ctx.store.update((draft) => {
        const result = removeHostKey(draft, host, port, keyType);
        draft.knownHosts = result.knownHosts;
        removed = result.removed;
      });
      ctx.store.flush();
      broadcastHostKeysChanged(ctx);
      return { removed };
    },
    { logger },
  );
}
