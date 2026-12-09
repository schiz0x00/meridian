/**
 * Interactive sign-in prompt dialog (T12b). Shown over any page while a
 * direct user action is connecting and the server asks a keyboard-interactive
 * question the saved password cannot answer. Answers live only in this
 * component's state, are sent straight to main, and are cleared on submit,
 * cancel, timeout and unmount.
 */
import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { api, toMeridianError } from "../../api/client";
import { useAuthStore, activeAuthPrompt } from "../../state/auth";
import type { AuthPromptRequest } from "@shared/types";
import { Modal } from "../ui/Modal";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { Input } from "../ui/Input";

function formatRemaining(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function AuthPromptDialog() {
  const active = useAuthStore(activeAuthPrompt);
  if (!active) return null;
  return <AuthPromptForm key={active.requestId} request={active} />;
}

function AuthPromptForm({ request }: { request: AuthPromptRequest }) {
  const resolve = useAuthStore((s) => s.resolve);
  const [answers, setAnswers] = useState<string[]>(() => request.prompts.map(() => ""));
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const firstFieldRef = useRef<HTMLInputElement | null>(null);
  const expiryHandledRef = useRef(false);
  const formId = `auth-prompt-${request.requestId}`;

  const busy = submitting || cancelling;
  const remainingMs = Math.max(0, request.expiresAt - now);

  useEffect(() => {
    firstFieldRef.current?.focus();
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, []);

  const cancel = async (): Promise<void> => {
    if (busy) return;
    setCancelling(true);
    setError(null);
    try {
      await api.authCancel(request.requestId);
      setAnswers([]);
      resolve(request.requestId);
    } catch (err) {
      const normalized = toMeridianError(err);
      if (normalized.code === "NOT_FOUND") {
        setAnswers([]);
        resolve(request.requestId);
        return;
      }
      setCancelling(false);
      setError(normalized.message);
    }
  };

  // Deadline reached: main fails the attempt; tell it we are done and clear.
  useEffect(() => {
    if (remainingMs > 0 || expiryHandledRef.current) return;
    expiryHandledRef.current = true;
    void (async () => {
      try {
        await api.authCancel(request.requestId);
      } catch {
        // Already settled in main (timeout); clearing locally is enough.
      }
      setAnswers([]);
      resolve(request.requestId);
    })();
  }, [remainingMs, request.requestId, resolve]);

  const onSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    setSubmitting(true);
    setError(null);
    const submitted = [...answers];
    setAnswers([]);
    try {
      await api.authRespond(request.requestId, submitted);
      resolve(request.requestId);
    } catch (err) {
      const normalized = toMeridianError(err);
      if (normalized.code === "NOT_FOUND") {
        resolve(request.requestId);
        return;
      }
      // Restore so the user can correct and resubmit before the deadline.
      setAnswers(submitted);
      setSubmitting(false);
      setError(normalized.message);
    }
  };

  const setAnswer = (index: number, value: string): void => {
    setAnswers((prev) => prev.map((a, i) => (i === index ? value : a)));
  };

  return (
    <Modal
      open
      onClose={() => void cancel()}
      title={`${request.serverName} is asking`}
      width={480}
      ariaLabel={`${request.serverName} is asking`}
      footer={
        <>
          <span
            className="auth-prompt__remaining muted small"
            role="timer"
            aria-label={`Time remaining ${formatRemaining(remainingMs)}`}
            data-testid="auth-prompt-remaining"
          >
            Time remaining: {formatRemaining(remainingMs)}
          </span>
          <Button
            variant="secondary"
            onClick={() => void cancel()}
            loading={cancelling}
            disabled={submitting}
            data-testid="auth-prompt-cancel"
          >
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={formId}
            loading={submitting}
            disabled={cancelling}
            data-testid="auth-prompt-submit"
          >
            Submit
          </Button>
        </>
      }
    >
      <form
        id={formId}
        className="auth-prompt"
        onSubmit={(event) => void onSubmit(event)}
        data-testid="auth-prompt-dialog"
      >
        <p className="muted small auth-prompt__context">
          {request.username}@{request.host}
        </p>
        {request.name && <p className="auth-prompt__name">{request.name}</p>}
        {request.instructions && (
          <p className="auth-prompt__instructions">{request.instructions}</p>
        )}
        {request.prompts.map((prompt, index) => {
          const singleShort = request.prompts.length === 1 && prompt.text.length <= 80;
          // Label: server text without its trailing colon/whitespace, and
          // no required asterisk (every field here is required).
          const label = prompt.text.replace(/[\s:]+$/u, "");
          return (
            <Field key={index} label={label}>
              {({ id, ...rest }) => (
                <Input
                  ref={index === 0 ? firstFieldRef : undefined}
                  id={id}
                  {...rest}
                  type={prompt.echo ? "text" : "password"}
                  value={answers[index] ?? ""}
                  onChange={(event) => setAnswer(index, event.target.value)}
                  autoComplete={singleShort ? "one-time-code" : "off"}
                  disabled={busy}
                  data-testid={`auth-prompt-field-${index}`}
                />
              )}
            </Field>
          );
        })}
        {error && (
          <p
            className="auth-prompt__error"
            role="alert"
            data-testid="auth-prompt-error"
          >
            {error}
          </p>
        )}
      </form>
    </Modal>
  );
}
