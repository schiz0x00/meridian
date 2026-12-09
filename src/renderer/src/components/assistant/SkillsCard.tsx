import { useMemo, useState } from "react";
import { Copy, Pencil, Plus, Sparkles, Trash2 } from "lucide-react";
import { assistantSkillInputSchema } from "@shared/schemas";
import { expandSkillPrompt, starterSkills } from "@shared/skills";
import type { AssistantSkill } from "@shared/types";
import { useAssistantStore } from "../../state/assistant";
import { useAppStore } from "../../state/app";
import { useUiStore } from "../../state/ui";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Card } from "../ui/Card";
import { EmptyState } from "../ui/EmptyState";
import { Field } from "../ui/Field";
import { IconButton } from "../ui/IconButton";
import { Input } from "../ui/Input";
import { SectionHeader } from "../ui/SectionHeader";
import { Textarea } from "../ui/Textarea";

/**
 * Settings → Assistant → Skills (T11a): manage reusable `/name` prompts.
 * Skills never bypass approvals — invoking one only sends its prompt text.
 */
export function SkillsCard() {
  const skills = useAssistantStore((s) => s.skills);
  const saveSkill = useAssistantStore((s) => s.saveSkill);
  const deleteSkill = useAssistantStore((s) => s.deleteSkill);
  const busy = useAssistantStore((s) => s.busy);
  const servers = useAppStore((s) => s.snapshot?.servers ?? []);
  const requestConfirm = useUiStore((s) => s.requestConfirm);
  const [formOpen, setFormOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | undefined>(undefined);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [prompt, setPrompt] = useState("");
  const [planMode, setPlanMode] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  /* Server-side form failure (e.g. duplicate name), shown inline only. */
  const [formError, setFormError] = useState<string | null>(null);
  const [addingStarters, setAddingStarters] = useState(false);

  const sampleServers = useMemo(() => servers.map((s) => s.name), [servers]);
  const preview = useMemo(
    () => expandSkillPrompt(prompt, sampleServers, ""),
    [prompt, sampleServers],
  );

  const resetForm = (): void => {
    setFormOpen(false);
    setEditingId(undefined);
    setName("");
    setDescription("");
    setPrompt("");
    setPlanMode(false);
    setErrors({});
    setFormError(null);
  };

  const openAdd = (): void => {
    resetForm();
    setFormOpen(true);
  };

  const openEdit = (skill: AssistantSkill): void => {
    setEditingId(skill.id);
    setName(skill.name);
    setDescription(skill.description);
    setPrompt(skill.prompt);
    setPlanMode(skill.planMode ?? false);
    setErrors({});
    setFormError(null);
    setFormOpen(true);
  };

  const handleSave = async (): Promise<void> => {
    const input = {
      name: name.trim(),
      description: description.trim(),
      prompt,
      planMode,
    };
    const parsed = assistantSkillInputSchema.safeParse(input);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? "form");
        if (!next[key]) next[key] = issue.message;
      }
      setErrors(next);
      return;
    }
    setErrors({});
    setFormError(null);
    const saved = await saveSkill(parsed.data, editingId, { quiet: true });
    if (saved) resetForm();
    else setFormError(useAssistantStore.getState().error ?? "Couldn't save skill");
  };

  const duplicateName = (base: string): string => {
    const taken = new Set(skills.map((s) => s.name));
    let candidate = `${base}-copy`.slice(0, 32);
    let n = 2;
    while (taken.has(candidate)) {
      candidate = `${base}-copy-${n}`.slice(0, 32);
      n += 1;
    }
    return candidate;
  };

  const handleDuplicate = async (skill: AssistantSkill): Promise<void> => {
    await saveSkill({
      name: duplicateName(skill.name),
      description: skill.description,
      prompt: skill.prompt,
      planMode: skill.planMode ?? false,
    });
  };

  const handleDelete = async (skill: AssistantSkill): Promise<void> => {
    const ok = await requestConfirm({
      title: `Delete skill /${skill.name}?`,
      message: "The skill will be removed. Past messages sent with it keep their text.",
      confirmLabel: "Delete",
      destructive: true,
    });
    if (ok) await deleteSkill(skill.id);
  };

  const handleAddStarters = async (): Promise<void> => {
    setAddingStarters(true);
    try {
      for (const starter of starterSkills()) {
        if (skills.some((s) => s.name === starter.name)) continue;
        await saveSkill(starter);
      }
    } finally {
      setAddingStarters(false);
    }
  };

  const saving = Boolean(busy.saveSkill);

  return (
    <Card data-testid="skills-card">
      <SectionHeader eyebrow="Assistant" title="Skills" />
      <div className="settings-form">
        <p className="muted small">
          Skills are reusable prompts you invoke by typing{" "}
          <span className="mono">/name</span> in the assistant composer — invoking one
          only sends its prompt text, with the same tool approvals and server scope as a
          typed message.
        </p>
        {skills.length === 0 ? (
          <div data-testid="skills-empty">
            <EmptyState
              compact
              icon={<Sparkles size={22} />}
              title="No skills yet"
              body="Add a skill to reuse a prompt with a slash command, or add the starter skills to begin."
            />
          </div>
        ) : (
          <ul className="skills-list" data-testid="skill-list">
            {skills.map((skill) => (
              <li
                key={skill.id}
                className="skill-row"
                data-testid={`skill-item-${skill.name}`}
              >
                <div className="skill-row__main">
                  <span className="skill-row__name mono">/{skill.name}</span>{" "}
                  {skill.planMode && <Badge tone="blue">Plan mode</Badge>}
                  {skill.description && (
                    <p className="skill-row__desc muted small">{skill.description}</p>
                  )}
                </div>
                <IconButton
                  label={`Edit skill ${skill.name}`}
                  icon={<Pencil size={14} />}
                  onClick={() => openEdit(skill)}
                  data-testid={`skill-edit-${skill.name}`}
                />
                <IconButton
                  label={`Duplicate skill ${skill.name}`}
                  icon={<Copy size={14} />}
                  onClick={() => void handleDuplicate(skill)}
                  data-testid={`skill-duplicate-${skill.name}`}
                />
                <IconButton
                  label={`Delete skill ${skill.name}`}
                  icon={<Trash2 size={14} />}
                  onClick={() => void handleDelete(skill)}
                  data-testid={`skill-delete-${skill.name}`}
                />
              </li>
            ))}
          </ul>
        )}
        <div className="skill-form__actions">
          <Button
            variant="secondary"
            leftIcon={<Plus size={15} />}
            onClick={openAdd}
            data-testid="add-skill-button"
          >
            Add skill
          </Button>
          <Button
            variant="secondary"
            leftIcon={<Sparkles size={15} />}
            loading={addingStarters}
            onClick={() => void handleAddStarters()}
            data-testid="add-starter-skills"
          >
            Add starter skills
          </Button>
        </div>
        {formOpen && (
          <form
            className="skill-form"
            data-testid="skill-form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSave();
            }}
          >
            <Field
              label="Name"
              help="The slash command, e.g. disk-report (lowercase letters, digits and hyphens)."
              error={errors.name}
            >
              {(p) => (
                <Input
                  {...p}
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    setFormError(null);
                    setErrors((prev) => (prev.name ? { ...prev, name: "" } : prev));
                  }}
                  placeholder="disk-report"
                  data-testid="skill-name-input"
                />
              )}
            </Field>
            <Field label="Description" error={errors.description}>
              {(p) => (
                <Input
                  {...p}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="What this skill does (shown in the suggestion list)"
                  data-testid="skill-description-input"
                />
              )}
            </Field>
            <Field
              label="Prompt"
              help="Use {{servers}} for the servers in scope and {{input}} for text typed after the command."
              error={errors.prompt}
            >
              {(p) => (
                <Textarea
                  {...p}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  rows={5}
                  mono
                  data-testid="skill-prompt-input"
                />
              )}
            </Field>
            <label className="provider-enabled-row">
              <input
                type="checkbox"
                checked={planMode}
                onChange={(e) => setPlanMode(e.target.checked)}
                data-testid="skill-plan-mode"
              />
              <span>
                Plan mode for this turn (read-only; commands are only proposed)
              </span>
            </label>
            {errors.planMode && <p className="skill-form__error">{errors.planMode}</p>}
            {formError && (
              <p
                className="skill-form__error"
                role="alert"
                data-testid="skill-form-error"
              >
                {formError}
              </p>
            )}
            <div>
              <span className="micro-label">Preview (sample scope)</span>
              <pre
                className="skill-form__preview mono"
                data-testid="skill-form-preview"
              >
                {preview || "Type a prompt to preview it here."}
              </pre>
            </div>
            <div className="skill-form__actions">
              <Button
                variant="primary"
                type="submit"
                loading={saving}
                data-testid="skill-save"
              >
                {editingId ? "Save skill" : "Add skill"}
              </Button>
              <Button variant="ghost" onClick={resetForm} data-testid="skill-cancel">
                Cancel
              </Button>
            </div>
          </form>
        )}
      </div>
    </Card>
  );
}
