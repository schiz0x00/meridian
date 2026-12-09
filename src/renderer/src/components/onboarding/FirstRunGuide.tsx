import { useState } from "react";
import { Check, KeyRound, Server, Shield, X } from "lucide-react";
import { useAppStore } from "../../state/app";
import { useLockStore } from "../../state/lock";
import { useUiStore } from "../../state/ui";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";

/**
 * First-run guide (T8d), shown on Overview while no server exists yet.
 *
 * Dismissal is remembered for the app session only (`sessionStorage`): there
 * is no suitable persisted settings field, so relaunching the app shows the
 * guide again until a server is added.
 */
const DISMISSED_KEY = "meridian.firstRunDismissed";

/** True when the guide was dismissed earlier in this app session. */
export function isFirstRunDismissed(): boolean {
  try {
    return window.sessionStorage.getItem(DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

function readDismissed(): boolean {
  return isFirstRunDismissed();
}

function writeDismissed(): void {
  try {
    window.sessionStorage.setItem(DISMISSED_KEY, "1");
  } catch {
    // Session-only dismissal is best-effort.
  }
}

interface Step {
  id: string;
  title: string;
  body: string;
  done: boolean;
  actionLabel: string;
  testId: string;
  onAction: () => void;
}

export function FirstRunGuide({ onDismissed }: { onDismissed?: () => void }) {
  const navigate = useUiStore((s) => s.navigate);
  const serverCount = useAppStore((s) => s.snapshot?.servers.length ?? 0);
  const keyCount = useAppStore((s) => s.snapshot?.keys.length ?? 0);
  const passcodeEnabled = useLockStore((s) => Boolean(s.status?.enabled));
  const [dismissed, setDismissed] = useState(readDismissed);

  if (serverCount > 0 || dismissed) return null;

  const steps: Step[] = [
    {
      id: "key",
      title: "Add or generate an SSH key",
      body: "Generate a new key pair in Meridian, or import the private key you already use. Keys never leave this computer unencrypted.",
      done: keyCount > 0,
      actionLabel: keyCount > 0 ? "View keys" : "Add a key",
      testId: "onboarding-step-key-button",
      onAction: () => navigate({ name: "keys" }),
    },
    {
      id: "server",
      title: "Add your first server",
      body: "Add a host, test the connection, and trust its host key when Meridian shows you the fingerprint. Then save it and metrics start flowing.",
      done: serverCount > 0,
      actionLabel: "Add a server",
      testId: "onboarding-step-server-button",
      onAction: () => navigate({ name: "servers" }),
    },
    {
      id: "passcode",
      title: "Optional: set an app passcode",
      body: "Lock Meridian behind a passcode so the running app — its servers, keys and saved secrets — is protected when you step away.",
      done: passcodeEnabled,
      actionLabel: passcodeEnabled ? "Passcode is set" : "Set a passcode",
      testId: "onboarding-step-passcode-button",
      onAction: () => navigate({ name: "settings", section: "security" }),
    },
  ];

  const dismiss = (): void => {
    writeDismissed();
    setDismissed(true);
    onDismissed?.();
  };

  return (
    <Card className="first-run-guide" data-testid="first-run-guide">
      <div className="first-run-guide__head">
        <div>
          <span className="micro-label">Getting started</span>
          <h2 className="first-run-guide__title">Set up Meridian in three steps</h2>
        </div>
        <button
          type="button"
          className="icon-btn"
          aria-label="Dismiss getting started guide"
          onClick={dismiss}
          data-testid="first-run-dismiss"
        >
          <X size={15} aria-hidden="true" />
        </button>
      </div>
      <ol className="first-run-guide__steps">
        {steps.map((step, index) => (
          <li
            key={step.id}
            className={`first-run-guide__step ${step.done ? "first-run-guide__step--done" : ""}`}
            data-testid={`onboarding-step-${step.id}`}
            aria-current={step.done ? undefined : "step"}
          >
            <span className="first-run-guide__marker" aria-hidden="true">
              {step.done ? (
                <Check size={15} />
              ) : step.id === "key" ? (
                <KeyRound size={15} />
              ) : step.id === "server" ? (
                <Server size={15} />
              ) : (
                <Shield size={15} />
              )}
            </span>
            <div className="first-run-guide__step-body">
              <h3 className="first-run-guide__step-title">
                Step {index + 1}: {step.title}
                {step.done && <span className="sr-only"> (completed)</span>}
              </h3>
              <p className="muted small">{step.body}</p>
              <Button
                variant={step.done ? "secondary" : "primary"}
                size="sm"
                onClick={step.onAction}
                data-testid={step.testId}
              >
                {step.actionLabel}
              </Button>
            </div>
          </li>
        ))}
      </ol>
    </Card>
  );
}
