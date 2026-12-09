import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Info, TriangleAlert, XCircle, X } from "lucide-react";
import { useUiStore, MAX_VISIBLE_TOASTS, type Toast } from "../../state/ui";
import { computeToastLiftPx, selectVisibleToastIds } from "../../lib/toasts";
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
  const isError = toast.kind === "error";

  useEffect(() => {
    if (paused) return;
    // Errors are sticky until dismissed; everything else auto-dismisses
    // after ~4s (or its explicit duration).
    if (isError && toast.durationMs === undefined) return;
    const ms = toast.durationMs ?? DEFAULT_DURATION;
    const t = window.setTimeout(() => dismissToast(toast.id), ms);
    return () => window.clearTimeout(t);
  }, [paused, toast.id, toast.durationMs, dismissToast, isError]);

  const dismissLabel = `Dismiss notification: ${toast.title}`;

  return (
    <div
      className={`toast toast--${toast.kind}`}
      role={isError ? "alert" : "status"}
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
        aria-label={dismissLabel}
        title={dismissLabel}
        onClick={() => dismissToast(toast.id)}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * Bottom-right stack (above the status bar): at most MAX_VISIBLE_TOASTS
 * shown at once; older ones collapse into a "+N more" toggle. The region
 * is an aria-live polite region; error toasts use role="alert".
 */
export function Toasts() {
  const toasts = useUiStore((s) => s.toasts);
  const [expanded, setExpanded] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [liftPx, setLiftPx] = useState(0);

  /* Visible slots prioritise errors (see lib/toasts). */
  const visibleIds =
    !expanded && toasts.length > MAX_VISIBLE_TOASTS
      ? selectVisibleToastIds(toasts, MAX_VISIBLE_TOASTS)
      : new Set<string>();
  const visible =
    !expanded && toasts.length > MAX_VISIBLE_TOASTS
      ? toasts.filter((t) => visibleIds.has(t.id))
      : toasts;
  const hidden =
    !expanded && toasts.length > MAX_VISIBLE_TOASTS
      ? toasts.filter((t) => !visibleIds.has(t.id))
      : [];
  const totalHidden = Math.max(0, toasts.length - MAX_VISIBLE_TOASTS);
  const collapsed = hidden.length > 0 && !expanded;

  /* Never cover a page's primary action (e.g. Assistant Send): if an
     element marked data-primary-action would intersect the bottom-right
     stack, lift the stack above it. Recomputed on resize, when the
     marked element appears/disappears, and when the stack resizes. */
  useEffect(() => {
    let raf = 0;
    const update = (): void => {
      const container = containerRef.current;
      const el = document.querySelector("[data-primary-action]");
      if (!container || !el) {
        setLiftPx(0);
        return;
      }
      const r = el.getBoundingClientRect();
      setLiftPx(
        computeToastLiftPx({
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          stackWidth: container.getBoundingClientRect().width,
          primaryTop: r.top,
          primaryLeft: r.left,
          primaryRight: r.right,
          primaryWidth: r.width,
        }),
      );
    };
    const schedule = (): void => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(update);
    };
    update();
    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    const container = containerRef.current;
    if (container && ro) ro.observe(container);
    const primary = document.querySelector("[data-primary-action]");
    if (primary && ro) ro.observe(primary);
    window.addEventListener("resize", schedule);
    const mo = new MutationObserver(schedule);
    mo.observe(document.body, { childList: true, subtree: true });
    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
      mo.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [toasts.length, expanded]);

  return (
    <div
      ref={containerRef}
      className="toasts"
      aria-live="polite"
      aria-atomic="false"
      data-testid="toasts"
      style={
        liftPx > 0
          ? { bottom: `calc(var(--statusbar-height) + 16px + ${liftPx}px)` }
          : undefined
      }
    >
      {/* Collapsed older toasts stay mounted (timers keep running) but are
          not rendered, announced, or focusable. */}
      {hidden.map((toast) => (
        <div key={toast.id} hidden aria-hidden="true">
          <ToastItem toast={toast} />
        </div>
      ))}
      {collapsed && (
        <button
          type="button"
          className="toast__more"
          aria-label={`Show ${totalHidden} more notifications`}
          title={`Show ${totalHidden} more notifications`}
          onClick={() => setExpanded(true)}
        >
          +{totalHidden} more
        </button>
      )}
      {expanded && totalHidden > 0 && (
        <button
          type="button"
          className="toast__more"
          aria-label="Show fewer notifications"
          title="Show fewer notifications"
          onClick={() => setExpanded(false)}
        >
          Show fewer
        </button>
      )}
      <div
        className={expanded && totalHidden > 0 ? "toasts__expanded" : "toasts__list"}
      >
        {visible.map((toast) => (
          <ToastItem key={toast.id} toast={toast} />
        ))}
      </div>
    </div>
  );
}
