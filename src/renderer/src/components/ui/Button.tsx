import type { ButtonHTMLAttributes, ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { cn } from "../../lib/cn";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md" | "lg";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  /** Render an icon before the label. */
  leftIcon?: ReactNode;
  /** Render an icon after the label. */
  rightIcon?: ReactNode;
  block?: boolean;
}

export function Button({
  variant = "secondary",
  size = "md",
  loading = false,
  leftIcon,
  rightIcon,
  block = false,
  className,
  children,
  disabled,
  type = "button",
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      className={cn(
        "btn",
        `btn--${variant}`,
        `btn--${size}`,
        block && "btn--block",
        loading && "btn--loading",
        className,
      )}
      {...rest}
    >
      {loading ? (
        <Loader2 className="btn__spinner" size={14} aria-hidden="true" />
      ) : (
        leftIcon
      )}
      {children !== undefined && <span className="btn__label">{children}</span>}
      {!loading && rightIcon}
    </button>
  );
}
