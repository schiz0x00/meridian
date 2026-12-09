import { useEffect, useRef, useState } from "react";
import { Eye, EyeOff, Lock, Power } from "lucide-react";
import { APP_NAME } from "@shared/constants";
import { api, toMeridianError } from "../../api/client";
import { lockoutMessage } from "../../lib/security";
import { useLockStore } from "../../state/lock";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { OrbitalMark } from "../ui/OrbitalMark";
import { WindowDots } from "./Titlebar";

/**
 * The lock screen (T8d). Rendered in place of the whole shell while locked:
 * only the window frame (working window controls) and this form exist in the
 * DOM — no sidebar, page titles, counts or toasts.
 */
export function LockScreen() {
  const retryUntil = useLockStore((s) => s.retryUntil);
  const unlock = useLockStore((s) => s.unlock);

  const [passcode, setPasscode] = useState("");
  const [show, setShow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const inputRef = useRef<HTMLInputElement | null>(null);

  // The lock store converts retryAfterMs into an absolute deadline.
  const retryMs = Math.max(0, retryUntil - now);
  const lockedOut = retryMs > 0;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  // Tick the countdown once a second while a lockout is running.
  useEffect(() => {
    if (!lockedOut) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [lockedOut]);

  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy || lockedOut) return;
    setBusy(true);
    setError(null);
    try {
      const result = await unlock(passcode);
      if (!result.ok) {
        setPasscode("");
        if (result.retryAfterMs && result.retryAfterMs > 0) {
          setNow(Date.now());
          setError(null);
        } else {
          setError("Incorrect passcode. Try again.");
        }
        inputRef.current?.focus();
      }
      // On success the lock store flips to unlocked and App.tsx reloads.
    } catch (err) {
      setError(toMeridianError(err).message);
      setPasscode("");
      inputRef.current?.focus();
    } finally {
      setBusy(false);
    }
  };

  const quit = async (): Promise<void> => {
    try {
      await api.quit();
    } catch {
      // Nothing else sensible to do from the lock screen.
    }
  };

  return (
    <div className="lock-screen" data-testid="lock-screen">
      <header className="lock-screen__frame app-drag">
        {/* Window controls on the left, same side as the normal title bar. */}
        <span className="app-no-drag">
          <WindowDots />
        </span>
        <span className="lock-screen__frame-brand app-no-drag">
          <OrbitalMark size={18} />
          <span>{APP_NAME}</span>
        </span>
      </header>

      <main className="lock-screen__body">
        <form className="lock-screen__card" onSubmit={(e) => void submit(e)}>
          <span className="lock-screen__mark" aria-hidden="true">
            <OrbitalMark size={56} />
          </span>
          <h1 className="lock-screen__title">Meridian is locked</h1>
          <p className="lock-screen__subtitle muted">
            Enter your passcode to continue.
          </p>

          <label className="field__label" htmlFor="lock-passcode">
            Passcode
          </label>
          <div className="lock-screen__field">
            <Input
              ref={inputRef}
              id="lock-passcode"
              data-testid="lock-passcode-input"
              type={show ? "text" : "password"}
              value={passcode}
              onChange={(e) => setPasscode(e.target.value)}
              autoComplete="current-password"
              disabled={lockedOut || busy}
              invalid={Boolean(error)}
              aria-describedby={error ? "lock-error" : undefined}
            />
            <button
              type="button"
              className="lock-screen__toggle"
              onClick={() => setShow((v) => !v)}
              aria-label={show ? "Hide passcode" : "Show passcode"}
              aria-pressed={show}
              data-testid="lock-toggle-visibility"
            >
              {show ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </div>

          {lockedOut && (
            <p
              className="lock-screen__countdown"
              role="status"
              data-testid="lock-countdown"
            >
              Too many incorrect attempts. {lockoutMessage(retryMs)}
            </p>
          )}
          {error && (
            <p
              className="lock-screen__error"
              role="alert"
              id="lock-error"
              data-testid="lock-error"
            >
              {error}
            </p>
          )}

          <Button
            type="submit"
            variant="primary"
            block
            loading={busy}
            disabled={lockedOut || passcode.length === 0}
            leftIcon={<Lock size={15} aria-hidden="true" />}
            data-testid="lock-unlock-button"
          >
            {lockedOut ? "Unlock unavailable" : "Unlock"}
          </Button>

          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => void quit()}
            leftIcon={<Power size={14} aria-hidden="true" />}
            data-testid="lock-quit-button"
          >
            Quit Meridian
          </Button>
        </form>
      </main>
    </div>
  );
}
