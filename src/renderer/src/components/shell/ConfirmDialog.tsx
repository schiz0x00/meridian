import { useUiStore } from "../../state/ui";
import { Button } from "../ui/Button";
import { Modal } from "../ui/Modal";

/** Renders the current confirm request from the ui store. */
export function ConfirmDialog() {
  const request = useUiStore((s) => s.confirmRequest);
  const resolveConfirm = useUiStore((s) => s.resolveConfirm);

  if (!request) return null;

  return (
    <Modal
      open
      onClose={() => resolveConfirm(false)}
      title={request.title}
      width={440}
      ariaLabel={request.title}
      footer={
        <>
          <Button variant="ghost" onClick={() => resolveConfirm(false)}>
            {request.cancelLabel ?? "Cancel"}
          </Button>
          <Button
            variant={request.destructive ? "danger" : "primary"}
            onClick={() => resolveConfirm(true)}
          >
            {request.confirmLabel ?? "Confirm"}
          </Button>
        </>
      }
    >
      {request.message ? <p className="confirm__message">{request.message}</p> : null}
    </Modal>
  );
}
