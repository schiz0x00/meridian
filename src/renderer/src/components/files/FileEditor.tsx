/**
 * Text editor drawer for the Files page (CodeMirror 6). One editor instance
 * per opened file; Save/Revert/Close live in the drawer footer, with a
 * conflict panel when the file changed on the server since it was read.
 */
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Download, RotateCcw, Save } from "lucide-react";
import { EditorState, type Extension } from "@codemirror/state";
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
import { javascript } from "@codemirror/lang-javascript";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { sql } from "@codemirror/lang-sql";
import { formatBytes, formatDateTime } from "@shared/format";
import { Button } from "../ui/Button";
import { Drawer } from "../ui/Drawer";
import { Skeleton } from "../ui/Skeleton";
import { toMeridianError } from "../../api/client";
import { baseName, detectLanguage } from "../../lib/files";
import { resolveTheme } from "../../lib/theme";
import { useAppStore } from "../../state/app";
import { useFilesStore } from "../../state/files";
import { useUiStore } from "../../state/ui";

function languageExtension(fileName: string): Extension | undefined {
  const lower = fileName.toLowerCase();
  switch (detectLanguage(fileName)) {
    case "javascript":
      return javascript({ jsx: lower.endsWith(".jsx") });
    case "typescript":
      return javascript({
        typescript: true,
        jsx: lower.endsWith(".tsx"),
      });
    case "json":
      return json();
    case "css":
      return css();
    case "html":
      return html();
    case "markdown":
      return markdown();
    case "python":
      return python();
    case "sql":
      return sql();
    default:
      return undefined;
  }
}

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

