import { useUiStore } from "../../state/ui";
import { Drawer } from "../ui/Drawer";
import { Modal } from "../ui/Modal";
import { ConfirmDialog } from "./ConfirmDialog";

/** Renders global confirm + drawer/modal state from the ui store. */
export function GlobalLayer() {
  const drawer = useUiStore((s) => s.drawer);
  const modal = useUiStore((s) => s.modal);
  const closeDrawer = useUiStore((s) => s.closeDrawer);
  const closeModal = useUiStore((s) => s.closeModal);

  return (
    <>
      <ConfirmDialog />
      <Drawer
        open={drawer !== null}
        onClose={closeDrawer}
        title={drawer?.title}
        width={drawer?.width ?? 420}
      >
        {drawer?.body ?? null}
      </Drawer>
      <Modal
        open={modal !== null}
        onClose={closeModal}
        title={modal?.title}
        width={modal?.width ?? 480}
      >
        {modal?.body ?? null}
      </Modal>
    </>
  );
}
