import { useMemo, useState } from "react";
import { KeyRound, Pencil, Plus, Trash2, X } from "lucide-react";
import type {
  AiProviderKind,
  AiProviderSnapshot,
  AiProviderTestResult,
  Settings,
} from "@shared/types";
import { toMeridianError } from "../../api/client";
import {
  PROVIDER_PRESETS,
  emptyProviderForm,
  formatLabel,
  hostOf,
  providerFormFromSnapshot,
  providerFormToInput,
  providerFormat,
  validateProviderForm,
  type ProviderFormState,
  type ProviderPreset,
} from "../../lib/assistant";
import { useAssistantStore } from "../../state/assistant";
import { useAppStore } from "../../state/app";
import { useUiStore } from "../../state/ui";
import { Badge } from "../ui/Badge";
import { Button } from "../ui/Button";
import { Checkbox } from "../ui/Checkbox";
import { Field } from "../ui/Field";
import { IconButton } from "../ui/IconButton";
import { Input } from "../ui/Input";
import { Modal } from "../ui/Modal";
import { Select } from "../ui/Select";
import { Switch } from "../ui/Switch";

const KIND_OPTIONS = [
  { value: "anthropic", label: "Anthropic" },
  { value: "openai", label: "OpenAI" },
  { value: "openai-compatible", label: "OpenAI-compatible" },
];

