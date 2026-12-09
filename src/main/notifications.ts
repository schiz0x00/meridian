import { redactedAlertNotification } from "./lock/gating";

/**
 * Pure desktop-notification decision (T10d M4). Given the notification
 * kind, lock/focus state and settings, decide whether to show a native
 * notification and with what text.
 *
 * Rules:
 * - `desktop` is the master switch for OS notifications.
 * - `alert` (new alert): gated on `notifications.alerts`.
 * - `alert-resolved`: gated on `alerts` + `alertResolved` (legacy configs
 *   without the toggle notify only critical resolutions).
 * - `script-finished`: gated on `scriptsUnfocused` and only while the
 *   window is NOT focused (a focused user already sees the batch finish).
 * - While locked, alert text is redacted to the generic lock-safe line and
 *   script text carries no batch name — never any server/command output.
 */

export type NotificationKind = "alert" | "alert-resolved" | "script-finished";

export interface NotificationSettingsLike {
  alerts: boolean;
  scripts: boolean;
  desktop: boolean;
  alertResolved?: boolean;
  scriptsUnfocused?: boolean;
}

export interface NotificationDecisionInput {
  kind: NotificationKind;
  locked: boolean;
  /** Window focused right now (script notifications require unfocused). */
  windowFocused: boolean;
  settings: NotificationSettingsLike;
  /** Alert title/body already composed by the alert engine (safe text). */
  title?: string;
  body?: string;
  severity?: string;
  /** Script batch display name (never command output). */
  batchName?: string;
  batchStatus?: string;
}

export interface NotificationDecision {
  title: string;
  body: string;
  redacted: boolean;
}

export function decideNotification(
  input: NotificationDecisionInput,
): NotificationDecision | null {
  const s = input.settings;
  if (!s.desktop) return null;

  switch (input.kind) {
    case "alert": {
      if (!s.alerts) return null;
      if (input.locked) {
        const redacted = redactedAlertNotification();
        return { ...redacted, redacted: true };
      }
      return {
        title: input.title ?? "Alert fired",
        body: input.body ?? "An alert fired on a server.",
        redacted: false,
      };
    }
    case "alert-resolved": {
      const enabled =
        s.alertResolved === undefined
          ? s.alerts && input.severity === "critical"
          : s.alerts && s.alertResolved;
      if (!enabled) return null;
      if (input.locked) {
        const redacted = redactedAlertNotification();
        return {
          title: "Alert resolved",
          body: redacted.body,
          redacted: true,
        };
      }
      return {
        title: input.title ?? "Alert resolved",
        body: input.body ?? "An alert resolved.",
        redacted: false,
      };
    }
    case "script-finished": {
      if (!s.scriptsUnfocused) return null;
      if (input.windowFocused) return null;
      if (input.locked) {
        return {
          title: "Script batch finished",
          body: "A script batch finished.",
          redacted: true,
        };
      }
      const name = input.batchName?.trim() ? input.batchName : "Script batch";
      const status =
        input.batchStatus === "cancelled" ? " was cancelled." : " finished.";
      return {
        title: "Script batch finished",
        body: `${name}${status}`,
        redacted: false,
      };
    }
  }
}
