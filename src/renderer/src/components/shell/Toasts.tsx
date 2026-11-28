import { useEffect, useState } from "react";
import { CheckCircle2, Info, TriangleAlert, XCircle, X } from "lucide-react";
import { useUiStore, type Toast } from "../../state/ui";
import type { ToastKind } from "@shared/types";

const ICON: Record<ToastKind, React.ReactNode> = {
  info: <Info size={16} />,
  success: <CheckCircle2 size={16} />,
  warning: <TriangleAlert size={16} />,
  error: <XCircle size={16} />,
};

const DEFAULT_DURATION = 4000;

function ToastItem({ toast }: { toast: Toast }) {
  const dismissToast = useUiStore((s) => s.dismissToast);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused) return;
    // Errors are sticky unless a duration is given.
    if (toast.kind === "error" && toast.durationMs === undefined) return;
    const ms = toast.durationMs ?? DEFAULT_DURATION;
    const t = window.setTimeout(() => dismissToast(toast.id), ms);
    return () => window.clearTimeout(t);
  }, [paused, toast.id, toast.kind, toast.durationMs, dismissToast]);

  return (
    <div
      className={`toast toast--${toast.kind}`}
      role="status"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
    >
      <span
        className={`toast__accent toast__accent--${toast.kind}`}
        aria-hidden="true"
      />
      <span className="toast__icon" aria-hidden="true">
        {ICON[toast.kind]}
      </span>
      <div className="toast__body">
        <div className="toast__title">{toast.title}</div>
        {toast.message && <div className="toast__message">{toast.message}</div>}
      </div>
      <button
        type="button"
        className="toast__dismiss"
        aria-label="Dismiss notification"
        onClick={() => dismissToast(toast.id)}
      >
        <X size={14} />
      </button>
    </div>
  );
}

/** Bottom-right stack; aria-live polite; max 3; auto-dismiss 4s pause on hover. */
export function Toasts() {
  const toasts = useUiStore((s) => s.toasts);
  return (
    <div className="toasts" aria-live="polite" aria-atomic="false" data-testid="toasts">
      {toasts.map((toast) => (
        <ToastItem key={toast.id} toast={toast} />
      ))}
    </div>
  );
}
