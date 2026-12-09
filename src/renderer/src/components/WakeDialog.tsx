import { useState } from "react";
import { Power } from "lucide-react";
import { api, toMeridianError } from "../api/client";
import { broadcastFieldError, macFieldError, normalizeMac } from "../lib/networking";
import { useUiStore } from "../state/ui";
import { Button } from "./ui/Button";
import { Field } from "./ui/Field";
import { Input } from "./ui/Input";
import { Modal } from "./ui/Modal";

/** Standalone "Wake a device" dialog: MAC + optional broadcast/port. */
export function WakeDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const pushToast = useUiStore((s) => s.pushToast);
  const [mac, setMac] = useState("");
  const [broadcast, setBroadcast] = useState("");
  const [port, setPort] = useState("9");
  const [attempted, setAttempted] = useState(false);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const [sending, setSending] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const show = (field: string): boolean => attempted || Boolean(touched[field]);
  const macError = !mac.trim()
    ? show("mac")
      ? "MAC address is required"
      : null
    : show("mac")
      ? macFieldError(mac)
      : null;
  const broadcastError = show("broadcast") ? broadcastFieldError(broadcast) : null;
  const portTrimmed = port.trim();
  const portNum = Number(portTrimmed);
  const portError =
    show("port") &&
    portTrimmed &&
    (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535)
      ? "Port must be a whole number between 1 and 65535"
      : null;

  const touch = (field: string): void =>
    setTouched((prev) => (prev[field] ? prev : { ...prev, [field]: true }));

  const handleWake = async (): Promise<void> => {
    setAttempted(true);
    const normalized = normalizeMac(mac);
    if (!normalized || broadcastFieldError(broadcast) || (portTrimmed && portError)) {
      return;
    }
    setSending(true);
    setFormError(null);
    try {
      const { sent } = await api.wake({
        mac: normalized,
        ...(broadcast.trim() ? { broadcast: broadcast.trim() } : {}),
        ...(portTrimmed ? { port: portNum } : {}),
      });
      pushToast({
        kind: "success",
        title: "Wake-on-LAN packet sent",
        message: `${normalized} · ${sent} packet${sent === 1 ? "" : "s"} sent`,
      });
      onClose();
    } catch (error) {
      const e = toMeridianError(error);
      setFormError(e.message);
      pushToast({ kind: "error", title: "Couldn't wake device", message: e.message });
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Wake a device"
      width={480}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={sending}>
            Cancel
          </Button>
          <Button
            variant="primary"
            leftIcon={<Power size={14} />}
            onClick={() => void handleWake()}
            loading={sending}
            disabled={sending}
            data-testid="wol-wake-submit"
          >
            Wake
          </Button>
        </>
      }
    >
      <form
        className="form-stack"
        data-testid="wol-wake-form"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void handleWake();
        }}
      >
        {formError && (
          <p className="form-error" role="alert" data-testid="wol-wake-error">
            {formError}
          </p>
        )}
        <Field
          label="MAC address"
          required
          error={macError}
          help="e.g. AA:BB:CC:DD:EE:FF"
        >
          {(p) => (
            <Input
              {...p}
              data-testid="wol-mac"
              mono
              value={mac}
              onChange={(e) => setMac(e.target.value)}
              onBlur={() => touch("mac")}
              placeholder="AA:BB:CC:DD:EE:FF"
              autoComplete="off"
            />
          )}
        </Field>
        <div className="form-grid-2">
          <Field
            label="Broadcast address"
            error={broadcastError}
            help="Optional; default 255.255.255.255."
          >
            {(p) => (
              <Input
                {...p}
                data-testid="wol-broadcast"
                mono
                value={broadcast}
                onChange={(e) => setBroadcast(e.target.value)}
                onBlur={() => touch("broadcast")}
                placeholder="255.255.255.255"
                autoComplete="off"
              />
            )}
          </Field>
          <Field label="Port" error={portError} help="Optional; default 9.">
            {(p) => (
              <Input
                {...p}
                data-testid="wol-port"
                type="number"
                min={1}
                max={65535}
                value={port}
                onChange={(e) => setPort(e.target.value)}
                onBlur={() => touch("port")}
              />
            )}
          </Field>
        </div>
      </form>
    </Modal>
  );
}