export function FileEditor() {
  const editor = useFilesStore((s) => s.editor);
  const settings = useAppStore((s) => s.snapshot?.settings);
  const pushToast = useUiStore((s) => s.pushToast);
  const requestConfirm = useUiStore((s) => s.requestConfirm);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const viewKeyRef = useRef<string | null>(null);

  /* Drawer takes ~60% of the window width, at least 640px. */
  const [windowWidth, setWindowWidth] = useState(() =>
    typeof window === "undefined" ? 1440 : window.innerWidth,
  );
  useEffect(() => {
    const onResize = (): void => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const drawerWidth = Math.max(
    640,
    Math.min(Math.floor(windowWidth * 0.6), Math.max(640, windowWidth - 16)),
  );
  const saveRef = useRef<() => void>(() => undefined);

  const dark = settings ? resolveTheme(settings.theme) === "dark" : true;

  const doSave = async (overwrite = false): Promise<void> => {
    const store = useFilesStore.getState();
    if (!store.editor || store.editor.saving) return;
    try {
      const saved = await store.saveEditor({ overwrite });
      if (saved) {
        pushToast({ kind: "success", title: "File saved" });
      }
      // CONFLICT is surfaced in the conflict panel; saveEditor returns false.
    } catch (error) {
      const err = toMeridianError(error);
      store.setEditorError(err.message);
      pushToast({ kind: "error", title: "Couldn't save file", message: err.message });
    }
  };

  useEffect(() => {
    saveRef.current = () => {
      void doSave(false);
    };
  });

  /* Set from the sudo confirmation until the save settles, so that Escape in
   * it or in the password dialog does not also close the editor. */
  const sudoBusyRef = useRef(false);

  const doSudoSave = async (): Promise<void> => {
    const asked = useFilesStore.getState().editor;
    if (!asked?.sudoOffer || asked.saving || sudoBusyRef.current) return;
    sudoBusyRef.current = true;
    try {
      const server = useAppStore
        .getState()
        .snapshot?.servers.find((s) => s.id === asked.serverId);
      const ok = await requestConfirm({
        title: "Save with sudo?",
        message:
          `“${asked.path}” on ${server?.name ?? asked.serverId} will be written as root.` +
          (asked.sudoOffer.overwrite
            ? " This replaces the newer version on the server."
            : ""),
        confirmLabel: "Save with sudo",
        destructive: true,
      });
      const store = useFilesStore.getState();
      // Only the file that was named in the confirmation.
      if (
        !ok ||
        store.editor?.serverId !== asked.serverId ||
        store.editor.path !== asked.path
      ) {
        return;
      }
      if (await store.saveEditorWithSudo()) {
        pushToast({ kind: "success", title: "File saved" });
      }
    } catch (error) {
      const err = toMeridianError(error);
      pushToast({ kind: "error", title: "Couldn't save file", message: err.message });
    } finally {
      // Not at once: the Escape that dismissed the confirmation may still be
      // on its way to this drawer's listener.
      setTimeout(() => {
        sudoBusyRef.current = false;
      }, 0);
    }
  };

  const handleClose = async (): Promise<void> => {
    if (sudoBusyRef.current) return;
    const store = useFilesStore.getState();
    if (store.editor?.dirty) {
      const ok = await requestConfirm({
        title: "Discard unsaved changes?",
        message: `“${baseName(store.editor.path)}” has unsaved changes. Closing will discard them.`,
        confirmLabel: "Discard changes",
        destructive: true,
      });
      if (!ok) return;
    }
    store.closeEditor();
  };

  /* Primitive snapshots so effect deps stay stable while typing. */
  const edServerId = editor?.serverId ?? null;
  const edPath = editor?.path ?? null;
  const edOriginal = editor?.originalContent ?? "";
  const edLoading = editor?.loading ?? false;
  const edReadOnly = editor?.readOnlyReason ?? null;
  const edDirty = editor?.dirty ?? false;

  /* Create / recreate the CodeMirror view for the opened file. */
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !edPath || edLoading || edReadOnly) return;
    const key = `${edServerId}:${edPath}:${dark ? "dark" : "light"}`;
    if (viewRef.current && viewKeyRef.current === key) return;
    viewKeyRef.current = key;
    viewRef.current?.destroy();

    const language = languageExtension(edPath);
    const state = EditorState.create({
      doc: edOriginal,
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
        syntaxHighlighting(dark ? defaultHighlightStyle : defaultHighlightStyle, {
          fallback: true,
        }),
        dark ? oneDark : lightTheme,
        search({ top: true }),
        EditorView.lineWrapping,
        keymap.of([
          ...defaultKeymap,
          ...historyKeymap,
          ...foldKeymap,
          ...searchKeymap,
          indentWithTab,
          {
            key: "Mod-s",
            preventDefault: true,
            run: () => {
              saveRef.current();
              return true;
            },
          },
        ]),
        EditorView.contentAttributes.of({
          "aria-label": `Editor for ${baseName(edPath)}`,
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            useFilesStore.getState().setEditorContent(update.state.doc.toString());
          }
        }),
        EditorView.theme({
          "&": { height: "100%" },
          ".cm-scroller": { fontFamily: "var(--font-mono)", fontSize: "12.5px" },
          ".cm-content": { minHeight: "100%" },
          ".cm-gutters": { color: "var(--muted)", backgroundColor: "transparent" },
          ".cm-lineNumbers .cm-gutterElement": { color: "var(--muted)" },
        }),
        ...(language ? [language] : []),
      ],
    });
    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    return () => {
      if (viewRef.current === view) {
        viewRef.current = null;
        viewKeyRef.current = null;
      }
      view.destroy();
    };
    // Rebuilt only when the opened file (or theme) changes; content edits are
    // synced through the update listener instead (the viewKey guard above
    // makes the extra runs no-ops).
  }, [edServerId, edPath, edOriginal, edLoading, edReadOnly, dark]);

  /* After a reload (or first load), sync a clean view to the stored content. */
  useEffect(() => {
    const view = viewRef.current;
    if (!view || edLoading || edDirty || edReadOnly) return;
    const doc = view.state.doc.toString();
    if (doc !== edOriginal) {
      view.dispatch({
        changes: { from: 0, to: doc.length, insert: edOriginal },
      });
    }
  }, [edOriginal, edDirty, edLoading, edReadOnly]);

  /* Destroy the view when the drawer closes. */
  useEffect(() => {
    if (editor) return;
    viewRef.current?.destroy();
    viewRef.current = null;
    viewKeyRef.current = null;
  }, [editor]);

  if (!editor) return null;

  const fileName = baseName(editor.path);
  const dirty = editor.dirty;

  const handleRevert = (): void => {
    const view = viewRef.current;
    const current = useFilesStore.getState().editor;
    if (!view || !current) return;
    const doc = view.state.doc.toString();
    view.dispatch({
      changes: { from: 0, to: doc.length, insert: current.originalContent },
    });
    useFilesStore.getState().setEditorContent(current.originalContent);
  };

  const handleDownload = async (): Promise<void> => {
    try {
      await useFilesStore.getState().downloadFile(editor.serverId, editor.path);
    } catch (error) {
      const err = toMeridianError(error);
      pushToast({ kind: "error", title: "Couldn't download", message: err.message });
    }
  };

  return (
    <Drawer
      open
      onClose={() => void handleClose()}
      title={
        <span data-testid="editor-title">
          {fileName}
          {dirty ? (
            <span
              className="files-editor__dirty"
              data-testid="editor-dirty"
              title="Unsaved changes"
            >
              {" "}
              ●
            </span>
          ) : null}
        </span>
      }
      width={drawerWidth}
      className="files-editor-drawer"
      ariaLabel={`Edit ${fileName}`}
      footer={
        editor.readOnlyReason ? (
          <>
            <Button
              variant="secondary"
              leftIcon={<Download size={15} />}
              onClick={() => void handleDownload()}
              data-testid="editor-download"
            >
              Download
            </Button>
          </>
        ) : (
          <>
            <Button
              variant="secondary"
              leftIcon={<RotateCcw size={15} />}
              disabled={!dirty || editor.saving}
              onClick={handleRevert}
              data-testid="editor-revert"
            >
              Revert
            </Button>
            <Button
              variant="primary"
              leftIcon={<Save size={15} />}
              loading={editor.saving}
              disabled={!dirty}
              onClick={() => void doSave(false)}
              data-testid="editor-save"
            >
              Save
            </Button>
          </>
        )
      }
    >
      <div className="files-editor" data-testid="file-editor">
        <dl className="files-editor__meta">
          <div>
            <dt>Path</dt>
            <dd className="mono" title={editor.path}>
              {editor.path}
            </dd>
          </div>
          <div>
            <dt>Size</dt>
            <dd className="mono">
              {formatBytes(
                editor.error ? editor.size : new Blob([editor.content]).size,
              )}
            </dd>
          </div>
          <div>
            <dt>Modified</dt>
            <dd
              className="mono"
              title={editor.modifiedAt ? formatDateTime(editor.modifiedAt) : undefined}
            >
              {editor.modifiedAt ? formatDateTime(editor.modifiedAt) : "—"}
            </dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd data-testid="editor-status">
              {editor.readOnlyReason
                ? "Read-only"
                : editor.loading
                  ? "Loading…"
                  : dirty
                    ? "Unsaved changes"
                    : "Saved"}
            </dd>
          </div>
        </dl>

        {editor.error && !editor.conflict ? (
          <p className="files-editor__error" role="alert" data-testid="editor-error">
            {editor.error}
          </p>
        ) : null}

        {editor.conflict ? (
          <div
            className="files-editor__conflict"
            role="alert"
            data-testid="editor-conflict"
          >
            <AlertTriangle size={18} aria-hidden="true" />
            <div>
              <strong>This file changed on the server since you opened it.</strong>
              <p>Saving would overwrite the newer version.</p>
              <div className="files-editor__conflict-actions">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() =>
                    void useFilesStore
                      .getState()
                      .reloadEditor()
                      .catch((error: unknown) => {
                        const err = toMeridianError(error);
                        pushToast({
                          kind: "error",
                          title: "Couldn't reload file",
                          message: err.message,
                        });
                      })
                  }
                  data-testid="editor-conflict-reload"
                >
                  Reload from server
                </Button>
                <Button
                  variant="danger"
                  size="sm"
                  loading={editor.saving}
                  onClick={() => void doSave(true)}
                  data-testid="editor-conflict-overwrite"
                >
                  Overwrite
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        {editor.sudoOffer && !editor.conflict ? (
          <div
            className="files-editor__conflict"
            role="alert"
            data-testid="editor-sudo"
          >
            <AlertTriangle size={18} aria-hidden="true" />
            <div>
              <strong>Your login user may not write this file.</strong>
              <p>Your edits are still here. You can save them as root with sudo.</p>
              <div className="files-editor__conflict-actions">
                <Button
                  variant="secondary"
                  size="sm"
                  loading={editor.saving}
                  onClick={() => void doSudoSave()}
                  data-testid="editor-sudo-save"
                >
                  Save with sudo
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        {editor.loading ? (
          <div className="files-editor__loading" data-testid="editor-loading">
            <Skeleton lines={8} />
          </div>
        ) : editor.readOnlyReason ? (
          <div className="files-editor__readonly" data-testid="editor-readonly">
            <AlertTriangle size={28} aria-hidden="true" />
            <h3>Can't open this file as text</h3>
            <p>{editor.readOnlyReason}</p>
            <Button
              variant="primary"
              leftIcon={<Download size={15} />}
              onClick={() => void handleDownload()}
              data-testid="editor-readonly-download"
            >
              Download file
            </Button>
          </div>
        ) : (
          <div
            className="files-editor__cm"
            ref={hostRef}
            data-testid="editor-codemirror"
            aria-label={`Editor for ${fileName}`}
          />
        )}
      </div>
    </Drawer>
  );
}
