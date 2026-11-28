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
  const button = (
    <button
      type={type}
      aria-label={label}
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

  const tip = tooltip === undefined ? label : tooltip;
  if (tip === null || rest.disabled) return button;
  return (
    <Tooltip content={tip} side={tooltipSide}>
      {button}
    </Tooltip>
  );
}
