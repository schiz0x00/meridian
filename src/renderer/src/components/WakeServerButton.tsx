import { useState } from "react";
import { Power } from "lucide-react";
import type { ServerSnapshot } from "@shared/types";
import { api, toMeridianError } from "../api/client";
import { useUiStore } from "../state/ui";
import { Button } from "./ui/Button";
import { IconButton } from "./ui/IconButton";

/** Confirm, then wake a stored server; toasts packets sent or the error. */
export async function confirmAndWakeServer(server: ServerSnapshot): Promise<boolean> {
  const { requestConfirm, pushToast } = useUiStore.getState();
  const ok = await requestConfirm({
    title: `Wake "${server.name}"?`,
    message: `Send a Wake-on-LAN magic packet to ${server.wolMac ?? "this server"}? The device must be connected to power and have Wake-on-LAN enabled.`,
    confirmLabel: "Wake",
  });
  if (!ok) return false;
  try {
    const { sent } = await api.wakeServer(server.id);
    pushToast({
      kind: "success",
      title: "Wake-on-LAN packet sent",
      message: `${server.name} · ${sent} packet${sent === 1 ? "" : "s"} sent`,
    });
    return true;
  } catch (error) {
    pushToast({
      kind: "error",
      title: "Couldn't wake server",
      message: toMeridianError(error).message,
    });
    return false;
  }
}

export function WakeServerButton({
  server,
  variant = "button",
}: {
  server: ServerSnapshot;
  variant?: "button" | "icon";
}) {
  const [busy, setBusy] = useState(false);
  if (!server.wolMac) return null;

  const onClick = async (): Promise<void> => {
    setBusy(true);
    try {
      await confirmAndWakeServer(server);
    } finally {
      setBusy(false);
    }
  };

  if (variant === "icon") {
    return (
      <IconButton
        label={`Wake ${server.name}`}
        tooltip="Wake (Wake-on-LAN)"
        icon={<Power size={14} />}
        disabled={busy}
        data-testid={`server-wake-${server.id}`}
        onClick={() => void onClick()}
      />
    );
  }
  return (
    <Button
      variant="secondary"
      size="sm"
      leftIcon={<Power size={13} />}
      loading={busy}
      disabled={busy}
      data-testid={`server-wake-${server.id}`}
      onClick={() => void onClick()}
    >
      Wake
    </Button>
  );
}
