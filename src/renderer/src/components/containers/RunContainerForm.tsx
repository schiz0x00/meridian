import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "../ui/Button";
import { Field } from "../ui/Field";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";
import { Textarea } from "../ui/Textarea";
import {
  hasRunFormErrors,
  validateRunForm,
  type RunFormErrors,
  type RunFormState,
} from "../../lib/containers";

export interface RunContainerFormProps {
  mode: "run" | "template";
  initial: RunFormState;
  submitLabel: string;
  busy?: boolean;
  /** Stable testid prefix, e.g. "run" or "template". */
  testIdPrefix: string;
  onSubmit: (form: RunFormState) => void;
  onCancel: () => void;
}

interface ListField {
  key: "ports" | "env" | "mounts" | "labels";
  label: string;
  placeholder: string;
}

const LIST_FIELDS: ListField[] = [
  { key: "ports", label: "Ports", placeholder: "8080:80/tcp" },
  { key: "env", label: "Environment", placeholder: "KEY=value" },
  { key: "mounts", label: "Mounts", placeholder: "volume:/data:ro" },
  { key: "labels", label: "Labels", placeholder: "app=web" },
];

export function RunContainerForm({
  mode,
  initial,
  submitLabel,
  busy = false,
  testIdPrefix,
  onSubmit,
  onCancel,
}: RunContainerFormProps) {
  const [form, setForm] = useState<RunFormState>(initial);
  const [errors, setErrors] = useState<RunFormErrors>({
    ports: {},
    env: {},
    mounts: {},
    labels: {},
  });
  const [attempted, setAttempted] = useState(false);

  const nameLabel = mode === "template" ? "Template name" : "Container name";

  const update = (patch: Partial<RunFormState>): void => {
    const next = { ...form, ...patch };
    setForm(next);
    if (attempted) setErrors(validateRunForm(next, mode));
  };

  const setRow = (key: ListField["key"], index: number, value: string): void => {
    const rows = [...form[key]];
    rows[index] = value;
    update({ [key]: rows } as Partial<RunFormState>);
  };

  const addRow = (key: ListField["key"]): void => {
    update({ [key]: [...form[key], ""] } as Partial<RunFormState>);
  };

  const removeRow = (key: ListField["key"], index: number): void => {
    update({ [key]: form[key].filter((_, i) => i !== index) } as Partial<RunFormState>);
  };

  const submit = (event: React.FormEvent): void => {
    event.preventDefault();
    const nextErrors = validateRunForm(form, mode);
    setErrors(nextErrors);
    setAttempted(true);
    if (hasRunFormErrors(nextErrors)) return;
    onSubmit(form);
  };

  return (
    <form
      className="container-form"
      onSubmit={submit}
      noValidate
      data-testid={`${testIdPrefix}-form`}
    >
      {errors.form && (
        <p
          className="form-error"
          role="alert"
          data-testid={`${testIdPrefix}-form-error`}
        >
          {errors.form}
        </p>
      )}
      <div className="form-grid-2">
        <Field
          label="Image"
          required
          error={attempted ? errors.image : undefined}
          help="e.g. busybox:1.36"
        >
          {(p) => (
            <Input
              {...p}
              data-testid={`${testIdPrefix}-image`}
              mono
              value={form.image}
              onChange={(e) => update({ image: e.target.value })}
              placeholder="busybox:1.36"
              autoComplete="off"
            />
          )}
        </Field>
        <Field
          label={nameLabel}
          required={mode === "template"}
          error={attempted ? errors.name : undefined}
          help={mode === "run" ? "Optional — generated when empty" : undefined}
        >
          {(p) => (
            <Input
              {...p}
              data-testid={`${testIdPrefix}-name`}
              mono
              value={form.name}
              onChange={(e) => update({ name: e.target.value })}
              placeholder={mode === "template" ? "tick-worker" : "my-container"}
              autoComplete="off"
            />
          )}
        </Field>
      </div>

      <Field label="Command" error={attempted ? errors.command : undefined}>
        {(p) => (
          <Textarea
            {...p}
            data-testid={`${testIdPrefix}-command`}
            mono
            rows={2}
            value={form.command}
            onChange={(e) => update({ command: e.target.value })}
            placeholder="sh -c 'echo tick'"
            autoComplete="off"
          />
        )}
      </Field>

      {LIST_FIELDS.map((field) => (
        <fieldset key={field.key} className="container-form__list">
          <legend>{field.label}</legend>
          {form[field.key].map((value, index) => {
            const rowError = attempted ? errors[field.key][index] : undefined;
            return (
              <div key={index} className="container-form__row">
                <div className="container-form__row-input">
                  <Input
                    data-testid={`${testIdPrefix}-${field.key}-${index}`}
                    aria-label={`${field.label} ${index + 1}`}
                    aria-invalid={rowError ? true : undefined}
                    mono
                    value={value}
                    onChange={(e) => setRow(field.key, index, e.target.value)}
                    placeholder={field.placeholder}
                    autoComplete="off"
                  />
                  {rowError && (
                    <p
                      className="field__error"
                      role="alert"
                      data-testid={`${testIdPrefix}-${field.key}-${index}-error`}
                    >
                      {rowError}
                    </p>
                  )}
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  leftIcon={<Trash2 size={14} />}
                  aria-label={`Remove ${field.label} ${index + 1}`}
                  onClick={() => removeRow(field.key, index)}
                >
                  Remove
                </Button>
              </div>
            );
          })}
          <Button
            variant="ghost"
            size="sm"
            leftIcon={<Plus size={14} />}
            data-testid={`${testIdPrefix}-${field.key}-add`}
            onClick={() => addRow(field.key)}
          >
            Add {field.label.replace(/s$/, "").toLowerCase()}
          </Button>
          {field.key === "ports" && (
            <p className="muted small">Format: [ip:]hostPort:containerPort[/tcp|udp]</p>
          )}
        </fieldset>
      ))}

      <div className="form-grid-2">
        <Field label="Restart policy">
          {() => (
            <Select
              label="Restart policy"
              hideLabel
              value={form.restartPolicy}
              onChange={(v) => update({ restartPolicy: v })}
              options={[
                { value: "no", label: "No restart" },
                { value: "always", label: "Always" },
                { value: "unless-stopped", label: "Unless stopped" },
                { value: "on-failure", label: "On failure" },
              ]}
              testId={`${testIdPrefix}-restart-policy`}
            />
          )}
        </Field>
        <Field label="Network" error={attempted ? errors.network : undefined}>
          {(p) => (
            <Input
              {...p}
              data-testid={`${testIdPrefix}-network`}
              mono
              value={form.network}
              onChange={(e) => update({ network: e.target.value })}
              placeholder="bridge"
              autoComplete="off"
            />
          )}
        </Field>
      </div>

      <div className="container-form__actions">
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="submit"
          variant="primary"
          loading={busy}
          data-testid={`${testIdPrefix}-submit`}
        >
          {busy ? "Working…" : submitLabel}
        </Button>
      </div>
    </form>
  );
}
