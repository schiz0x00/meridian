import { useEffect, useRef } from "react";
import { EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { json } from "@codemirror/lang-json";
import { search, openSearchPanel } from "@codemirror/search";
import { lineNumbers } from "@codemirror/view";
import { Button } from "../ui/Button";
import { CopyButton } from "../ui/CopyButton";

/** Read-only CodeMirror JSON view with search and copy. */
export function InspectView({ text }: { text: string }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: text,
        extensions: [
          lineNumbers(),
          json(),
          search({ top: true }),
          EditorView.editable.of(false),
          EditorView.contentAttributes.of({
            "aria-label": "Container inspect JSON",
            "data-testid": "inspect-editor",
          }),
          EditorView.theme({
            "&": { backgroundColor: "var(--surface-2)", color: "var(--text)" },
            ".cm-content": {
              fontFamily: "var(--font-mono)",
              fontSize: "12px",
            },
            ".cm-gutters": {
              backgroundColor: "var(--surface-2)",
              color: "var(--muted)",
              borderRight: "1px solid var(--line)",
            },
            ".cm-activeLine": { backgroundColor: "var(--surface-3)" },
            ".cm-searchMatch": { backgroundColor: "var(--amber)", color: "var(--bg)" },
          }),
        ],
      }),
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [text]);

  const find = (): void => {
    const view = viewRef.current;
    if (!view) return;
    view.focus();
    openSearchPanel(view);
  };

  return (
    <div className="inspect-view" data-testid="inspect-view">
      <div className="inspect-view__toolbar">
        <Button
          variant="secondary"
          size="sm"
          data-testid="inspect-search-button"
          onClick={find}
        >
          Search
        </Button>
        <CopyButton text={text} label="Copy JSON" variant="secondary" size="sm" />
      </div>
      <div ref={hostRef} className="inspect-view__editor" data-testid="inspect-code" />
    </div>
  );
}
