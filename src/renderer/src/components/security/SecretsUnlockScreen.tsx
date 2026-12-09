import { useEffect, useRef, useState } from "react";
import { KeyRound, Lock, Power } from "lucide-react";
import { APP_NAME } from "@shared/constants";
import { api, toMeridianError } from "../../api/client";
import { lockoutMessage } from "../../lib/security";
import { useSecretsStore } from "../../state/secrets";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { Input } from "../ui/Input";
import { OrbitalMark } from "../ui/OrbitalMark";

const MIN_LENGTH = 8;

/**
 * Secret-store passphrase screen (T12a). Shown in place of the whole shell
 * (before the app-lock screen) whenever the store needs a passphrase:
 * first run creates one (entered twice, at least 8 characters, with the
 * no-recovery warning); later runs unlock with it. Rendered in the lock
 * screen's style: same draggable top strip, no app-drawn window buttons.
 */
export function SecretsUnlockScreen() {
  const status = useSecretsStore((s) => s.status);
  const retryUntil = useSecretsStore((s) => s.retryUntil);
  const unlock = useSecretsStore((s) => s.unlock);

  const createMode = status?.initialized === false;

  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [lengthError, setLengthError] = useState<string | null>(null);
  const [mismatchError, setMismatchError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const firstRef = useRef<HTMLInputElement | null>(null);

  const retryMs = Math.max(0, retryUntil - now);
  const lockedOut = retryMs > 0 && !createMode;

  useEffect(() => {
    firstRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!lockedOut) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [lockedOut]);

  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy || lockedOut) return;
    setLengthError(null);
    setMismatchError(null);
    setError(null);
    if (createMode) {
      if (passphrase.length < MIN_LENGTH) {
        setLengthError(`Passphrase must be at least ${MIN_LENGTH} characters.`);
        firstRef.current?.focus();
        return;
      }
      if (confirm !== passphrase) {
        setMismatchError("Passphrases do not match.");
        return;
      }
    } else if (passphrase.length === 0) {
      setError("Enter your passphrase.");
      return;
    }
    // Capture, then clear component state before the async call so the
    // passphrase never lingers in state after submit.
    const value = passphrase;
    setPassphrase("");
    setConfirm("");
    setBusy(true);
    try {
      const result = await unlock(value);
      if (!result.ok) {
        if (result.retryAfterMs && result.retryAfterMs > 0) {
          setNow(Date.now());
        } else if (!createMode) {
          setError("Wrong passphrase. Try again.");
        }
        firstRef.current?.focus();
      }
      // On success the store flips to unlocked and App.tsx continues.
    } catch (err) {
      setError(toMeridianError(err).message);
      firstRef.current?.focus();
    } finally {
      setBusy(false);
    }
  };

  const quit = async (): Promise<void> => {
    try {
      await api.quit();
    } catch {
      // Nothing else sensible to do from this screen.
    }
  };

  return (
    <div className="lock-screen" data-testid="secrets-unlock-screen">
      <header className="lock-screen__frame app-drag">
        <span className="lock-screen__frame-brand app-no-drag">
          <OrbitalMark size={18} />
          <span>{APP_NAME}</span>
        </span>
      </header>

      <main className="lock-screen__body">
        <form className="lock-screen__card" onSubmit={(e) => void submit(e)} noValidate>
          <span className="lock-screen__mark" aria-hidden="true">
            <OrbitalMark size={56} />
          </span>
          <h1 className="lock-screen__title">
            {createMode ? "Create a passphrase" : "Unlock your secrets"}
          </h1>
          <p className="lock-screen__subtitle muted">
            {createMode
              ? "This computer has no usable OS keychain, so your saved credentials are protected by a passphrase instead."
              : "Enter your passphrase to continue."}
          </p>

          {createMode && (
            <p
              className="secrets-screen__warning"
              role="note"
              data-testid="secrets-create-warning"
            >
              This passphrase cannot be recovered. If you forget it, your saved
              credentials are lost.
            </p>
          )}

          <Field
            label={createMode ? "Passphrase" : "Passphrase"}
            help={createMode ? `At least ${MIN_LENGTH} characters.` : undefined}
            error={lengthError}
          >
            {(p) => (
              <Input
                {...p}
                ref={firstRef}
                type="password"
                autoComplete={createMode ? "new-password" : "current-password"}
                value={passphrase}
                onChange={(e) => setPassphrase(e.target.value)}
                disabled={lockedOut || busy}
                invalid={Boolean(lengthError || error)}
                data-testid="secrets-passphrase-input"
              />
            )}
          </Field>

          {createMode && (
            <Field label="Confirm passphrase" error={mismatchError}>
              {(p) => (
                <Input
                  {...p}
                  type="password"
                  autoComplete="new-password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  disabled={busy}
                  invalid={Boolean(mismatchError)}
                  data-testid="secrets-confirm-input"
                />
              )}
            </Field>
          )}

          {lockedOut && (
            <p
              className="lock-screen__countdown"
              role="status"
              data-testid="secrets-countdown"
            >
              Too many incorrect attempts. {lockoutMessage(retryMs)}
            </p>
          )}
          {error && (
            <p className="lock-screen__error" role="alert" data-testid="secrets-error">
              {error}
            </p>
          )}

          <Button
            type="submit"
            variant="primary"
            block
            loading={busy}
            disabled={lockedOut || passphrase.length === 0}
            leftIcon={
              createMode ? (
                <KeyRound size={15} aria-hidden="true" />
              ) : (
                <Lock size={15} aria-hidden="true" />
              )
            }
            data-testid={createMode ? "secrets-create-button" : "secrets-unlock-button"}
          >
            {lockedOut
              ? "Unlock unavailable"
              : createMode
                ? "Create passphrase"
                : "Unlock"}
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void quit()}
            leftIcon={<Power size={14} aria-hidden="true" />}
            data-testid="secrets-quit-button"
          >
            Quit Meridian
          </Button>
        </form>
      </main>
    </div>
  );
}