const REASONING_OPTIONS = [
  { value: "", label: "Default" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" },
  { value: "max", label: "Max" },
];

export function ProviderManager({
  open,
  onClose,
  onProvidersChanged,
}: {
  open: boolean;
  onClose: () => void;
  onProvidersChanged?: () => void;
}) {
  const providers = useAssistantStore((s) => s.providers);
  const saveProvider = useAssistantStore((s) => s.saveProvider);
  const deleteProvider = useAssistantStore((s) => s.deleteProvider);
  const testProvider = useAssistantStore((s) => s.testProvider);
  const busy = useAssistantStore((s) => s.busy);
  const requestConfirm = useUiStore((s) => s.requestConfirm);
  const pushToast = useUiStore((s) => s.pushToast);
  const settings = useAppStore((s) => s.snapshot?.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);

  const [editing, setEditing] = useState<AiProviderSnapshot | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<ProviderFormState>(() => emptyProviderForm());
  const [attempted, setAttempted] = useState(false);
  const [headersDirty, setHeadersDirty] = useState(false);
  const [testResults, setTestResults] = useState<Record<string, AiProviderTestResult>>(
    {},
  );
  const [presetId, setPresetId] = useState<string>("");
  const [showPresets, setShowPresets] = useState(true);

  const errors = useMemo(() => validateProviderForm(form), [form]);
  const visibleErrors = attempted ? errors : {};

  const openAdd = (preset?: ProviderPreset): void => {
    setEditing(null);
    setForm(emptyProviderForm(preset));
    setPresetId(preset?.id ?? "");
    setShowPresets(preset === undefined);
    setAttempted(false);
    setHeadersDirty(false);
    setFormOpen(true);
  };

  const openEdit = (p: AiProviderSnapshot): void => {
    setEditing(p);
    setForm(providerFormFromSnapshot(p));
    setPresetId("");
    setAttempted(false);
    setHeadersDirty(false);
    setFormOpen(true);
  };

  const applyPreset = (preset: ProviderPreset): void => {
    setPresetId(preset.id);
    setShowPresets(false);
    setForm((f) => ({
      ...f,
      name: preset.label,
      kind: preset.kind,
      baseUrl: preset.baseUrl,
      model: preset.model,
    }));
  };

  const patch = (p: Partial<ProviderFormState>): void =>
    setForm((f) => ({ ...f, ...p }));

  const handleSave = async (): Promise<void> => {
    setAttempted(true);
    const errs = validateProviderForm(form);
    if (Object.keys(errs).length > 0) return;
    const input = providerFormToInput(form, { editing: editing !== null });
    // Extra headers: if user touched rows and none have values on edit, clear.
    if (editing && headersDirty) {
      const rows = form.extraHeaders.filter((r) => r.name.trim() && r.value);
      if (rows.length === 0) input.extraHeaders = null;
    }
    const saved = await saveProvider(input, editing?.id);
    if (saved) {
      pushToast({
        kind: "success",
        title: editing ? "Provider updated" : "Provider added",
      });
      setFormOpen(false);
      onProvidersChanged?.();
    }
  };

  const handleDelete = async (p: AiProviderSnapshot): Promise<void> => {
    const ok = await requestConfirm({
      title: `Delete provider “${p.name}”?`,
      message:
        "The provider and its stored API key will be removed. Conversations using it may become unusable.",
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!ok) return;
    if (await deleteProvider(p.id)) {
      pushToast({ kind: "success", title: "Provider deleted" });
      onProvidersChanged?.();
    }
  };

  const handleTest = async (p: AiProviderSnapshot): Promise<void> => {
    const result = await testProvider(p.id);
    if (result) setTestResults((r) => ({ ...r, [p.id]: result }));
  };

  const handleSetDefault = async (p: AiProviderSnapshot): Promise<void> => {
    const patchSettings: Parameters<typeof updateSettings>[0] = {
      assistant: { defaultProviderId: p.id },
    } as Partial<Settings>;
    try {
      await updateSettings(patchSettings);
      pushToast({ kind: "success", title: "Default provider updated" });
    } catch (error) {
      pushToast({
        kind: "error",
        title: "Couldn't set default provider",
        message: toMeridianError(error).message,
      });
    }
  };

  const defaultId = settings?.assistant?.defaultProviderId ?? null;
  const selectedPreset = PROVIDER_PRESETS.find((p) => p.id === presetId);

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        title="AI providers"
        width={720}
        footer={
          <Button
            variant="primary"
            leftIcon={<Plus size={15} />}
            onClick={() => openAdd()}
            data-testid="add-provider-button"
          >
            Add provider
          </Button>
        }
      >
        <div data-testid="provider-manager">
          {providers.length === 0 ? (
            <p className="muted" data-testid="provider-empty">
              No providers yet. Add one to start chatting — a provider is a wire format
              plus a base URL, a model, and optionally an API key.
            </p>
          ) : (
            <ul className="provider-list">
              {providers.map((p) => {
                const test = testResults[p.id];
                const isDefault =
                  defaultId === p.id ||
                  (defaultId === null && providers[0]?.id === p.id);
                return (
                  <li
                    key={p.id}
                    className="provider-row"
                    data-testid={`provider-row-${p.id}`}
                  >
                    <div className="provider-row__main">
                      <span className="provider-row__name">{p.name}</span>
                      {isDefault && <Badge tone="accent">Default</Badge>}
                      {!p.enabled && <Badge tone="neutral">Disabled</Badge>}
                      <Badge tone="blue">{formatLabel(providerFormat(p.kind))}</Badge>
                      <span className="provider-row__meta mono">
                        {hostOf(p.baseUrl)} · {p.model}
                      </span>
                      <span className="provider-row__meta provider-row__key">
                        <KeyRound size={12} aria-hidden="true" />
                        {p.hasApiKey ? "API key saved" : "No API key"}
                      </span>
                      {test && (
                        <span
                          className="provider-row__test"
                          data-testid={`provider-test-result-${p.id}`}
                          role="status"
                        >
                          {test.ok
                            ? `OK — ${test.model} answered in ${test.latencyMs} ms`
                            : `Failed: ${test.message ?? "unknown error"}`}
                        </span>
                      )}
                    </div>
                    <div className="provider-row__actions">
                      <Button
                        size="sm"
                        variant="secondary"
                        loading={Boolean(busy[`test-${p.id}`])}
                        onClick={() => void handleTest(p)}
                        data-testid={`provider-test-${p.id}`}
                      >
                        Test
                      </Button>
                      {!isDefault && (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => void handleSetDefault(p)}
                          data-testid={`provider-default-${p.id}`}
                        >
                          Set default
                        </Button>
                      )}
                      <IconButton
                        label={`Edit provider ${p.name}`}
                        icon={<Pencil size={14} />}
                        onClick={() => openEdit(p)}
                        data-testid={`provider-edit-${p.id}`}
                      />
                      <IconButton
                        label={`Delete provider ${p.name}`}
                        icon={<Trash2 size={14} />}
                        onClick={() => void handleDelete(p)}
                        data-testid={`provider-delete-${p.id}`}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </Modal>

      <Modal
        open={formOpen}
        onClose={() => setFormOpen(false)}
        title={editing ? `Edit provider` : "Add provider"}
        width={640}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => setFormOpen(false)}
              data-testid="provider-cancel"
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              loading={Boolean(busy.saveProvider)}
              onClick={() => void handleSave()}
              data-testid="provider-save"
            >
              {editing ? "Save changes" : "Add provider"}
            </Button>
          </>
        }
      >
        <form
          className="form-stack"
          data-testid="provider-form"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSave();
          }}
        >
          {!editing && !showPresets && selectedPreset && (
            <p className="provider-preset-line" data-testid="provider-preset-line">
              Preset: {selectedPreset.label}{" "}
              <button
                type="button"
                className="provider-preset-change"
                onClick={() => setShowPresets(true)}
                data-testid="provider-preset-change"
              >
                Change
              </button>
            </p>
          )}
          {!editing && showPresets && (
            <div className="provider-presets">
              <p className="field__label">
                Start from a preset (everything stays editable)
              </p>
              <div
                className="provider-presets__grid"
                role="group"
                aria-label="Provider presets"
              >
                {PROVIDER_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={`preset-chip ${presetId === preset.id ? "preset-chip--active" : ""}`}
                    onClick={() => applyPreset(preset)}
                    data-testid={`provider-preset-${preset.id}`}
                    aria-pressed={presetId === preset.id}
                  >
                    <span>{preset.label}</span>
                    <small>{preset.description}</small>
                  </button>
                ))}
              </div>
            </div>
          )}

          <p className="muted provider-format-help">
            Anthropic format speaks the Anthropic Messages API; OpenAI format speaks the
            OpenAI chat-completions API. Any hosted or local model that speaks one of
            these two formats works.
          </p>

          <Field label="Name" required error={visibleErrors.name}>
            {(props) => (
              <Input
                {...props}
                value={form.name}
                onChange={(e) => patch({ name: e.target.value })}
                placeholder="My provider"
                data-testid="provider-name"
              />
            )}
          </Field>

          <Field label="Format" required help="The wire format the endpoint speaks.">
            {(props) => (
              <Select
                {...props}
                label="Format"
                hideLabel
                value={form.kind}
                onChange={(v) => patch({ kind: v as AiProviderKind })}
                options={KIND_OPTIONS}
                testId="provider-kind"
              />
            )}
          </Field>

          <Field label="Base URL" required error={visibleErrors.baseUrl}>
            {(props) => (
              <Input
                {...props}
                value={form.baseUrl}
                onChange={(e) => patch({ baseUrl: e.target.value })}
                placeholder={
                  form.kind === "anthropic"
                    ? "https://api.anthropic.com"
                    : "https://api.example.com/v1"
                }
                inputMode="url"
                data-testid="provider-base-url"
              />
            )}
          </Field>

          <Field
            label="Model"
            required
            error={visibleErrors.model}
            help={
              selectedPreset?.modelSuggestion
                ? `Suggestion: ${selectedPreset.modelSuggestion}`
                : undefined
            }
          >
            {(props) => (
              <Input
                {...props}
                value={form.model}
                onChange={(e) => patch({ model: e.target.value })}
                placeholder={selectedPreset?.modelSuggestion ?? "Model id"}
                data-testid="provider-model"
              />
            )}
          </Field>

          <Field
            label="API key"
            error={visibleErrors.apiKey}
            help={
              editing
                ? form.clearApiKey
                  ? "The saved key will be removed."
                  : "Leave empty to keep the saved key."
                : "Optional for local providers. Stored only on this device."
            }
          >
            {(props) => (
              <div className="provider-key-row">
                <Input
                  {...props}
                  type="password"
                  value={form.apiKey}
                  disabled={form.clearApiKey}
                  onChange={(e) => patch({ apiKey: e.target.value })}
                  placeholder={
                    editing && !form.clearApiKey ? "•••••••• (saved)" : "sk-…"
                  }
                  autoComplete="off"
                  data-testid="provider-api-key"
                />
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() =>
                    patch(
                      editing
                        ? { clearApiKey: !form.clearApiKey, apiKey: "" }
                        : { apiKey: "" },
                    )
                  }
                  data-testid="provider-clear-key"
                >
                  {editing && form.clearApiKey ? "Undo clear" : "Clear"}
                </Button>
              </div>
            )}
          </Field>

          <div className="provider-advanced">
            <p className="field__label">Advanced</p>
            <Field label="Max output tokens" error={visibleErrors.maxOutputTokens}>
              {(props) => (
                <Input
                  {...props}
                  value={form.maxOutputTokens}
                  onChange={(e) => patch({ maxOutputTokens: e.target.value })}
                  inputMode="numeric"
                  placeholder="Format default"
                  data-testid="provider-max-tokens"
                />
              )}
            </Field>

            {form.kind === "anthropic" && (
              <Field
                label="API version"
                error={visibleErrors.apiVersion}
                help="Anthropic-version header; blank uses the default."
              >
                {(props) => (
                  <Input
                    {...props}
                    value={form.apiVersion}
                    onChange={(e) => patch({ apiVersion: e.target.value })}
                    placeholder="2026-10-21"
                    data-testid="provider-api-version"
                  />
                )}
              </Field>
            )}

            <Field label="Reasoning effort">
              {(props) => (
                <Select
                  {...props}
                  label="Reasoning effort"
                  hideLabel
                  value={form.reasoningEffort}
                  onChange={(v) => patch({ reasoningEffort: v })}
                  options={REASONING_OPTIONS}
                  testId="provider-reasoning"
                />
              )}
            </Field>

            <div>
              <p className="field__label" id="provider-headers-label">
                Extra headers
              </p>
              {visibleErrors.extraHeaders && (
                <p className="field__error" role="alert">
                  {visibleErrors.extraHeaders}
                </p>
              )}
              <div aria-labelledby="provider-headers-label">
                {form.extraHeaders.map((row, i) => (
                  <div key={i} className="provider-header-row">
                    <Input
                      aria-label={`Extra header name ${i + 1}`}
                      value={row.name}
                      onChange={(e) => {
                        setHeadersDirty(true);
                        const rows = [...form.extraHeaders];
                        rows[i] = { ...rows[i]!, name: e.target.value };
                        patch({ extraHeaders: rows });
                      }}
                      placeholder="X-Custom-Header"
                      data-testid={`provider-header-name-${i}`}
                    />
                    <Input
                      aria-label={`Extra header value ${i + 1}`}
                      type="password"
                      value={row.value}
                      onChange={(e) => {
                        setHeadersDirty(true);
                        const rows = [...form.extraHeaders];
                        rows[i] = { ...rows[i]!, value: e.target.value };
                        patch({ extraHeaders: rows });
                      }}
                      placeholder="Value"
                      autoComplete="off"
                      data-testid={`provider-header-value-${i}`}
                    />
                    <IconButton
                      label={`Remove extra header ${i + 1}`}
                      icon={<X size={14} />}
                      onClick={() => {
                        setHeadersDirty(true);
                        patch({
                          extraHeaders: form.extraHeaders.filter((_, j) => j !== i),
                        });
                      }}
                    />
                  </div>
                ))}
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setHeadersDirty(true);
                    patch({
                      extraHeaders: [...form.extraHeaders, { name: "", value: "" }],
                    });
                  }}
                  data-testid="provider-add-header"
                >
                  Add header
                </Button>
              </div>
            </div>

            <Checkbox
              checked={form.allowInsecure}
              onChange={(v) => patch({ allowInsecure: v })}
              label="Allow insecure private-network HTTP"
            />
            {form.allowInsecure && (
              <p className="provider-insecure-warning" role="note">
                Warning: traffic to a private-network host will be sent over plain HTTP,
                unencrypted. Only enable this on a network you trust.
              </p>
            )}

            <label className="provider-enabled-row">
              <Switch
                checked={form.enabled}
                onChange={(v) => patch({ enabled: v })}
                aria-label="Provider enabled"
              />
              <span>Enabled</span>
            </label>
          </div>
        </form>
      </Modal>
    </>
  );
}
