import type { ButtonHTMLAttributes, ReactNode } from "react";
import { cn } from "../../lib/cn";
import { Tooltip, type TooltipSide } from "./Tooltip";

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** Required accessible label. */
  label: string;
  icon: ReactNode;
  /** Tooltip content; defaults to `label`. Set `null` to hide. */
  tooltip?: ReactNode | null;
  tooltipSide?: TooltipSide;
  size?: "sm" | "md" | "lg";
  active?: boolean;
}

export function IconButton({
  label,
  icon,
  tooltip,
  tooltipSide = "top",
  size = "md",
  active = false,
  className,
  type = "button",
  ...rest
}: IconButtonProps) {
  // Native `title` tooltip (T11b): icon-only buttons always carry both
  // an accessible name and a tooltip. String tooltips use the native
  // title (a caller-supplied `title` in rest still wins); non-string
  // ReactNode tooltips keep the rich Tooltip wrapper.
  const nativeTitle =
    typeof tooltip === "string" ? tooltip : tooltip === null ? undefined : label;
  const button = (
    <button
      type={type}
      aria-label={label}
      title={nativeTitle}
      className={cn(
        "icon-btn",
        `icon-btn--${size}`,
        active && "icon-btn--active",
        className,
      )}
      {...rest}
    >
      {icon}
    </button>
  );

  const customTip =
    tooltip !== undefined && tooltip !== null && typeof tooltip !== "string"
      ? tooltip
      : null;
  if (customTip === null || rest.disabled) return button;
  return (
    <Tooltip content={customTip} side={tooltipSide}>
      {button}
    </Tooltip>
  );
}
