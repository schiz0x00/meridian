import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { copyText } from "../../lib/hooks";
import { useUiStore } from "../../state/ui";
import { Button } from "./Button";
import { IconButton } from "./IconButton";

export interface CopyButtonProps {
  /** Text to copy. */
  text: string;
  /** Visible label; when omitted renders an icon-only button. */
  label?: string;
  /** Accessible label for icon-only mode. */
  ariaLabel?: string;
  size?: "sm" | "md" | "lg";
  variant?: "primary" | "secondary" | "ghost" | "danger";
  className?: string;
  /** Show a toast on copy. Default true. */
  toast?: boolean;
}

export function CopyButton({
  text,
  label,
  ariaLabel,
  size = "sm",
  variant = "secondary",
  className,
  toast = true,
}: CopyButtonProps) {
  const [copied, setCopied] = useState(false);
  const pushToast = useUiStore((s) => s.pushToast);

  const onCopy = async (): Promise<void> => {
    const ok = await copyText(text);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
      if (toast) pushToast({ kind: "success", title: "Copied to clipboard" });
    } else {
      pushToast({
        kind: "error",
        title: "Couldn't copy",
        message: "Clipboard unavailable.",
      });
    }
  };

  if (label === undefined) {
    return (
      <IconButton
        label={ariaLabel ?? "Copy"}
        tooltip={copied ? "Copied" : (ariaLabel ?? "Copy")}
        size={size}
        className={className}
        icon={copied ? <Check size={14} /> : <Copy size={14} />}
        onClick={() => void onCopy()}
      />
    );
  }

  return (
    <Button
      size={size}
      variant={variant}
      className={className}
      leftIcon={copied ? <Check size={14} /> : <Copy size={14} />}
      onClick={() => void onCopy()}
    >
      {copied ? "Copied" : label}
    </Button>
  );
}
