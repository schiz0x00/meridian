import { useState } from "react";
import { Download, FileKey2, ShieldCheck, Upload } from "lucide-react";
import { formatDateTime } from "@shared/format";
import type { BackupCounts, BackupRestoreEncryptedResult } from "@shared/ipc";
import { api, toMeridianError } from "../../api/client";
import { runExportConfig, runImportConfig } from "../../lib/backup-actions";
import {
  backupCountsRows,
  isTokenExpiredError,
  replaceWarning,
  secretStrength,
  secretStrengthLabel,
  summarizeBackupCounts,
  summarizeRestoreResult,
  validatePassphraseForm,
  validateRestorePassphrase,
  type PassphraseFormErrors,
} from "../../lib/security";
import { useAlertsStore } from "../../state/alerts";
import { useAppStore } from "../../state/app";
import { useUiStore } from "../../state/ui";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { Input } from "../ui/Input";

interface InspectState {
  token: string;
  createdAt?: string;
  appVersion?: string;
  counts: BackupCounts;
}

/** "Backup & restore" section body (T8d): encrypted export/restore + plain. */
export function BackupSettings() {
  const pushToast = useUiStore((s) => s.pushToast);
  const refreshApp = useAppStore((s) => s.refresh);

  /* ---- plain config ---- */
  const [plainBusy, setPlainBusy] = useState(false);

  /* ---- encrypted export ---- */
  const [exportPassphrase, setExportPassphrase] = useState("");
  const [exportConfirm, setExportConfirm] = useState("");
  const [exportErrors, setExportErrors] = useState<PassphraseFormErrors>({});
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportResult, setExportResult] = useState<{
    path: string;
    summary: string;
  } | null>(null);
  const [exportCancelled, setExportCancelled] = useState(false);

  /* ---- encrypted restore ---- */
  const [restorePassphrase, setRestorePassphrase] = useState("");
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [inspectBusy, setInspectBusy] = useState(false);
  const [inspect, setInspect] = useState<InspectState | null>(null);
  const [mode, setMode] = useState<"merge" | "replace">("merge");
  const [replaceConfirm, setReplaceConfirm] = useState("");
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [tokenExpired, setTokenExpired] = useState(false);
  const [restoreResult, setRestoreResult] =
    useState<BackupRestoreEncryptedResult | null>(null);

  const runPlain = async (fn: () => Promise<void>): Promise<void> => {
    setPlainBusy(true);
    try {
      await fn();
    } finally {
      setPlainBusy(false);
    }
  };

  const submitExport = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    const validation = validatePassphraseForm(exportPassphrase, exportConfirm);
    setExportErrors(validation);
    setExportError(null);
    setExportResult(null);
    setExportCancelled(false);
    if (Object.keys(validation).length > 0) return;

    setExportBusy(true);
    try {
      const result = await api.exportEncrypted(exportPassphrase);
      if (result.canceled) {
        setExportCancelled(true);
        return;
      }
      setExportPassphrase("");
      setExportConfirm("");
      setExportResult({
        path: result.path ?? "Saved",
        summary: result.counts ? summarizeBackupCounts(result.counts) : "",
      });
      pushToast({ kind: "success", title: "Encrypted backup exported" });
    } catch (error) {
      setExportError(toMeridianError(error).message);
    } finally {
      setExportBusy(false);
    }
  };

  const submitInspect = async (): Promise<void> => {
    const validation = validateRestorePassphrase(restorePassphrase);
    setRestoreError(validation ?? null);
    setTokenExpired(false);
    setRestoreResult(null);
    if (validation) return;

    setInspectBusy(true);
    try {
      const result = await api.inspectEncrypted(restorePassphrase);
      if (result.canceled) {
        setRestoreError("No backup file was chosen.");
        return;
      }
      if (!result.token || !result.counts) {
        setRestoreError("The backup file did not return review details.");
        return;
      }
      setInspect({
        token: result.token,
        createdAt: result.createdAt,
        appVersion: result.appVersion,
        counts: result.counts,
      });
      setMode("merge");
      setReplaceConfirm("");
    } catch (error) {
      setRestoreError(toMeridianError(error).message);
    } finally {
      setInspectBusy(false);
    }
  };

  const submitRestore = async (): Promise<void> => {
    if (!inspect) return;
    setRestoreError(null);
    setTokenExpired(false);
    setRestoreBusy(true);
    try {
      const result = await api.restoreEncrypted({ token: inspect.token, mode });
      setRestoreResult(result);
      setInspect(null);
      setReplaceConfirm("");
      setRestorePassphrase("");
      pushToast({
        kind: "success",
        title: "Backup restored",
        message: summarizeRestoreResult(result),
      });
      // Reload data without a restart.
      await refreshApp();
      void useAlertsStore.getState().load();
    } catch (error) {
      if (isTokenExpiredError(error)) {
        setTokenExpired(true);
        setRestoreError(
          "This backup inspection has expired (inspections last 5 minutes). Inspect the backup again to continue.",
        );
        setInspect(null);
      } else {
        setRestoreError(toMeridianError(error).message);
      }
    } finally {
      setRestoreBusy(false);
    }
  };

  const replaceBlocked = mode === "replace" && replaceConfirm !== "REPLACE";

  return (
    <div className="settings-form backup-settings">
      {/* ---------- Encrypted backup (recommended) ---------- */}
      <h3 className="backup-settings__subhead">
        <ShieldCheck size={15} aria-hidden="true" /> Encrypted backup (recommended)
      </h3>
      <p className="muted small">
        Export a full backup — servers, keys and stored secrets included — encrypted
        with a passphrase only you know. There is no way to recover a lost passphrase:
        without it the backup cannot be opened.
      </p>

      <form onSubmit={(e) => void submitExport(e)} noValidate>
        <Field
          label="Backup passphrase"
          help="At least 10 characters. This cannot be recovered if lost."
          error={exportErrors.passphrase ?? null}
        >
          {(p) => (
            <Input
              {...p}
              type="password"
              autoComplete="new-password"
              value={exportPassphrase}
              onChange={(e) => setExportPassphrase(e.target.value)}
              data-testid="backup-export-passphrase"
            />
          )}
        </Field>
        {exportPassphrase.length > 0 && (
          <p
            className="field__help"
            data-testid="backup-export-strength"
            aria-live="polite"
          >
            {secretStrengthLabel(secretStrength(exportPassphrase))}
          </p>
        )}
        <Field label="Confirm passphrase" error={exportErrors.confirm ?? null}>
          {(p) => (
            <Input
              {...p}
              type="password"
              autoComplete="new-password"
              value={exportConfirm}
              onChange={(e) => setExportConfirm(e.target.value)}
              data-testid="backup-export-confirm"
            />
          )}
        </Field>
        {exportError && (
          <p
            className="backup-settings__error"
            role="alert"
            data-testid="backup-export-error"
          >
            {exportError}
          </p>
        )}
        {exportCancelled && (
          <p className="muted small" data-testid="backup-export-canceled">
            Export cancelled — no file was written.
          </p>
        )}
        {exportResult && (
          <div className="backup-settings__result" data-testid="backup-export-result">
            <p>
              <strong>Encrypted backup saved.</strong>
            </p>
            <p className="mono small backup-settings__path">{exportResult.path}</p>
            {exportResult.summary && (
              <p className="muted small">{exportResult.summary}</p>
            )}
          </div>
        )}
        <div className="settings-actions">
          <Button
            type="submit"
            variant="primary"
            loading={exportBusy}
            leftIcon={<FileKey2 size={15} aria-hidden="true" />}
            data-testid="backup-export-button"
          >
            Export encrypted backup
          </Button>
        </div>
      </form>

      {/* ---------- Encrypted restore ---------- */}
      <h3 className="backup-settings__subhead">Restore an encrypted backup</h3>
      <p className="muted small">
        Enter the backup passphrase, then choose the backup file. You will review its
        contents before anything is changed; the inspection expires after 5 minutes.
      </p>

      <Field label="Backup passphrase" error={restoreError}>
        {(p) => (
          <Input
            {...p}
            type="password"
            autoComplete="current-password"
            value={restorePassphrase}
            onChange={(e) => setRestorePassphrase(e.target.value)}
            data-testid="backup-restore-passphrase"
          />
        )}
      </Field>
      {tokenExpired && (
        <div className="backup-settings__expired">
          <p role="alert" data-testid="backup-token-expired">
            This inspection expired. Inspect the backup again to continue.
          </p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={inspectBusy}
            onClick={() => void submitInspect()}
            data-testid="backup-inspect-again-button"
          >
            Inspect again
          </Button>
        </div>
      )}
      <div className="settings-actions">
        <Button
          type="button"
          variant="secondary"
          loading={inspectBusy}
          leftIcon={<Download size={15} aria-hidden="true" />}
          onClick={() => void submitInspect()}
          data-testid="backup-inspect-button"
        >
          Inspect backup file…
        </Button>
      </div>

      {inspect && (
        <div className="backup-settings__review" data-testid="backup-review">
          <h4 className="backup-settings__subhead">Review backup</h4>
          <dl className="backup-settings__meta">
            {inspect.createdAt && (
              <div>
                <dt>Created</dt>
                <dd data-testid="backup-review-created">
                  {formatDateTime(inspect.createdAt)}
                </dd>
              </div>
            )}
            {inspect.appVersion && (
              <div>
                <dt>App version</dt>
                <dd data-testid="backup-review-version">{inspect.appVersion}</dd>
              </div>
            )}
          </dl>
          <ul className="backup-settings__counts" data-testid="backup-review-counts">
            {backupCountsRows(inspect.counts).map((row) => (
              <li key={row.key}>
                <span>{row.label}</span>
                <span className="mono" data-testid={`backup-count-${row.key}`}>
                  {row.value}
                </span>
              </li>
            ))}
          </ul>

          <fieldset className="backup-settings__modes">
            <legend>Restore mode</legend>
            <label className="backup-settings__mode">
              <input
                type="radio"
                name="backup-restore-mode"
                value="merge"
                checked={mode === "merge"}
                onChange={() => setMode("merge")}
                data-testid="backup-mode-merge"
              />
              <span>
                <strong>Merge</strong> — add the backup&apos;s records to this app,
                skipping anything already here.
              </span>
            </label>
            <label className="backup-settings__mode">
              <input
                type="radio"
                name="backup-restore-mode"
                value="replace"
                checked={mode === "replace"}
                onChange={() => setMode("replace")}
                data-testid="backup-mode-replace"
              />
              <span>
                <strong>Replace</strong> — overwrite this app&apos;s data with the
                backup.
              </span>
            </label>
          </fieldset>

          {mode === "replace" && (
            <div className="backup-settings__replace">
              <p data-testid="backup-replace-warning">
                {replaceWarning(inspect.counts)}
              </p>
              <Field label="Type REPLACE to confirm" required>
                {(p) => (
                  <Input
                    {...p}
                    type="text"
                    autoComplete="off"
                    value={replaceConfirm}
                    onChange={(e) => setReplaceConfirm(e.target.value)}
                    data-testid="backup-replace-confirm"
                  />
                )}
              </Field>
            </div>
          )}

          <div className="settings-actions">
            <Button
              type="button"
              variant={mode === "replace" ? "danger" : "primary"}
              loading={restoreBusy}
              disabled={replaceBlocked}
              onClick={() => void submitRestore()}
              data-testid="backup-restore-button"
            >
              {mode === "replace" ? "Replace with this backup" : "Merge this backup"}
            </Button>
          </div>
        </div>
      )}

      {restoreResult && (
        <div className="backup-settings__result" data-testid="backup-restore-result">
          <p>
            <strong>Backup restored ({restoreResult.mode}).</strong>{" "}
            {summarizeRestoreResult(restoreResult)}
          </p>
          <ul className="backup-settings__counts">
            {backupCountsRows(restoreResult.imported).map((row) => (
              <li key={row.key}>
                <span>{row.label} imported</span>
                <span className="mono">{row.value}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* ---------- Plain configuration ---------- */}
      <h3 className="backup-settings__subhead">Plain configuration export/import</h3>
      <p className="muted small">
        A plain JSON config with <strong>no secrets</strong>: passwords, key passphrases
        and stored secrets are excluded. Use the encrypted backup above to move secrets
        safely.
      </p>
      <div className="settings-actions">
        <Button
          variant="secondary"
          leftIcon={<Download size={15} />}
          loading={plainBusy}
          onClick={() => void runPlain(runExportConfig)}
          data-testid="backup-plain-export-button"
        >
          Export config (no secrets)
        </Button>
        <Button
          variant="secondary"
          leftIcon={<Upload size={15} />}
          disabled={plainBusy}
          onClick={() => void runPlain(() => runImportConfig("merge"))}
          data-testid="backup-plain-import-merge-button"
        >
          Import config (merge)
        </Button>
        <Button
          variant="danger"
          leftIcon={<Upload size={15} />}
          disabled={plainBusy}
          onClick={() => void runPlain(() => runImportConfig("replace"))}
          data-testid="backup-plain-import-replace-button"
        >
          Import config (replace)
        </Button>
      </div>
    </div>
  );
}
