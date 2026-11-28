/** Meridian mark: three nested orbital arcs with a single signal dot. */
export function OrbitalMark({ size = 56 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 48 48"
      fill="none"
      role="img"
      aria-label="Meridian"
      className="orbital-mark"
    >
      <g stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" fill="none">
        <circle
          cx="24"
          cy="24"
          r="18"
          strokeDasharray="78 44"
          transform="rotate(-28 24 24)"
        />
        <circle
          cx="24"
          cy="24"
          r="13"
          strokeDasharray="58 32"
          transform="rotate(24 24 24)"
          opacity="0.78"
        />
        <circle
          cx="24"
          cy="24"
          r="8"
          strokeDasharray="42 18"
          transform="rotate(72 24 24)"
          opacity="0.55"
        />
      </g>
      <circle cx="24" cy="6" r="2.6" fill="var(--accent)" />
    </svg>
  );
}
