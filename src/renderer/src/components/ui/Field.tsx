import type { ReactNode } from "react";
import { useId } from "react";
import { cn } from "../../lib/cn";

export interface FieldProps {
  label: string;
  help?: ReactNode;
  error?: string | null;
  required?: boolean;
  children: (props: {
    id: string;
    "aria-describedby"?: string;
    "aria-invalid"?: boolean;
  }) => ReactNode;
  className?: string;
  hideLabel?: boolean;
}

/** Label + help + error wrapper; wires aria-describedby/aria-invalid. */
export function Field({
  label,
  help,
  error,
  required,
  children,
  className,
  hideLabel,
}: FieldProps) {
  const id = useId();
  const helpId = help ? `${id}-help` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [helpId, errorId].filter(Boolean).join(" ") || undefined;

  return (
    <div className={cn("field", error && "field--error", className)}>
      <label className={cn("field__label", hideLabel && "sr-only")} htmlFor={id}>
        {label}
        {required && (
          <span className="field__required" aria-hidden="true">
            {" "}
            *
          </span>
        )}
      </label>
      <div className="field__control">
        {children({
          id,
          "aria-describedby": describedBy,
          "aria-invalid": error ? true : undefined,
        })}
      </div>
      {help && (
        <p className="field__help" id={helpId}>
          {help}
        </p>
      )}
      {error && (
        <p className="field__error" id={errorId} role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
