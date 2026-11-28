import { useEffect, useRef, useState } from "react";
import { cn } from "../../lib/cn";
import { clamp01 } from "../../lib/charts";
import { usePrefersReducedMotion } from "../../lib/hooks";

export interface RingGaugeProps {
  /** fraction 0..1; null = unknown (empty track) */
  value: number | null;
  size?: number;
  /** stroke width; default 8 */
  strokeWidth?: number;
  /** sweep degrees; default 270 */
  sweep?: number;
  /** color; default accent. Pass a tone var. */
  color?: string;
  /** center label content; default formatted percent */
  children?: React.ReactNode;
  className?: string;
  /** accessible label */
  label?: string;
  /** track color */
  trackColor?: string;
  reduceMotion?: boolean;
}

const ANIM_MS = 700;

export function RingGauge({
  value,
  size = 120,
  strokeWidth = 8,
  sweep = 270,
  color = "var(--accent)",
  children,
  className,
  label,
  trackColor = "var(--ring-track)",
  reduceMotion,
}: RingGaugeProps) {
  const prefersReduced = usePrefersReducedMotion();
  const noMotion = reduceMotion ?? prefersReduced;

  const target = value === null ? 0 : clamp01(value);
  const [animated, setAnimated] = useState(0);
  const rafRef = useRef<number | null>(null);
  const fromRef = useRef(0);
  // When motion is disabled, render target directly.
  const display = noMotion ? target : animated;

  useEffect(() => {
    if (noMotion) return;
    const from = fromRef.current;
    const start = performance.now();
    const tick = (now: number): void => {
      const t = Math.min(1, (now - start) / ANIM_MS);
      const eased = 1 - Math.pow(1 - t, 3);
      setAnimated(from + (target - from) * eased);
      if (t < 1) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        fromRef.current = target;
      }
    };
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    };
  }, [target, noMotion]);

  const R = size / 2;
  const r = R - strokeWidth / 2;
  const circumference = 2 * Math.PI * r;
  const sweepFraction = clamp01(sweep / 360);
  const arcTotal = circumference * sweepFraction;
  const filled = value === null ? 0 : clamp01(display);
  const dashOffset = arcTotal * (1 - filled);
  // gap at bottom: rotate so arc starts at bottom-left.
  const rotation = sweep === 360 ? -90 : 90 + (360 - sweep) / 2;

  const pct = value === null ? null : Math.round(target * 100);

  return (
    <div
      className={cn("ring-gauge", className)}
      style={{ width: size, height: size }}
      role="img"
      aria-label={label ?? (pct === null ? "No data" : `${pct} percent`)}
    >
      <svg viewBox={`0 0 ${size} ${size}`} width={size} height={size}>
        {/* track */}
        <circle
          cx={R}
          cy={R}
          r={r}
          fill="none"
          stroke={trackColor}
          strokeWidth={strokeWidth}
          strokeDasharray={`${arcTotal} ${circumference}`}
          transform={`rotate(${rotation} ${R} ${R})`}
        />
        {/* value */}
        <circle
          cx={R}
          cy={R}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={`${arcTotal} ${circumference}`}
          strokeDashoffset={dashOffset}
          transform={`rotate(${rotation} ${R} ${R})`}
        />
      </svg>
      <div className="ring-gauge__center">
        {children ?? (
          <span className="ring-gauge__value mono">
            {pct === null ? "—" : `${pct}%`}
          </span>
        )}
      </div>
    </div>
  );
}
