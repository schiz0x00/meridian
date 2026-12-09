import { z } from "zod";
import { IPC, MeridianError } from "../../shared/ipc";
import {
  SECRETS_PASSPHRASE_MIN_LENGTH,
  secretsChangePassphraseSchema,
  secretsUnlockSchema,
} from "../../shared/schemas";
import type { SecretsStatus, SecretsUnlockResult } from "../../shared/types";
import { broadcast, registerHandler, type IpcContext } from "./index";

const voidSchema = z.void();

/**
 * Secret-store passphrase IPC (T12a).
 *
 * Composition with the app lock: the secret store is unlocked FIRST. The
 * app-lock passcode hash lives in its own `lock.json` (lock-service.ts),
 * not in the secret store, so a passphrase unlock neither needs nor
 * disturbs it — after `secrets:unlock` succeeds, an app-locked app still
 * shows its lock screen and still verifies against `lock.json`.
 * `secrets:status`/`secrets:unlock` are on both central allow-lists
 * (lock/gating.ts) so they work while either lock is engaged; the unlock
 * handler itself refuses with FORBIDDEN once the store is unlocked or the
 * mode is not `passphrase` (status stays readable in those states).
 *
 * Passphrases travel renderer -> main only and are never returned, logged
 * or audited (the audit descriptors for these channels read no values).
 */
export function secretsStatusOf(ctx: IpcContext): SecretsStatus {
  const secrets = ctx.secrets;
  const status: SecretsStatus = {
    mode: secrets.mode,
    locked: secrets.needsUnlock(),
    initialized: secrets.isInitialized(),
  };
  const backend = secrets.storageBackend;
  if (backend !== undefined) status.backend = backend;
  const retryAfterMs = secrets.unlockRetryAfterMs();
  if (retryAfterMs > 0) status.retryAfterMs = retryAfterMs;
  return status;
}

function assertPassphraseModeLocked(ctx: IpcContext): void {
  if (ctx.secrets.mode !== "passphrase") {
    throw new MeridianError("FORBIDDEN", "Secret store does not use a passphrase");
  }
  if (!ctx.secrets.needsUnlock()) {
    throw new MeridianError("FORBIDDEN", "Secret store is already unlocked");
  }
}

/**
 * Resume startup work that read secrets while the store was locked:
 * metrics timers already retry on their own, but an explicit refresh
 * clears their failure backoff; auto-start tunnels that failed at launch
 * are started again (running tunnels are skipped by the service); the
 * tray re-reads its snapshots via the onSecretsUnlocked hook; assistant
 * providers resolve their API keys lazily per request, so they work as
 * soon as the store unlocks. The `secrets:state` event makes the renderer
 * re-read bootstrap.
 */
function resumeAfterUnlock(ctx: IpcContext): void {
  broadcast({ type: "secrets:state", status: secretsStatusOf(ctx) });
  try {
    ctx.onSecretsUnlocked?.();
  } catch {
    // Best effort: tray refresh must never break the unlock.
  }
  void ctx.metricsService?.refresh().catch(() => undefined);
  void ctx.tunnelService?.startAutoStart().catch(() => undefined);
}

export function registerSecretsIpc(ctx: IpcContext): void {
  const logger = ctx.logger;

  registerHandler(IPC.secretsStatus, voidSchema, () => secretsStatusOf(ctx), {
    logger,
  });

  registerHandler(
    IPC.secretsUnlock,
    secretsUnlockSchema,
    ({ passphrase }): SecretsUnlockResult => {
      assertPassphraseModeLocked(ctx);
      // First run establishes the passphrase: enforce the minimum here too,
      // so no caller can create a store a later screen would reject.
      if (
        !ctx.secrets.isInitialized() &&
        passphrase.length < SECRETS_PASSPHRASE_MIN_LENGTH
      ) {
        throw new MeridianError(
          "VALIDATION",
          `Passphrase must be at least ${SECRETS_PASSPHRASE_MIN_LENGTH} characters`,
        );
      }
      const result = ctx.secrets.tryUnlock(passphrase);
      if (result.ok) {
        logger.info("Secret store unlocked");
        resumeAfterUnlock(ctx);
      }
      return result;
    },
    { logger },
  );

  registerHandler(
    IPC.secretsChangePassphrase,
    secretsChangePassphraseSchema,
    ({ current, next }): SecretsUnlockResult => {
      if (ctx.secrets.mode !== "passphrase") {
        throw new MeridianError("FORBIDDEN", "Secret store does not use a passphrase");
      }
      if (next.length < SECRETS_PASSPHRASE_MIN_LENGTH) {
        throw new MeridianError(
          "VALIDATION",
          `Passphrase must be at least ${SECRETS_PASSPHRASE_MIN_LENGTH} characters`,
        );
      }
      // Wrong current passphrase is ok:false, not an exception. While the
      // store is locked the central gate refuses this channel outright.
      const ok = ctx.secrets.changePassphrase(current, next);
      return ok ? { ok: true } : { ok: false };
    },
    { logger },
  );
}
