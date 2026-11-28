import type { TextareaHTMLAttributes } from "react";
import { forwardRef } from "react";
import { cn } from "../../lib/cn";

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  invalid?: boolean;
  mono?: boolean;
}

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(
  function Textarea({ invalid, mono, className, ...rest }, ref) {
    return (
      <textarea
        ref={ref}
        className={cn(
          "input",
          "textarea",
          invalid && "input--invalid",
          mono && "input--mono",
          className,
        )}
        aria-invalid={invalid || undefined}
        {...rest}
      />
    );
  },
);
