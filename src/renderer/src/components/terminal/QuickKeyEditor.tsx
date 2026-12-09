import { useState } from "react";
import { ArrowDown, ArrowUp, Pin, Plus, Trash2 } from "lucide-react";
import type { CustomQuickKey, Snippet } from "@shared/types";
import { moveQuickKey } from "../../lib/terminal-pure";
import { Button } from "../ui/Button";
import { IconButton } from "../ui/IconButton";
import { Input } from "../ui/Input";
import { Select } from "../ui/Select";

const MAX_QUICK_KEYS = 24;
const MAX_LABEL_CHARS = 64;
const MAX_PAYLOAD_CHARS = 512;

interface QuickKeyEditorProps {
  quickKeys: readonly CustomQuickKey[];
  snippets: readonly Snippet[];
  onChange: (next: CustomQuickKey[]) => void;
}

function newKeyId(): string {
  return `qk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Custom quick-key editor (T10b, C6): label + payload (key chord such as
 * `Ctrl+R` / `Alt+.` / `F5`, or literal text with `\n`, `\t`, `\e`, `\xNN`
 * escapes), reorder, delete, up to 24 keys. Snippets can be pinned as
 * literal "send text" keys (command without a trailing newline).
 */
export function QuickKeyEditor({ quickKeys, snippets, onChange }: QuickKeyEditorProps) {
  const [label, setLabel] = useState("");
  const [payload, setPayload] = useState("");
  const [snippetId, setSnippetId] = useState("");
  const [error, setError] = useState<string | null>(null);

  const atMax = quickKeys.length >= MAX_QUICK_KEYS;

  const addKey = (): void => {
    const trimmedLabel = label.trim();
    if (!trimmedLabel || trimmedLabel.length > MAX_LABEL_CHARS) {
      setError(`Label must be 1–${MAX_LABEL_CHARS} characters.`);
      return;
    }
    if (!payload || payload.length > MAX_PAYLOAD_CHARS) {
      setError(`Payload must be 1–${MAX_PAYLOAD_CHARS} characters.`);
      return;
    }
    if (atMax) {
      setError(`At most ${MAX_QUICK_KEYS} custom keys are allowed.`);
      return;
    }
    setError(null);
    onChange([...quickKeys, { id: newKeyId(), label: trimmedLabel, payload }]);
    setLabel("");
    setPayload("");
  };

  const pinSnippet = (): void => {
    const snippet = snippets.find((s) => s.id === snippetId);
    if (!snippet) {
      setError("Choose a snippet to pin.");
      return;
    }
    if (atMax) {
      setError(`At most ${MAX_QUICK_KEYS} custom keys are allowed.`);
      return;
    }
    // No trailing newline: the user reviews the command in the shell and
    // presses Enter themselves.
    const command = snippet.command.replace(/[\r\n]+$/, "");
    if (!command || command.length > MAX_PAYLOAD_CHARS) {
      setError(`Snippet command must be 1–${MAX_PAYLOAD_CHARS} characters to pin.`);
      return;
    }
    setError(null);
    onChange([
      ...quickKeys,
      {
        id: newKeyId(),
        label: snippet.name.trim().slice(0, MAX_LABEL_CHARS) || "Snippet",
        payload: command,
        literal: true,
      },
    ]);
  };

  const removeKey = (id: string): void => {
    onChange(quickKeys.filter((k) => k.id !== id));
  };

  return (
    <div className="quickkey-editor" data-testid="quickkey-editor">
      <p className="small muted">
        Custom keys appear after the built-in quick keys. Payload is a key chord
        (Ctrl+R, Alt+., F5) or literal text with \n, \t, \e and \xNN escapes.
      </p>

      {quickKeys.length > 0 && (
        <ul className="quickkey-editor__list" aria-label="Custom quick keys">
          {quickKeys.map((key, index) => (
            <li key={key.id} className="quickkey-editor__item">
              <span className="mono quickkey-editor__label">{key.label}</span>
              <span className="mono small muted quickkey-editor__payload">
                {key.literal ? key.payload : key.payload}
              </span>
              <span className="term-pane__spacer" />
              <IconButton
                label={`Move ${key.label} up`}
                data-testid={`quickkey-move-up-${key.id}`}
                size="sm"
                icon={<ArrowUp size={13} />}
                disabled={index === 0}
                onClick={() => onChange(moveQuickKey(quickKeys, key.id, -1))}
              />
              <IconButton
                label={`Move ${key.label} down`}
                data-testid={`quickkey-move-down-${key.id}`}
                size="sm"
                icon={<ArrowDown size={13} />}
                disabled={index === quickKeys.length - 1}
                onClick={() => onChange(moveQuickKey(quickKeys, key.id, 1))}
              />
              <IconButton
                label={`Delete quick key ${key.label}`}
                data-testid={`quickkey-delete-${key.id}`}
                size="sm"
                icon={<Trash2 size={13} />}
                onClick={() => removeKey(key.id)}
              />
            </li>
          ))}
        </ul>
      )}

      <div className="quickkey-editor__add">
        <label className="quickkey-editor__field">
          <span>Label</span>
          <Input
            aria-label="New quick key label"
            data-testid="quickkey-new-label"
            value={label}
            maxLength={MAX_LABEL_CHARS}
            placeholder="e.g. Reload"
            onChange={(e) => setLabel(e.target.value)}
          />
        </label>
        <label className="quickkey-editor__field">
          <span>Send</span>
          <Input
            aria-label="New quick key payload"
            data-testid="quickkey-new-payload"
            value={payload}
            maxLength={MAX_PAYLOAD_CHARS}
            placeholder={String.raw`Ctrl+R or text\n`}
            onChange={(e) => setPayload(e.target.value)}
          />
        </label>
        <Button
          variant="secondary"
          data-testid="quickkey-add"
          leftIcon={<Plus size={14} />}
          disabled={atMax}
          onClick={addKey}
        >
          Add key
        </Button>
      </div>

      {snippets.length > 0 && (
        <div className="quickkey-editor__add">
          <span data-testid="quickkey-snippet-picker">
            <Select
              label="Snippet to pin"
              hideLabel
              value={snippetId}
              placeholder="Pin a snippet…"
              onChange={setSnippetId}
              options={snippets.map((s) => ({
                value: s.id,
                label: s.name,
                description: s.command.slice(0, 48),
              }))}
            />
          </span>
          <Button
            variant="secondary"
            data-testid="quickkey-pin-snippet"
            leftIcon={<Pin size={14} />}
            disabled={atMax || !snippetId}
            onClick={pinSnippet}
          >
            Pin snippet
          </Button>
        </div>
      )}

      {error && (
        <p className="small" role="alert" data-testid="quickkey-error">
          {error}
        </p>
      )}
      <p className="small muted">
        {quickKeys.length} of {MAX_QUICK_KEYS} custom keys used.
      </p>
    </div>
  );
}
