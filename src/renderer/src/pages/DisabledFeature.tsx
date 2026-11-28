import type { ReactNode } from "react";
import { EmptyState } from "../components/ui/EmptyState";

/** Honest empty state for features whose IPC is not wired yet. */
export function DisabledFeature({
  icon,
  title,
  body,
  action,
  secondaryAction,
}: {
  icon?: ReactNode;
  title: string;
  body?: ReactNode;
  action?: ReactNode;
  secondaryAction?: ReactNode;
}) {
  return (
    <EmptyState
      icon={icon}
      title={title}
      body={body}
      action={action}
      secondaryAction={secondaryAction}
    />
  );
}
