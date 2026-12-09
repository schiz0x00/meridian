import { useState } from "react";
import { KeyRound, Lock, Trash2 } from "lucide-react";
import { api, toMeridianError } from "../../api/client";
import {
  secretStrength,
  secretStrengthLabel,
  validatePasscodeForm,
  type PasscodeFormErrors,
} from "../../lib/security";
import { useAppStore } from "../../state/app";
import { useLockStore } from "../../state/lock";
import { useUiStore } from "../../state/ui";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";

const AUTO_LOCK_OPTIONS = [
  { value: "0", label: "Off" },
  { value: "1", label: "After 1 minute" },
  { value: "5", label: "After 5 minutes" },
  { value: "15", label: "After 15 minutes" },
  { value: "30", label: "After 30 minutes" },
  { value: "60", label: "After 60 minutes" },
];

/**
 * Security section body (T8d): passcode set/change/remove, auto-lock options
 * and a plain statement of what the lock does and does not protect.
 */
export function PasscodeSettings() {
  const settings = useAppStore((s) => s.snapshot?.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const secrets = useAppStore((s) => s.snapshot?.secrets);
  const lockStatus = useLockStore((s) => s.status);
  const applyLockStatus = useLockStore((s) => s.applyStatus);
  const lockNow = useLockStore((s) => s.lockNow);
  const pushToast = useUiStore((s) => s.pushToast);
  const requestConfirm = useUiStore((s) => s.requestConfirm);

  const enabled = Boolean(lockStatus?.enabled);

  const [newPasscode, setNewPasscode] = useState("");
  const [confirmPasscode, setConfirmPasscode] = useState("");
  const [currentPasscode, setCurrentPasscode] = useState("");
  const [removeCurrent, setRemoveCurrent] = useState("");
  const [errors, setErrors] = useState<PasscodeFormErrors>({});
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [removeBusy, setRemoveBusy] = useState(false);
  /* T12a: change-passphrase form state (passphrase mode only). */
  const [changeCurrent, setChangeCurrent] = useState("");
  const [changeNext, setChangeNext] = useState("");
  const [changeConfirm, setChangeConfirm] = useState("");
  const [changeErrors, setChangeErrors] = useState<{
    current?: string;
    next?: string;
    confirm?: string;
  }>({});
  const [changeFormError, setChangeFormError] = useState<string | null>(null);
  const [changeSuccess, setChangeSuccess] = useState<string | null>(null);
  const [changeBusy, setChangeBusy] = useState(false);

  if (!settings) return null;
  const security = settings.security;
  const strength = secretStrength(newPasscode);

  const submitPasscode = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    const validation = validatePasscodeForm({
      current: enabled ? currentPasscode : undefined,
      next: newPasscode,
      confirm: confirmPasscode,
      requireCurrent: enabled,
    });
    setErrors(validation);
    setFormError(null);
    if (Object.keys(validation).length > 0) return;

    setBusy(true);
    try {
      const status = enabled
        ? await api.lockSetPasscode({ current: currentPasscode, next: newPasscode })
        : await api.lockSetPasscode({ next: newPasscode });
      applyLockStatus(status);
      setNewPasscode("");
      setConfirmPasscode("");
      setCurrentPasscode("");
      setErrors({});
      pushToast({
        kind: "success",
        title: enabled ? "Passcode changed" : "Passcode set",
        message: enabled
          ? "Your new passcode is active."
          : "Meridian will lock when idle, on minimize (if enabled), or via Lock now.",
      });
    } catch (error) {
      const err = toMeridianError(error);
      if (/current passcode/i.test(err.message)) {
        setErrors({ current: err.message });
      } else {
        setFormError(err.message);
      }
    } finally {
      setBusy(false);
    }
  };

  const submitRemove = async (): Promise<void> => {
    setRemoveError(null);
    if (removeCurrent.length === 0) {
      setRemoveError("Enter your current passcode to remove it.");
      return;
    }
    const ok = await requestConfirm({
      title: "Remove passcode",
      message:
        "The app lock will be turned off. Meridian will no longer lock when idle, when minimised, or on startup, and anyone with access to this unlocked app can use your saved servers and keys. Your stored secrets stay encrypted at rest exactly as before.",
      confirmLabel: "Remove passcode",
      destructive: true,
    });
    if (!ok) return;

    setRemoveBusy(true);
    try {
      const status = await api.lockRemovePasscode(removeCurrent);
      applyLockStatus(status);
      setRemoveCurrent("");
      pushToast({ kind: "success", title: "Passcode removed" });
    } catch (error) {
      setRemoveError(toMeridianError(error).message);
    } finally {
      setRemoveBusy(false);
    }
  };

  const secretsModeLabel =
    secrets?.mode === "passphrase"
      ? "Passphrase"
      : secrets?.mode === "safeStorage"
        ? "OS keychain"
        : "a test key";

  const submitChangePassphrase = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    const errs: { current?: string; next?: string; confirm?: string } = {};
    if (changeCurrent.length === 0) {
      errs.current = "Enter your current passphrase.";
    }
    if (changeNext.length < 8) {
      errs.next = "Passphrase must be at least 8 characters.";
    }
    if (changeConfirm !== changeNext) {
      errs.confirm = "Passphrases do not match.";
    }
    setChangeErrors(errs);
    setChangeFormError(null);
    setChangeSuccess(null);
    if (Object.keys(errs).length > 0) return;

    const input = { current: changeCurrent, next: changeNext };
    // Clear component state after submit; the values live only for the call.
    setChangeCurrent("");
    setChangeNext("");
    setChangeConfirm("");
    setChangeBusy(true);
    try {
      const result = await api.secretsChangePassphrase(input);
      if (!result.ok) {
        setChangeErrors({ current: "Current passphrase is incorrect." });
      } else {
        setChangeSuccess("Passphrase changed. Use it next time you unlock.");
        pushToast({ kind: "success", title: "Passphrase changed" });
      }
    } catch (error) {
      const err = toMeridianError(error);
      if (err.code === "VALIDATION") {
        setChangeErrors({ next: err.message });
      } else {
        setChangeFormError(err.message);
      }
    } finally {
      setChangeBusy(false);
    }
  };

  return (
    <div className="settings-form security-settings">
      <p className="security-settings__about">
        The passcode locks the running app: while locked, no page, server data or saved
        secret is accessible from the interface, and the app starts locked on launch. It
        is an access gate for this session only — it does not add encryption to the data
        files, which keep their existing protection, so it cannot stop someone who can
        read this computer&apos;s files while Meridian is closed. Use an encrypted
        backup passphrase to protect a backup in transit or at rest elsewhere.
      </p>

      <p className="security-settings__about" data-testid="security-secrets-mode">
        Saved credentials are protected by: {secretsModeLabel}
        {secrets?.mode === "passphrase"
          ? " — you enter it each time Meridian starts."
          : secrets?.mode === "safeStorage"
            ? " — your operating system protects them automatically."
            : "."}
      </p>

      <form onSubmit={(e) => void submitPasscode(e)} noValidate>
        <h3 className="security-settings__subhead">
          {enabled ? "Change passcode" : "Set a passcode"}
        </h3>

        {enabled && (
          <Field label="Current passcode" error={errors.current ?? null}>
            {(p) => (
              <Input
                {...p}
                type="password"
                autoComplete="current-password"
                value={currentPasscode}
                onChange={(e) => setCurrentPasscode(e.target.value)}
                data-testid="security-current-passcode"
              />
            )}
          </Field>
        )}

        <Field
          label={enabled ? "New passcode" : "Passcode"}
          help="6–128 characters."
          error={errors.next ?? null}
        >
          {(p) => (
            <Input
              {...p}
              type="password"
              autoComplete="new-password"
              value={newPasscode}
              onChange={(e) => setNewPasscode(e.target.value)}
              data-testid={
                enabled ? "security-change-new-passcode" : "security-new-passcode"
              }
            />
          )}
        </Field>
        {newPasscode.length > 0 && (
          <p
            className="field__help security-settings__strength"
            data-testid="security-strength"
            aria-live="polite"
          >
            {secretStrengthLabel(strength)}
          </p>
        )}

        <Field
          label={enabled ? "Confirm new passcode" : "Confirm passcode"}
          error={errors.confirm ?? null}
        >
          {(p) => (
            <Input
              {...p}
              type="password"
              autoComplete="new-password"
              value={confirmPasscode}
              onChange={(e) => setConfirmPasscode(e.target.value)}
              data-testid={
                enabled
                  ? "security-change-confirm-passcode"
                  : "security-confirm-passcode"
              }
            />
          )}
        </Field>

        {formError && (
          <p
            className="security-settings__error"
            role="alert"
            data-testid="security-error"
          >
            {formError}
          </p>
        )}

        <div className="settings-actions">
          <Button
            type="submit"
            variant="primary"
            loading={busy}
            leftIcon={<KeyRound size={15} aria-hidden="true" />}
            data-testid="security-set-passcode-button"
          >
            {enabled ? "Change passcode" : "Set passcode"}
          </Button>
          {enabled && (
            <Button
              type="button"
              variant="secondary"
              leftIcon={<Lock size={15} aria-hidden="true" />}
              onClick={() =>
                void lockNow().catch((error: unknown) =>
                  setFormError(toMeridianError(error).message),
                )
              }
              data-testid="security-lock-now-button"
            >
              Lock now
            </Button>
          )}
        </div>
      </form>

      {enabled && (
        <div className="security-settings__remove">
          <h3 className="security-settings__subhead">Remove passcode</h3>
          <Field label="Current passcode" error={removeError}>
            {(p) => (
              <Input
                {...p}
                type="password"
                autoComplete="current-password"
                value={removeCurrent}
                onChange={(e) => setRemoveCurrent(e.target.value)}
                data-testid="security-remove-current-passcode"
              />
            )}
          </Field>
          <div className="settings-actions">
            <Button
              type="button"
              variant="danger"
              loading={removeBusy}
              leftIcon={<Trash2 size={15} aria-hidden="true" />}
              onClick={() => void submitRemove()}
              data-testid="security-remove-passcode-button"
            >
              Remove passcode
            </Button>
          </div>
        </div>
      )}

      {secrets?.mode === "passphrase" && (
        <form onSubmit={(e) => void submitChangePassphrase(e)} noValidate>
          <h3 className="security-settings__subhead">Change passphrase</h3>
          <Field label="Current passphrase" error={changeErrors.current ?? null}>
            {(p) => (
              <Input
                {...p}
                type="password"
                autoComplete="current-password"
                value={changeCurrent}
                onChange={(e) => setChangeCurrent(e.target.value)}
                data-testid="secrets-change-current"
              />
            )}
          </Field>
          <Field
            label="New passphrase"
            help="At least 8 characters. This passphrase cannot be recovered — without it, saved credentials are lost."
            error={changeErrors.next ?? null}
          >
            {(p) => (
              <Input
                {...p}
                type="password"
                autoComplete="new-password"
                value={changeNext}
                onChange={(e) => setChangeNext(e.target.value)}
                data-testid="secrets-change-new"
              />
            )}
          </Field>
          <Field label="Confirm new passphrase" error={changeErrors.confirm ?? null}>
            {(p) => (
              <Input
                {...p}
                type="password"
                autoComplete="new-password"
                value={changeConfirm}
                onChange={(e) => setChangeConfirm(e.target.value)}
                data-testid="secrets-change-confirm"
              />
            )}
          </Field>
          {changeFormError && (
            <p
              className="security-settings__error"
              role="alert"
              data-testid="secrets-change-error"
            >
              {changeFormError}
            </p>
          )}
          {changeSuccess && (
            <p
              className="security-settings__about"
              role="status"
              data-testid="secrets-change-success"
            >
              {changeSuccess}
            </p>
          )}
          <div className="settings-actions">
            <Button
              type="submit"
              variant="primary"
              loading={changeBusy}
              leftIcon={<KeyRound size={15} aria-hidden="true" />}
              data-testid="secrets-change-button"
            >
              Change passphrase
            </Button>
          </div>
        </form>
      )}

      <h3 className="security-settings__subhead">Auto-lock</h3>
      <Field
        label="Auto-lock after"
        help={
          enabled
            ? "Lock Meridian after this many minutes without activity."
            : "Set a passcode to enable auto-lock."
        }
      >
        {(p) => (
          <Select
            {...p}
            label="Auto-lock after"
            hideLabel
            testId="security-autolock-select"
            disabled={!enabled}
            value={String(security.autoLockMinutes)}
            onChange={(v) =>
              void updateSettings({ security: { autoLockMinutes: Number(v) } })
            }
            options={AUTO_LOCK_OPTIONS}
          />
        )}
      </Field>

      <div className="settings-row">
        <div>
          <div className="field__label" id="security-lock-on-minimize-label">
            Lock when minimised
          </div>
          <div className="field__help">
            {enabled
              ? "Lock Meridian when its window is minimised."
              : "Set a passcode to enable locking on minimise."}
          </div>
        </div>
        <span data-testid="security-lock-on-minimize">
          <Switch
            checked={security.lockOnMinimize}
            disabled={!enabled}
            onChange={(v) => void updateSettings({ security: { lockOnMinimize: v } })}
            aria-label="Lock when minimised"
          />
        </span>
      </div>

      {secrets && (
        <div className="settings-note muted small">
          Secrets are protected by {secretsModeLabel.toLowerCase()} ·{" "}
          {secrets.locked ? "locked" : "unlocked"}
          {secrets.backend ? ` · backend ${secrets.backend}` : ""}
        </div>
      )}
    </div>
  );
}
