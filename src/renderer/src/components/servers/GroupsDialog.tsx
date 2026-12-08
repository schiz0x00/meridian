import { useState } from "react";
import { Trash2 } from "lucide-react";
import type { Group } from "@shared/types";
import { groupSchema } from "@shared/schemas";
import { api, toMeridianError } from "../../api/client";
import { useUiStore } from "../../state/ui";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { Input } from "../ui/Input";
import { Modal } from "../ui/Modal";

export interface GroupsDialogProps {
  open: boolean;
  onClose: () => void;
  groups: Group[];
}

const DEFAULT_COLOR = "#ff6b3d";

export function GroupsDialog({ open, onClose, groups }: GroupsDialogProps) {
  const pushToast = useUiStore((s) => s.pushToast);
  const requestConfirm = useUiStore((s) => s.requestConfirm);
  const [newName, setNewName] = useState("");
  const [newColor, setNewColor] = useState(DEFAULT_COLOR);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createAttempted, setCreateAttempted] = useState(false);
  const [createNameTouched, setCreateNameTouched] = useState(false);
  const [creating, setCreating] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, { name: string; color: string }>>(
    {},
  );
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  const draftFor = (g: Group): { name: string; color: string } =>
    drafts[g.id] ?? { name: g.name, color: g.color };

  const createNameError: string | null =
    createError ??
    ((createAttempted || createNameTouched) && !newName.trim()
      ? "Name is required"
      : null);

  const handleCreate = async (): Promise<void> => {
    const parsed = groupSchema.safeParse({ name: newName.trim(), color: newColor });
    if (!parsed.success) {
      // Field-level message comes from createNameError (attempted/touched);
      // move focus to the name input so the reason is visible.
      setCreateAttempted(true);
      setCreateError(null);
      document.querySelector<HTMLElement>('[data-testid="group-create-name"]')?.focus();
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const group = await api.createGroup(parsed.data);
      pushToast({ kind: "success", title: "Group created", message: group.name });
      setNewName("");
      setNewColor(DEFAULT_COLOR);
      setCreateAttempted(false);
      setCreateNameTouched(false);
    } catch (error) {
      const e = toMeridianError(error);
      setCreateError(e.message);
      pushToast({ kind: "error", title: "Couldn't create group", message: e.message });
    } finally {
      setCreating(false);
    }
  };

  const handleRename = async (group: Group): Promise<void> => {
    const draft = draftFor(group);
    const parsed = groupSchema.safeParse({
      name: draft.name.trim(),
      color: draft.color,
    });
    if (!parsed.success) {
      setRowErrors((prev) => ({
        ...prev,
        [group.id]: !draft.name.trim()
          ? "Name is required"
          : (parsed.error.issues[0]?.message ?? "Invalid group"),
      }));
      document
        .querySelector<HTMLElement>(`[data-testid="group-name-${group.id}"]`)
        ?.focus();
      return;
    }
    setBusyId(group.id);
    setRowErrors((prev) => ({ ...prev, [group.id]: "" }));
    try {
      const updated = await api.updateGroup(group.id, parsed.data);
      pushToast({ kind: "success", title: "Group updated", message: updated.name });
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[group.id];
        return next;
      });
    } catch (error) {
      const e = toMeridianError(error);
      setRowErrors((prev) => ({ ...prev, [group.id]: e.message }));
      pushToast({ kind: "error", title: "Couldn't update group", message: e.message });
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (group: Group): Promise<void> => {
    const ok = await requestConfirm({
      title: `Delete group “${group.name}”?`,
      message:
        "Servers in this group keep their other settings; the group is removed from them.",
      confirmLabel: "Delete group",
      destructive: true,
    });
    if (!ok) return;
    setBusyId(group.id);
    try {
      await api.removeGroup(group.id);
      pushToast({ kind: "success", title: "Group deleted", message: group.name });
    } catch (error) {
      const e = toMeridianError(error);
      pushToast({ kind: "error", title: "Couldn't delete group", message: e.message });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Manage groups" width={560}>
      <div className="form-stack" data-testid="groups-dialog">
        <div className="form-grid-2">
          <Field label="New group name" error={createNameError}>
            {(p) => (
              <Input
                {...p}
                data-testid="group-create-name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onBlur={() => setCreateNameTouched(true)}
                placeholder="Production"
                autoComplete="off"
              />
            )}
          </Field>
          <Field label="Colour">
            {(p) => (
              <input
                {...p}
                type="color"
                className="color-input"
                data-testid="group-create-color"
                value={newColor}
                onChange={(e) => setNewColor(e.target.value)}
                aria-label="New group colour"
              />
            )}
          </Field>
        </div>
        <div>
          <Button
            variant="primary"
            size="sm"
            loading={creating}
            disabled={creating}
            onClick={() => void handleCreate()}
            data-testid="group-create-button"
          >
            Create group
          </Button>
        </div>

        {groups.length === 0 ? (
          <p className="muted small">No groups yet.</p>
        ) : (
          <div className="form-stack">
            {groups.map((g) => {
              const draft = draftFor(g);
              const busy = busyId === g.id;
              return (
                <div
                  key={g.id}
                  className="form-section"
                  data-testid={`group-row-${g.id}`}
                >
                  <div className="form-grid-2">
                    <Field label={`Name for ${g.name}`} error={rowErrors[g.id] || null}>
                      {(p) => (
                        <Input
                          {...p}
                          data-testid={`group-name-${g.id}`}
                          value={draft.name}
                          onChange={(e) =>
                            setDrafts((prev) => ({
                              ...prev,
                              [g.id]: { ...draft, name: e.target.value },
                            }))
                          }
                          aria-label={`Group name ${g.name}`}
                        />
                      )}
                    </Field>
                    <Field label={`Colour for ${g.name}`}>
                      {(p) => (
                        <input
                          {...p}
                          type="color"
                          className="color-input"
                          data-testid={`group-color-${g.id}`}
                          value={draft.color}
                          onChange={(e) =>
                            setDrafts((prev) => ({
                              ...prev,
                              [g.id]: { ...draft, color: e.target.value },
                            }))
                          }
                          aria-label={`Group colour ${g.name}`}
                        />
                      )}
                    </Field>
                  </div>
                  <div className="group-chip-row">
                    <span
                      className="group-color-dot"
                      style={{ backgroundColor: draft.color }}
                      aria-hidden="true"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={busy}
                      disabled={busy}
                      onClick={() => void handleRename(g)}
                      data-testid={`group-save-${g.id}`}
                    >
                      Save
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      leftIcon={<Trash2 size={13} />}
                      onClick={() => void handleDelete(g)}
                      data-testid={`group-delete-${g.id}`}
                    >
                      Delete
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Modal>
  );
}
