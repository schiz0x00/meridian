import { Modal } from "../ui/Modal";
import { Kbd } from "../ui/Kbd";
import { useUiStore } from "../../state/ui";
import {
  SHORTCUT_SCOPE_LABELS,
  SHORTCUTS,
  shortcutsByScope,
  type ShortcutScope,
} from "../../lib/shortcuts";

const IS_MAC =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);

const SCOPE_ORDER: ShortcutScope[] = [
  "global",
  "go-to",
  "layers",
  "terminal",
  "editor",
];

/** "Keyboard shortcuts" dialog, driven by the shortcuts registry. */
export function ShortcutsDialog() {
  const open = useUiStore((s) => s.shortcutsOpen);
  const closeShortcuts = useUiStore((s) => s.closeShortcuts);
  const keyLabel = (entry: (typeof SHORTCUTS)[number]): string =>
    IS_MAC ? entry.mac : entry.other;

  return (
    <Modal open={open} onClose={closeShortcuts} title="Keyboard shortcuts" width={560}>
      <div data-testid="shortcuts-dialog" className="shortcuts-dialog">
        <p className="muted small shortcuts-dialog__note">
          Shortcuts never fire while you are typing in a field, the code editor, or the
          terminal — those surfaces own their keys.
        </p>
        {SCOPE_ORDER.map((scope) => {
          const entries = shortcutsByScope(scope);
          if (entries.length === 0) return null;
          return (
            <section key={scope} className="shortcuts-dialog__group">
              <h3 className="shortcuts-dialog__heading">
                {SHORTCUT_SCOPE_LABELS[scope]}
              </h3>
              <ul className="shortcuts-dialog__list">
                {entries.map((entry) => (
                  <li key={entry.id} className="shortcuts-dialog__row">
                    <span className="shortcuts-dialog__desc">{entry.description}</span>
                    <Kbd>{keyLabel(entry)}</Kbd>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
    </Modal>
  );
}
