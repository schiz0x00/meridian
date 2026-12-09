import { useEffect, useRef } from "react";
import { EditorState } from "@codemirror/state";
import {
  crosshairCursor,
  drawSelection,
  EditorView,
  highlightActiveLine,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import {
  bracketMatching,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import { search, searchKeymap } from "@codemirror/search";
import { oneDark } from "@codemirror/theme-one-dark";
import { resolveTheme } from "../../lib/theme";
import { useAppStore } from "../../state/app";

const lightTheme = EditorView.theme(
  {
    "&": { backgroundColor: "transparent", color: "var(--text)" },
    ".cm-content": { fontFamily: "var(--font-mono)", fontSize: "12.5px" },
    ".cm-gutters": {
      backgroundColor: "transparent",
      color: "var(--faint)",
      borderRight: "1px solid var(--line)",
    },
    ".cm-activeLineGutter": { backgroundColor: "var(--surface-2)" },
    ".cm-activeLine": { backgroundColor: "var(--surface-2)" },
    ".cm-selectionBackground": { backgroundColor: "var(--accent-tint)" },
    "&.cm-focused .cm-selectionBackground": {
      backgroundColor: "var(--accent-tint)",
    },
    ".cm-cursor": { borderLeftColor: "var(--accent)" },
  },
  { dark: false },
);

export interface ScriptCodeEditorProps {
  value: string;
  onChange: (value: string) => void;
  testId?: string;
  ariaLabel: string;
  placeholder?: string;
}

/**
 * CodeMirror shell-ish editor (no shell language package is installed, so
 * plain highlighting with line numbers). The view is created once (and
 * recreated only on theme change, preserving the current document);
 * external `value` changes (snippet selection, save, duplicate) are synced
 * into the live view by the effect below, and typing syncs outward through
 * onChange without recreating the view. Recreating the view on a
 * "document identity" change with a stale initial value was the cause of
 * the editor showing an empty document after saving a snippet.
 */
export function ScriptCodeEditor({
  value,
  onChange,
  testId,
  ariaLabel,
  placeholder,
}: ScriptCodeEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);
  const ariaLabelRef = useRef(ariaLabel);
  useEffect(() => {
    ariaLabelRef.current = ariaLabel;
  }, [ariaLabel]);
  const initialValueRef = useRef(value);
  const settings = useAppStore((s) => s.snapshot?.settings);
  const dark = settings ? resolveTheme(settings.theme) === "dark" : true;

  // Create the view once (and on theme change, preserving the live doc).
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const doc = viewRef.current?.state.doc.toString() ?? initialValueRef.current;
    const state = EditorState.create({
      doc,
      extensions: [
        lineNumbers(),
        foldGutter(),
        highlightActiveLine(),
        drawSelection(),
        rectangularSelection(),
        crosshairCursor(),
        history(),
        indentOnInput(),
        bracketMatching(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        dark ? oneDark : lightTheme,
        search({ top: true }),
        EditorView.lineWrapping,
        keymap.of([
          ...defaultKeymap,
          ...historyKeymap,
          ...foldKeymap,
          ...searchKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
        EditorView.contentAttributes.of({ "aria-label": ariaLabelRef.current }),
        EditorView.theme({
          "&": { height: "100%" },
          ".cm-scroller": { fontFamily: "var(--font-mono)", fontSize: "12.5px" },
          ".cm-content": { minHeight: "100%" },
          ".cm-placeholder": { color: "var(--muted)" },
          /* oneDark's gutter colour fails contrast on dark surfaces. */
          ".cm-gutters": { color: "var(--muted)", backgroundColor: "transparent" },
          ".cm-lineNumbers .cm-gutterElement": { color: "var(--muted)" },
        }),
      ],
    });
    viewRef.current?.destroy();
    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    return () => {
      view.destroy();
      if (viewRef.current === view) viewRef.current = null;
    };
    // Initial doc only (via refs); external changes sync in the effect below.
  }, [dark]);

  // Sync external value changes (snippet selection, revert, duplicate).
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const doc = view.state.doc.toString();
    if (doc !== value) {
      view.dispatch({ changes: { from: 0, to: doc.length, insert: value } });
    }
  }, [value]);

  return (
    <div
      ref={hostRef}
      className="script-cm"
      data-testid={testId}
      aria-label={ariaLabel}
      data-placeholder={placeholder ?? ""}
    />
  );
}
