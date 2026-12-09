import { useEffect, useMemo, useRef, useState } from "react";
import {
  Code,
  Copy,
  History,
  Play,
  Plus,
  RotateCcw,
  Save,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { formatDateTime, relativeTime } from "@shared/format";
import type {
  ScriptBatch,
  ScriptRunInput,
  ScriptRunStatus,
  Snippet,
} from "@shared/types";
import { Page } from "../components/shell/Page";
import { ScriptCodeEditor } from "../components/scripts/ScriptCodeEditor";
import { Badge } from "../components/ui/Badge";
import { Button } from "../components/ui/Button";
import { Card } from "../components/ui/Card";
import { Checkbox } from "../components/ui/Checkbox";
import { Chip } from "../components/ui/Chip";
import { CopyButton } from "../components/ui/CopyButton";
import { EmptyState } from "../components/ui/EmptyState";
import { Field } from "../components/ui/Field";
import { IconButton } from "../components/ui/IconButton";
import { Input } from "../components/ui/Input";
import { Modal } from "../components/ui/Modal";
import { PageHeader } from "../components/ui/PageHeader";
import { SectionHeader } from "../components/ui/SectionHeader";
import { Skeleton } from "../components/ui/Skeleton";
import { Switch } from "../components/ui/Switch";
import { Tabs } from "../components/ui/Tabs";
import {
  allSnippetTags,
  buildSnippetInput,
  createEmptySnippetForm,
  duplicateNameServerIds,
  duplicateSnippetForm,
  failedServerIds,
  filterSnippets,
  findPlaceholders,
  firstLines,
  formatRunDuration,
  isSnippetFormDirty,
  lastOutputLine,
  omittedBytesFromMarker,
  resolveTargetPreview,
  runStatusLabel,
  runStatusTone,
  scriptFirstLine,
  serverDisambiguation,
  snippetFormFromSnippet,
  substitutePlaceholders,
  summarizeBatch,
  validateSnippetForm,
  type SnippetFormErrors,
  type SnippetFormState,
} from "../lib/scripts";
import { useAppStore } from "../state/app";
import { useScriptsStore } from "../state/scripts";
import { useUiStore } from "../state/ui";

interface PendingRun {
  /** Script text before placeholder substitution (for confirmation preview). */
  script: string;
  snippetId?: string;
  useSnippetId: boolean;
  serverIds: string[];
  groupIds: string[];
  concurrency: number;
  timeoutSeconds: number;
}

export function Scripts() {
  const snapshot = useAppStore((s) => s.snapshot);
  const servers = useMemo(() => snapshot?.servers ?? [], [snapshot?.servers]);
  const groups = useMemo(() => snapshot?.groups ?? [], [snapshot?.groups]);

  const snippets = useScriptsStore((s) => s.snippets);
  const batches = useScriptsStore((s) => s.batches);
  const outputsByRunId = useScriptsStore((s) => s.outputsByRunId);
  const loading = useScriptsStore((s) => s.loading);
  const loaded = useScriptsStore((s) => s.loaded);
  const error = useScriptsStore((s) => s.error);
  const busy = useScriptsStore((s) => s.busy);
  const snippetConflict = useScriptsStore((s) => s.snippetConflict);
  const load = useScriptsStore((s) => s.load);
  const pushToast = useUiStore((s) => s.pushToast);
  const requestConfirm = useUiStore((s) => s.requestConfirm);
  const pendingSnippetId = useUiStore((s) => s.pendingSnippetId);
  const clearPendingSnippet = useUiStore((s) => s.clearPendingSnippet);

  const [mode, setMode] = useState<"snippet" | "quick">("snippet");
  const [mainView, setMainView] = useState<"compose" | "results">("compose");
  const [sideOpen, setSideOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [tagFilter, setTagFilter] = useState<string>("all");
  const [selectedSnippetId, setSelectedSnippetId] = useState<string | null>(null);
  const [form, setForm] = useState<SnippetFormState>(createEmptySnippetForm());
  const [formErrors, setFormErrors] = useState<SnippetFormErrors>({});
  const [attempted, setAttempted] = useState(false);
  const [quickCommand, setQuickCommand] = useState("");
  const [targetSearch, setTargetSearch] = useState("");
  const [selectedServerIds, setSelectedServerIds] = useState<string[]>([]);
  const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>([]);
  const [concurrencyText, setConcurrencyText] = useState("4");
  const [timeoutText, setTimeoutText] = useState("300");
  const [runOptionsError, setRunOptionsError] = useState<string | null>(null);

  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);

  const [placeholderRun, setPlaceholderRun] = useState<PendingRun | null>(null);
  const [placeholderValues, setPlaceholderValues] = useState<Record<string, string>>(
    {},
  );
  const [confirmRun, setConfirmRun] = useState<PendingRun | null>(null);
  const [confirmScript, setConfirmScript] = useState<string>("");

  useEffect(() => {
    if (!loaded && !loading) void load();
  }, [loaded, loading, load]);

  const selectedSnippet = useMemo(
    () => snippets.find((s) => s.id === selectedSnippetId) ?? null,
    [snippets, selectedSnippetId],
  );

  const tags = useMemo(() => allSnippetTags(snippets), [snippets]);
  const filteredSnippets = useMemo(
    () => filterSnippets(snippets, { query: searchQuery, tag: tagFilter }),
    [snippets, searchQuery, tagFilter],
  );

  const dirty = useMemo(
    () => mode === "snippet" && isSnippetFormDirty(form, selectedSnippet),
    [mode, form, selectedSnippet],
  );

  const resolved = useMemo(
    () => resolveTargetPreview(servers, selectedServerIds, selectedGroupIds),
    [servers, selectedServerIds, selectedGroupIds],
  );

  const selectedBatch = useMemo(() => {
    if (selectedBatchId) {
      const found = batches.find((b) => b.id === selectedBatchId);
      if (found) return found;
    }
    return batches[0] ?? null;
  }, [batches, selectedBatchId]);

  const serverById = useMemo(() => new Map(servers.map((s) => [s.id, s])), [servers]);
  const duplicateNameIds = useMemo(() => duplicateNameServerIds(servers), [servers]);
  const runningBatchCount = useMemo(
    () => batches.filter((b) => b.status === "running").length,
    [batches],
  );

  /* Palette / overview deep-link: select a snippet when asked. Adjust
     state during render (React's recommended pattern, as in Servers.tsx)
     instead of synchronously in an effect. */
  const [handledPendingId, setHandledPendingId] = useState<string | null>(null);
  if (pendingSnippetId && pendingSnippetId !== handledPendingId) {
    setHandledPendingId(pendingSnippetId);
    const target = snippets.find((s) => s.id === pendingSnippetId);
    if (target) {
      setMode("snippet");
      setMainView("compose");
      setSelectedSnippetId(target.id);
      setForm(snippetFormFromSnippet(target));
      setFormErrors({});
      setAttempted(false);
    }
  }
  useEffect(() => {
    if (pendingSnippetId && pendingSnippetId === handledPendingId) {
      clearPendingSnippet();
    }
  }, [pendingSnippetId, handledPendingId, clearPendingSnippet]);

  const guardUnsaved = async (): Promise<boolean> => {
    if (!dirty) return true;
    return requestConfirm({
      title: "Discard unsaved changes?",
      message: "The current snippet has unsaved changes. Switching will discard them.",
      confirmLabel: "Discard changes",
      destructive: true,
    });
  };

  const selectSnippet = async (snippet: Snippet): Promise<void> => {
    if (
      snippet.id === selectedSnippetId &&
      mode === "snippet" &&
      mainView === "compose"
    )
      return;
    if (!(await guardUnsaved())) return;
    setMode("snippet");
    setMainView("compose");
    setSideOpen(false);
    setSelectedSnippetId(snippet.id);
    setForm(snippetFormFromSnippet(snippet));
    setFormErrors({});
    setAttempted(false);
    useScriptsStore.getState().clearError();
  };

  const startNewSnippet = async (): Promise<void> => {
    if (!(await guardUnsaved())) return;
    setMode("snippet");
    setMainView("compose");
    setSideOpen(false);
    setSelectedSnippetId(null);
    setForm(createEmptySnippetForm());
    setFormErrors({});
    setAttempted(false);
  };

  const switchMode = async (next: "snippet" | "quick"): Promise<void> => {
    if (next === mode) return;
    if (next === "quick" && dirty && !(await guardUnsaved())) return;
    setMode(next);
  };

  const handleSaveSnippet = async (): Promise<void> => {
    setAttempted(true);
    const { input, errors } = buildSnippetInput(form);
    setFormErrors(errors);
    if (!input) return;
    const saved = await useScriptsStore
      .getState()
      .saveSnippet(input, selectedSnippetId ?? undefined);
    if (saved) {
      setSelectedSnippetId(saved.id);
      setForm(snippetFormFromSnippet(saved));
      setFormErrors({});
      pushToast({ kind: "success", title: "Snippet saved", message: saved.name });
    }
    // CONFLICT surfaces inline via store.snippetConflict.
  };

  const handleDuplicate = async (): Promise<void> => {
    const source =
      selectedSnippet ??
      (form.command.trim()
        ? ({
            id: "draft",
            name: form.name,
            command: form.command,
            description: form.description,
            tags: form.tagsText.split(/[,\s]+/).filter(Boolean),
            createdAt: "",
            updatedAt: "",
          } satisfies Snippet)
        : null);
    if (!source) return;
    if (dirty && !(await guardUnsaved())) return;
    setMode("snippet");
    setMainView("compose");
    setSelectedSnippetId(null);
    setForm(duplicateSnippetForm(source));
    setFormErrors({});
    setAttempted(false);
    pushToast({
      kind: "success",
      title: "Duplicated as a new snippet",
      message: "Edit the name, then Save.",
    });
  };

  const handleDeleteSnippet = async (): Promise<void> => {
    if (!selectedSnippet) return;
    const ok = await requestConfirm({
      title: `Delete snippet "${selectedSnippet.name}"?`,
      message:
        "The snippet will be removed from the library. Past run history is kept.",
      confirmLabel: "Delete snippet",
      destructive: true,
    });
    if (!ok) return;
    const done = await useScriptsStore.getState().deleteSnippet(selectedSnippet.id);
    if (done) {
      setSelectedSnippetId(null);
      setForm(createEmptySnippetForm());
      setFormErrors({});
      pushToast({
        kind: "success",
        title: "Snippet deleted",
        message: selectedSnippet.name,
      });
    }
  };

  const parseRunOptions = (): {
    concurrency: number;
    timeoutSeconds: number;
  } | null => {
    const concurrency = Number(concurrencyText.trim());
    const timeoutSeconds = Number(timeoutText.trim());
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) {
      setRunOptionsError("Concurrency must be an integer between 1 and 16");
      return null;
    }
    if (
      !Number.isInteger(timeoutSeconds) ||
      timeoutSeconds < 1 ||
      timeoutSeconds > 86400
    ) {
      setRunOptionsError("Timeout must be an integer between 1 and 86400 seconds");
      return null;
    }
    setRunOptionsError(null);
    return { concurrency, timeoutSeconds };
  };

  /** Begin a run: placeholders first, then multi-server confirmation. */
  const beginRun = (script: string, useSnippetId: boolean): void => {
    const options = parseRunOptions();
    if (!options) return;
    if (!script.trim()) {
      setRunOptionsError("Write a command before running.");
      return;
    }
    if (resolved.count === 0) {
      setRunOptionsError("Select at least one target server or group.");
      return;
    }
    const pending: PendingRun = {
      script,
      ...(useSnippetId && selectedSnippetId ? { snippetId: selectedSnippetId } : {}),
      useSnippetId: useSnippetId && Boolean(selectedSnippetId) && !dirty,
      serverIds: [...selectedServerIds],
      groupIds: [...selectedGroupIds],
      concurrency: options.concurrency,
      timeoutSeconds: options.timeoutSeconds,
    };
    if (findPlaceholders(script).length > 0) {
      setPlaceholderValues(
        Object.fromEntries(findPlaceholders(script).map((n) => [n, ""])),
      );
      setPlaceholderRun(pending);
      return;
    }
    proceedToConfirm(pending, script);
  };

  const proceedToConfirm = (pending: PendingRun, script: string): void => {
    const preview = resolveTargetPreview(servers, pending.serverIds, pending.groupIds);
    if (preview.count > 1) {
      setConfirmRun(pending);
      setConfirmScript(script);
      return;
    }
    void executeRun(pending, script);
  };

  const executeRun = async (
    pending: PendingRun,
    finalScript: string,
  ): Promise<ScriptBatch | null> => {
    const input: ScriptRunInput = {
      serverIds: pending.serverIds,
      groupIds: pending.groupIds.length > 0 ? pending.groupIds : undefined,
      concurrency: pending.concurrency,
      timeoutSeconds: pending.timeoutSeconds,
    };
    if (pending.useSnippetId && pending.snippetId && finalScript === pending.script) {
      input.snippetId = pending.snippetId;
    } else {
      input.command = finalScript;
      // T10d M5: a placeholder-substituted snippet run keeps its snippet
      // label/link for history while the substituted text executes.
      if (pending.snippetId) {
        input.snippetId = pending.snippetId;
      }
    }
    const batch = await useScriptsStore.getState().runScript(input);
    if (batch) {
      setSelectedBatchId(batch.id);
      setSelectedRunId(batch.runs[0]?.id ?? null);
      setMainView("results");
      setConfirmRun(null);
      setPlaceholderRun(null);
    }
    return batch;
  };

  const handlePlaceholderSubmit = (): void => {
    if (!placeholderRun) return;
    const finalScript = substitutePlaceholders(
      placeholderRun.script,
      placeholderValues,
    );
    // Values are used only for this run and never stored. Keep snippetId as
    // the history label only when the run originated from the saved snippet
    // (not an edited/dirty copy).
    proceedToConfirm(
      {
        ...placeholderRun,
        useSnippetId: false,
        ...(placeholderRun.useSnippetId ? {} : { snippetId: undefined }),
      },
      finalScript,
    );
  };

  const handleRunSnippet = (): void => {
    beginRun(form.command, true);
  };

  const handleRunQuick = (): void => {
    beginRun(quickCommand, false);
  };

  const saveQuickAsSnippet = async (): Promise<void> => {
    setMode("snippet");
    setMainView("compose");
    setSelectedSnippetId(null);
    setForm({ name: "", description: "", tagsText: "", command: quickCommand });
    setFormErrors({});
    setAttempted(false);
  };

  const rerunBatch = async (batch: ScriptBatch, failedOnly: boolean): Promise<void> => {
    const targetIds = failedOnly ? failedServerIds(batch) : [...batch.serverIds];
    if (targetIds.length === 0) {
      pushToast({
        kind: "info",
        title: "Nothing to re-run",
        message: "No failed runs in this batch.",
      });
      return;
    }
    const pending: PendingRun = {
      script: batch.command,
      useSnippetId: false,
      serverIds: targetIds,
      groupIds: [],
      concurrency: 4,
      timeoutSeconds: 300,
    };
    if (targetIds.length > 1) {
      setConfirmRun(pending);
      setConfirmScript(batch.command);
      return;
    }
    await executeRun(pending, batch.command);
  };

  const handleDeleteBatch = async (batch: ScriptBatch): Promise<void> => {
    const ok = await requestConfirm({
      title: "Delete this batch from history?",
      message: `Runs for "${batch.name}" will be removed from history. This cannot be undone.`,
      confirmLabel: "Delete batch",
      destructive: true,
    });
    if (!ok) return;
    const done = await useScriptsStore.getState().deleteBatch(batch.id);
    if (done) {
      if (selectedBatch?.id === batch.id) {
        setSelectedBatchId(null);
        setSelectedRunId(null);
      }
      pushToast({ kind: "success", title: "Batch deleted" });
    }
  };

  const handleClearHistory = async (): Promise<void> => {
    const finished = batches.filter((b) => b.status !== "running").length;
    const ok = await requestConfirm({
      title: "Clear script history?",
      message: `${finished} finished batch${finished === 1 ? "" : "es"} will be removed. Running batches are kept.`,
      confirmLabel: "Clear history",
      destructive: true,
    });
    if (!ok) return;
    if (await useScriptsStore.getState().clearHistory()) {
      setSelectedBatchId(null);
      setSelectedRunId(null);
      pushToast({ kind: "success", title: "History cleared" });
    }
  };

  const filteredTargets = servers.filter((s) => {
    const q = targetSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      s.name.toLowerCase().includes(q) ||
      s.host.toLowerCase().includes(q) ||
      s.username.toLowerCase().includes(q)
    );
  });

  const formVisibleErrors: SnippetFormErrors = useMemo(() => {
    const all = validateSnippetForm(form);
    if (attempted) return all;
    const visible: SnippetFormErrors = {};
    for (const key of Object.keys(all) as (keyof SnippetFormErrors)[]) {
      if (key === "name" && form.name) visible[key] = all[key];
    }
    void formErrors;
    return visible;
  }, [form, attempted, formErrors]);

  const nameError =
    formVisibleErrors.name ?? (snippetConflict ? snippetConflict : null);

  return (
    <Page transitionKey="scripts">
      <PageHeader
        eyebrow="Operate"
        title="Scripts"
        subtitle="Reusable shell snippets and ad-hoc batch runs across your fleet."
        actions={
          <Button
            variant="primary"
            leftIcon={<Plus size={15} />}
            data-testid="new-snippet-button"
            onClick={() => void startNewSnippet()}
          >
            New snippet
          </Button>
        }
      />

      <div className="page__body">
        {error && (
          <p className="form-error" role="alert" data-testid="scripts-error">
            {error}
          </p>
        )}

        <div className="scripts-side-toggle-row">
          <Button
            variant="secondary"
            size="sm"
            aria-expanded={sideOpen}
            data-testid="scripts-side-toggle"
            onClick={() => setSideOpen((v) => !v)}
          >
            {sideOpen ? "Hide snippets & history" : "Snippets & history"}
          </Button>
        </div>

        <div className="scripts-layout">
          {/* ------- Library ------- */}
          <div className={`scripts-side${sideOpen ? " scripts-side--open" : ""}`}>
            <Card>
              <SectionHeader eyebrow="Library" title="Snippets" />
              <div className="scripts-library__tools">
                <div className="scripts-library__search">
                  <Search size={14} aria-hidden="true" />
                  <Input
                    type="search"
                    placeholder="Search snippets…"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    aria-label="Search snippets"
                    data-testid="snippet-search"
                  />
                </div>
                {tags.length > 0 && (
                  <div className="scripts-library__tags" aria-label="Tag filter">
                    <Chip
                      active={tagFilter === "all"}
                      onClick={() => setTagFilter("all")}
                      data-testid="snippet-tag-all"
                    >
                      All tags
                    </Chip>
                    {tags.map((tag) => (
                      <Chip
                        key={tag}
                        active={tagFilter === tag}
                        onClick={() => setTagFilter(tagFilter === tag ? "all" : tag)}
                      >
                        {tag}
                      </Chip>
                    ))}
                  </div>
                )}
              </div>

              {loading && !loaded ? (
                <div data-testid="snippets-loading">
                  <Skeleton lines={4} />
                </div>
              ) : snippets.length === 0 ? (
                <EmptyState
                  compact
                  icon={<Code size={24} />}
                  title="No snippets"
                  body="Save reusable shell commands to run across servers."
                  action={
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => void startNewSnippet()}
                    >
                      New snippet
                    </Button>
                  }
                />
              ) : filteredSnippets.length === 0 ? (
                <EmptyState
                  compact
                  icon={<Search size={24} />}
                  title="No snippets match"
                  body="Try a different search or tag."
                />
              ) : (
                <ul className="scripts-snippet-list" data-testid="snippet-list">
                  {filteredSnippets.map((snippet) => (
                    <li key={snippet.id}>
                      <button
                        type="button"
                        className={`scripts-snippet-item${snippet.id === selectedSnippetId && mode === "snippet" ? " scripts-snippet-item--active" : ""}`}
                        data-testid={`snippet-item-${snippet.id}`}
                        aria-current={
                          snippet.id === selectedSnippetId ? "true" : undefined
                        }
                        onClick={() => void selectSnippet(snippet)}
                      >
                        <span className="scripts-snippet-item__name">
                          {snippet.name}
                        </span>
                        {snippet.description && (
                          <span className="scripts-snippet-item__desc">
                            {snippet.description}
                          </span>
                        )}
                        <span className="scripts-snippet-item__tags">
                          {snippet.tags.map((t) => (
                            <Badge key={t} tone="neutral">
                              {t}
                            </Badge>
                          ))}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </Card>

            {/* ------- History ------- */}
            <Card>
              <SectionHeader eyebrow="History" title="Past batches" />
              {batches.length === 0 ? (
                <EmptyState
                  compact
                  icon={<History size={24} />}
                  title="No runs yet"
                  body="Batches you run appear here."
                />
              ) : (
                <>
                  <ul className="scripts-history-list" data-testid="history-list">
                    {batches.map((batch) => {
                      const summary = summarizeBatch(batch);
                      return (
                        <li key={batch.id} className="scripts-history-row">
                          <button
                            type="button"
                            className={`scripts-history-item${selectedBatch?.id === batch.id ? " scripts-history-item--active" : ""}`}
                            data-testid={`history-item-${batch.id}`}
                            onClick={() => {
                              setSelectedBatchId(batch.id);
                              setSelectedRunId(batch.runs[0]?.id ?? null);
                              setMainView("results");
                              setSideOpen(false);
                            }}
                          >
                            <span className="scripts-snippet-item__name">
                              {batch.name}
                            </span>
                            <span className="scripts-snippet-item__desc mono">
                              {scriptFirstLine(batch.command)}
                            </span>
                            <span className="muted small">
                              {batch.serverIds.length} target
                              {batch.serverIds.length === 1 ? "" : "s"} ·{" "}
                              {summary.counts.succeeded} succeeded ·{" "}
                              {summary.counts.failed} failed ·{" "}
                              {summary.counts.cancelled} cancelled ·{" "}
                              {relativeTime(batch.startedAt)} ·{" "}
                              {formatRunDuration(summary.durationMs)}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  <div className="scripts-editor__actions" style={{ marginTop: 8 }}>
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={Boolean(busy.clearHistory)}
                      disabled={batches.every((b) => b.status === "running")}
                      data-testid="clear-history-button"
                      onClick={() => void handleClearHistory()}
                    >
                      Clear history
                    </Button>
                  </div>
                </>
              )}
            </Card>
          </div>

          {/* ------- Main column ------- */}
          <div className="scripts-main">
            <div data-testid="scripts-view-tabs">
              <Tabs
                label="Scripts view"
                value={mainView}
                onChange={(id) => setMainView(id as "compose" | "results")}
                idPrefix="scripts-view-tabs"
                items={[
                  { id: "compose", label: "Compose" },
                  {
                    id: "results",
                    label: "Results",
                    badge: runningBatchCount > 0 ? runningBatchCount : undefined,
                  },
                ]}
              />
            </div>

            {mainView === "compose" && (
              <div
                className="scripts-tabpanel"
                role="tabpanel"
                id="scripts-view-tabs-panel-compose"
                aria-labelledby="scripts-view-tabs-tab-compose"
                tabIndex={0}
              >
                <Tabs
                  label="Script mode"
                  value={mode}
                  onChange={(id) => void switchMode(id as "snippet" | "quick")}
                  idPrefix="scripts-mode-tabs"
                  items={[
                    { id: "snippet", label: "Snippet editor" },
                    { id: "quick", label: "Quick command" },
                  ]}
                />

                {mode === "snippet" ? (
                  <Card
                    role="tabpanel"
                    id={`scripts-mode-tabs-panel-${mode}`}
                    aria-labelledby={`scripts-mode-tabs-tab-${mode}`}
                    tabIndex={0}
                  >
                    <SectionHeader
                      eyebrow="Editor"
                      title={selectedSnippet ? selectedSnippet.name : "New snippet"}
                    />
                    <form
                      className="scripts-form"
                      data-testid="snippet-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleSaveSnippet();
                      }}
                    >
                      <div className="scripts-form__row">
                        <Field label="Name" required error={nameError}>
                          {(props) => (
                            <Input
                              {...props}
                              data-testid="snippet-name"
                              value={form.name}
                              placeholder="e.g. Restart nginx"
                              onChange={(e) =>
                                setForm((f) => ({ ...f, name: e.target.value }))
                              }
                            />
                          )}
                        </Field>
                        <Field
                          label="Tags"
                          help="Comma-separated"
                          error={formVisibleErrors.tags}
                        >
                          {(props) => (
                            <Input
                              {...props}
                              data-testid="snippet-tags"
                              value={form.tagsText}
                              placeholder="ops, web"
                              onChange={(e) =>
                                setForm((f) => ({ ...f, tagsText: e.target.value }))
                              }
                            />
                          )}
                        </Field>
                      </div>
                      <Field label="Description" error={formVisibleErrors.description}>
                        {(props) => (
                          <Input
                            {...props}
                            data-testid="snippet-description"
                            value={form.description}
                            placeholder="What does this script do?"
                            onChange={(e) =>
                              setForm((f) => ({ ...f, description: e.target.value }))
                            }
                          />
                        )}
                      </Field>
                      <Field label="Command" required error={formVisibleErrors.command}>
                        {(props) => (
                          <div {...props}>
                            <ScriptCodeEditor
                              value={form.command}
                              onChange={(v) => setForm((f) => ({ ...f, command: v }))}
                              testId="snippet-editor"
                              ariaLabel="Snippet command editor"
                              placeholder="Write a shell command…"
                            />
                          </div>
                        )}
                      </Field>
                      {snippetConflict && (
                        <p
                          className="scripts-conflict"
                          role="alert"
                          data-testid="snippet-conflict"
                        >
                          {snippetConflict}
                        </p>
                      )}
                      <div className="scripts-editor__actions">
                        <Button
                          variant="primary"
                          leftIcon={<Save size={15} />}
                          loading={Boolean(busy.saveSnippet)}
                          data-testid="snippet-save"
                          onClick={() => void handleSaveSnippet()}
                        >
                          {selectedSnippet ? "Save changes" : "Save snippet"}
                        </Button>
                        <Button
                          variant="secondary"
                          leftIcon={<Copy size={15} />}
                          disabled={!selectedSnippet && !form.command}
                          data-testid="snippet-duplicate"
                          onClick={() => void handleDuplicate()}
                        >
                          Duplicate
                        </Button>
                        <span className="scripts-editor__actions-spacer" />
                        {dirty && (
                          <span className="muted small" data-testid="snippet-dirty">
                            Unsaved changes
                          </span>
                        )}
                        {selectedSnippet && (
                          <Button
                            variant="danger"
                            leftIcon={<Trash2 size={15} />}
                            disabled={Boolean(busy[selectedSnippet.id])}
                            data-testid="snippet-delete"
                            onClick={() => void handleDeleteSnippet()}
                          >
                            Delete
                          </Button>
                        )}
                      </div>
                    </form>
                  </Card>
                ) : (
                  <Card
                    role="tabpanel"
                    id={`scripts-mode-tabs-panel-${mode}`}
                    aria-labelledby={`scripts-mode-tabs-tab-${mode}`}
                    tabIndex={0}
                  >
                    <SectionHeader eyebrow="Ad-hoc" title="Quick command" />
                    <div className="scripts-form" data-testid="quick-command-card">
                      <Field label="Command">
                        {() => (
                          <ScriptCodeEditor
                            value={quickCommand}
                            onChange={setQuickCommand}
                            testId="quick-command"
                            ariaLabel="Quick command editor"
                            placeholder="One-off shell command…"
                          />
                        )}
                      </Field>
                      <div className="scripts-editor__actions">
                        <Button
                          variant="secondary"
                          leftIcon={<Save size={15} />}
                          disabled={!quickCommand}
                          data-testid="quick-save-as-snippet"
                          onClick={() => void saveQuickAsSnippet()}
                        >
                          Save as snippet
                        </Button>
                        <span className="muted small">Runs without saving.</span>
                      </div>
                    </div>
                  </Card>
                )}

                {/* ------- Run panel (shared) ------- */}
                <Card>
                  <SectionHeader eyebrow="Run" title="Targets" />
                  <div data-testid="target-picker">
                    <div className="scripts-targets__head">
                      <div
                        className="scripts-library__search"
                        style={{ flex: 1, minWidth: 180 }}
                      >
                        <Search size={14} aria-hidden="true" />
                        <Input
                          type="search"
                          placeholder="Search servers…"
                          value={targetSearch}
                          onChange={(e) => setTargetSearch(e.target.value)}
                          aria-label="Search target servers"
                          data-testid="target-search"
                        />
                      </div>
                      <Button
                        variant="secondary"
                        size="sm"
                        data-testid="target-select-all"
                        onClick={() => setSelectedServerIds(servers.map((s) => s.id))}
                      >
                        Select all
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        data-testid="target-select-none"
                        onClick={() => setSelectedServerIds([])}
                      >
                        Select none
                      </Button>
                      <span
                        className="scripts-resolved-count"
                        data-testid="resolved-target-count"
                        role="status"
                      >
                        {resolved.count} server{resolved.count === 1 ? "" : "s"}{" "}
                        resolved
                      </span>
                    </div>

                    {servers.length === 0 ? (
                      <p className="muted small" data-testid="target-empty">
                        No servers yet. Add a server first.
                      </p>
                    ) : (
                      <ul className="scripts-target-list" aria-label="Target servers">
                        {filteredTargets.map((server) => (
                          <li key={server.id}>
                            <Checkbox
                              checked={selectedServerIds.includes(server.id)}
                              onChange={(checked) =>
                                setSelectedServerIds((prev) =>
                                  checked
                                    ? [
                                        ...prev.filter((x) => x !== server.id),
                                        server.id,
                                      ]
                                    : prev.filter((x) => x !== server.id),
                                )
                              }
                              label={
                                <span data-testid={`target-server-label-${server.id}`}>
                                  {server.name}{" "}
                                  <span className="muted mono small">
                                    {duplicateNameIds.has(server.id)
                                      ? serverDisambiguation(server)
                                      : `${server.host}:${server.port}`}
                                  </span>
                                </span>
                              }
                            />
                            <span data-testid={`target-server-${server.id}`} hidden>
                              {server.name}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}

                    {groups.length > 0 && (
                      <div className="scripts-group-list" aria-label="Target groups">
                        {groups.map((group) => (
                          <Checkbox
                            key={group.id}
                            checked={selectedGroupIds.includes(group.id)}
                            onChange={(checked) =>
                              setSelectedGroupIds((prev) =>
                                checked
                                  ? [...prev.filter((x) => x !== group.id), group.id]
                                  : prev.filter((x) => x !== group.id),
                              )
                            }
                            label={`Group: ${group.name}`}
                          />
                        ))}
                      </div>
                    )}

                    <div className="scripts-run-options">
                      <Field label="Concurrency (1–16)">
                        {(props) => (
                          <Input
                            {...props}
                            mono
                            inputMode="numeric"
                            value={concurrencyText}
                            data-testid="run-concurrency"
                            onChange={(e) => setConcurrencyText(e.target.value)}
                          />
                        )}
                      </Field>
                      <Field label="Timeout (seconds)">
                        {(props) => (
                          <Input
                            {...props}
                            mono
                            inputMode="numeric"
                            value={timeoutText}
                            data-testid="run-timeout"
                            onChange={(e) => setTimeoutText(e.target.value)}
                          />
                        )}
                      </Field>
                      <Button
                        variant="primary"
                        leftIcon={<Play size={15} />}
                        loading={Boolean(busy.runScript)}
                        disabled={resolved.count === 0}
                        data-testid={mode === "snippet" ? "snippet-run" : "quick-run"}
                        onClick={() =>
                          mode === "snippet" ? handleRunSnippet() : handleRunQuick()
                        }
                      >
                        Run script
                      </Button>
                    </div>
                    {runOptionsError && (
                      <p
                        className="form-error"
                        role="alert"
                        data-testid="run-options-error"
                      >
                        {runOptionsError}
                      </p>
                    )}
                  </div>
                </Card>
              </div>
            )}

            {/* ------- Batch results ------- */}
            {mainView === "results" && (
              <div
                className="scripts-tabpanel"
                role="tabpanel"
                id="scripts-view-tabs-panel-results"
                aria-labelledby="scripts-view-tabs-tab-results"
                tabIndex={0}
              >
                <div className="scripts-editor__actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid="back-to-compose"
                    onClick={() => setMainView("compose")}
                  >
                    Back to compose
                  </Button>
                </div>
                {selectedBatch ? (
                  <Card data-testid="batch-view">
                    <BatchView
                      batch={selectedBatch}
                      serverById={serverById}
                      outputsByRunId={outputsByRunId}
                      busy={busy}
                      selectedRunId={selectedRunId}
                      onSelectRun={(runId) => setSelectedRunId(runId)}
                      onCancelAll={() =>
                        void useScriptsStore.getState().cancelBatch(selectedBatch.id)
                      }
                      onCancelRun={(serverId) =>
                        void useScriptsStore
                          .getState()
                          .cancelBatch(selectedBatch.id, serverId)
                      }
                      onRerun={() => void rerunBatch(selectedBatch, false)}
                      onRerunFailed={() => void rerunBatch(selectedBatch, true)}
                      onDelete={() => void handleDeleteBatch(selectedBatch)}
                    />
                  </Card>
                ) : (
                  <Card>
                    <EmptyState
                      compact
                      icon={<Play size={24} />}
                      title="No batch selected"
                      body="Run a script to see per-server results and live output here."
                    />
                  </Card>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ------- Placeholder modal ------- */}
      <Modal
        open={placeholderRun !== null}
        onClose={() => setPlaceholderRun(null)}
        title="Script values"
        width={480}
        ariaLabel="Script placeholder values"
        footer={
          <>
            <Button variant="ghost" onClick={() => setPlaceholderRun(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              data-testid="placeholder-submit"
              onClick={handlePlaceholderSubmit}
            >
              Continue
            </Button>
          </>
        }
      >
        {placeholderRun && (
          <div className="scripts-placeholder-form" data-testid="placeholder-form">
            <p className="muted small">
              This script contains placeholders. Values are substituted for this run
              only and are never stored.
            </p>
            {findPlaceholders(placeholderRun.script).map((name) => (
              <Field key={name} label={name} required>
                {(props) => (
                  <Input
                    {...props}
                    mono
                    data-testid={`placeholder-input-${name}`}
                    value={placeholderValues[name] ?? ""}
                    placeholder={`Value for ${name}`}
                    onChange={(e) =>
                      setPlaceholderValues((v) => ({ ...v, [name]: e.target.value }))
                    }
                  />
                )}
              </Field>
            ))}
          </div>
        )}
      </Modal>

      {/* ------- Multi-server confirmation ------- */}
      <Modal
        open={confirmRun !== null}
        onClose={() => setConfirmRun(null)}
        title="Run on multiple servers?"
        width={540}
        ariaLabel="Confirm multi-server run"
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmRun(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              data-testid="scripts-confirm-run"
              loading={Boolean(busy.runScript)}
              onClick={() =>
                confirmRun ? void executeRun(confirmRun, confirmScript) : undefined
              }
            >
              Run script
            </Button>
          </>
        }
      >
        {confirmRun && (
          <div data-testid="scripts-confirm-modal">
            <p>
              This will run on{" "}
              <strong data-testid="scripts-confirm-count">
                {
                  resolveTargetPreview(
                    servers,
                    confirmRun.serverIds,
                    confirmRun.groupIds,
                  ).count
                }{" "}
                servers
              </strong>
              .
            </p>
            <pre
              className="scripts-confirm-script"
              data-testid="scripts-confirm-script"
            >
              {firstLines(confirmScript, 5).join("\n")}
            </pre>
          </div>
        )}
      </Modal>
    </Page>
  );
}

/* -------------------------------------------------------------------------- */
/* Batch view                                                                  */
/* -------------------------------------------------------------------------- */

function BatchView({
  batch,
  serverById,
  outputsByRunId,
  busy,
  selectedRunId,
  onSelectRun,
  onCancelAll,
  onCancelRun,
  onRerun,
  onRerunFailed,
  onDelete,
}: {
  batch: ScriptBatch;
  serverById: Map<
    string,
    { name: string; username: string; host: string; port: number }
  >;
  outputsByRunId: Record<
    string,
    {
      text: string;
      loaded: boolean;
      truncated: boolean;
      loading: boolean;
      error: string | null;
    }
  >;
  busy: Record<string, boolean>;
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
  onCancelAll: () => void;
  onCancelRun: (serverId: string) => void;
  onRerun: () => void;
  onRerunFailed: () => void;
  onDelete: () => void;
}) {
  const summary = summarizeBatch(batch);
  const selectedRun =
    batch.runs.find((r) => r.id === selectedRunId) ?? batch.runs[0] ?? null;
  const failedCount = summary.counts.failed;
  const finishedCount = summary.total - summary.counts.queued - summary.counts.running;
  const batchDuplicateIds = duplicateNameServerIds(
    batch.serverIds.flatMap((id) => {
      const s = serverById.get(id);
      return s ? [{ ...s, id }] : [];
    }),
  );
  const labelFor = (serverId: string): string => {
    const server = serverById.get(serverId);
    if (!server) return serverId;
    return batchDuplicateIds.has(serverId)
      ? `${server.name} (${serverDisambiguation(server)})`
      : server.name;
  };

  return (
    <div>
      <div className="scripts-batch-head">
        <div className="scripts-batch-head__row">
          <strong data-testid="batch-name">{batch.name}</strong>
          <Badge
            tone={
              batch.status === "running"
                ? "blue"
                : summary.counts.failed > 0
                  ? "red"
                  : "mint"
            }
            dot
          >
            {batch.status === "running"
              ? "Running"
              : batch.status === "cancelled"
                ? "Cancelled"
                : "Completed"}
          </Badge>
          <span className="muted small mono" data-testid="batch-summary">
            {summary.counts.succeeded} succeeded · {summary.counts.failed} failed ·{" "}
            {summary.counts.cancelled} cancelled · {summary.counts.running} running ·{" "}
            {summary.counts.queued} queued · {formatRunDuration(summary.durationMs)} ·{" "}
            {formatDateTime(batch.startedAt)}
          </span>
        </div>
        <div
          className="scripts-progress"
          role="progressbar"
          aria-valuenow={Math.round(summary.progress * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={`Batch progress: ${finishedCount} of ${summary.total} finished`}
          data-testid="batch-progress"
        >
          <div
            className="scripts-progress__bar"
            style={{ width: `${Math.round(summary.progress * 100)}%` }}
          />
        </div>
        <span className="muted small" data-testid="batch-progress-label">
          {finishedCount} of {summary.total} finished
        </span>
        <div className="scripts-batch-head__row">
          {batch.status === "running" && (
            <Button
              variant="danger"
              size="sm"
              loading={Boolean(busy[`cancel-${batch.id}`])}
              data-testid="batch-cancel-all"
              onClick={onCancelAll}
            >
              Cancel all
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<RotateCcw size={14} />}
            data-testid="batch-rerun"
            onClick={onRerun}
          >
            Re-run
          </Button>
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<RotateCcw size={14} />}
            disabled={failedCount === 0}
            data-testid="batch-rerun-failed"
            onClick={onRerunFailed}
          >
            Re-run failed only
          </Button>
          <span style={{ flex: 1 }} />
          {batch.status !== "running" && (
            <Button
              variant="ghost"
              size="sm"
              leftIcon={<Trash2 size={14} />}
              data-testid="batch-delete"
              onClick={onDelete}
            >
              Delete batch
            </Button>
          )}
        </div>
      </div>

      <div className="scripts-results-grid">
        <div className="scripts-results-runs">
          <ul className="scripts-run-list" data-testid="run-list">
            {batch.runs.map((run) => {
              const server = serverById.get(run.serverId);
              const serverName = server?.name ?? run.serverId;
              const outputText = outputsByRunId[run.id]?.text ?? "";
              const tail = outputText ? lastOutputLine(outputText) : "";
              const active = selectedRun?.id === run.id;
              const cancellable = run.status === "running" || run.status === "queued";
              return (
                <li key={run.id}>
                  <div style={{ display: "flex", alignItems: "stretch" }}>
                    <button
                      type="button"
                      className={`scripts-run-row${active ? " scripts-run-row--active" : ""}`}
                      data-testid={`run-row-${run.id}`}
                      data-status={run.status}
                      data-server-id={run.serverId}
                      aria-current={active ? "true" : undefined}
                      onClick={() => onSelectRun(run.id)}
                    >
                      <span
                        className="scripts-run-row__server"
                        data-testid={`run-server-${run.id}`}
                      >
                        {serverName}
                        {batchDuplicateIds.has(run.serverId) && server && (
                          <span
                            className="scripts-run-row__target muted mono small"
                            data-testid={`run-server-target-${run.id}`}
                          >
                            {serverDisambiguation(server)}
                          </span>
                        )}
                      </span>
                      <Badge tone={runStatusTone(run.status)} dot>
                        {runStatusLabel(run.status)}
                      </Badge>
                      <span className="mono small" data-testid={`run-exit-${run.id}`}>
                        {run.exitCode === null ? "—" : `exit ${run.exitCode}`}
                      </span>
                      <span
                        className="scripts-run-row__tail"
                        data-testid={`run-tail-${run.id}`}
                      >
                        {run.error ? run.error.message : tail}
                      </span>
                      <span
                        className="mono small muted"
                        data-testid={`run-duration-${run.id}`}
                      >
                        {formatRunDuration(run.durationMs)}
                      </span>
                    </button>
                    {cancellable && (
                      <IconButton
                        label={`Cancel run on ${serverName}`}
                        tooltip="Cancel this run"
                        icon={<X size={14} />}
                        disabled={Boolean(busy[`cancel-${batch.id}-${run.serverId}`])}
                        data-testid={`run-cancel-${run.id}`}
                        onClick={() => onCancelRun(run.serverId)}
                      />
                    )}
                  </div>
                  {run.error && (
                    <p
                      className="muted small scripts-run-row__error"
                      data-testid={`run-error-${run.id}`}
                      role="alert"
                      style={{ padding: "0 12px 8px" }}
                    >
                      {run.error.message}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        </div>

        {selectedRun && (
          <RunOutputPane
            key={selectedRun.id}
            runId={selectedRun.id}
            serverName={labelFor(selectedRun.serverId)}
            status={selectedRun.status}
            exitCode={selectedRun.exitCode}
            output={outputsByRunId[selectedRun.id]}
          />
        )}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Per-run output pane                                                         */
/* -------------------------------------------------------------------------- */

function RunOutputPane({
  runId,
  serverName,
  status,
  exitCode,
  output,
}: {
  runId: string;
  serverName: string;
  status: ScriptRunStatus;
  exitCode: number | null;
  output:
    | {
        text: string;
        loaded: boolean;
        truncated: boolean;
        loading: boolean;
        error: string | null;
      }
    | undefined;
}) {
  const [wrap, setWrap] = useState(true);
  const [autoScroll, setAutoScroll] = useState(true);
  const [outputSearch, setOutputSearch] = useState("");
  const preRef = useRef<HTMLPreElement | null>(null);

  useEffect(() => {
    void useScriptsStore.getState().loadOutput(runId);
  }, [runId]);

  const text = output?.text ?? "";

  useEffect(() => {
    const el = preRef.current;
    if (el && autoScroll) el.scrollTop = el.scrollHeight;
  }, [text, autoScroll]);

  const handleScroll = (): void => {
    const el = preRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
    if (!nearBottom && autoScroll) setAutoScroll(false);
  };

  const omitted = omittedBytesFromMarker(text);
  const bodyText =
    omitted > 0 ? text.replace(/^\[\.\.\. \d+ bytes omitted \.\.\.]\n?/, "") : text;

  const renderBody = (): React.ReactNode => {
    if (!outputSearch.trim()) return bodyText || "(no output yet)";
    const query = outputSearch.trim().toLowerCase();
    const parts = bodyText.split(new RegExp(`(${escapeRegExp(query)})`, "gi"));
    return parts.map((part, i) =>
      part.toLowerCase() === query ? (
        <mark key={i}>{part}</mark>
      ) : (
        <span key={i}>{part}</span>
      ),
    );
  };

  return (
    <div className="scripts-output" data-testid="run-output-pane">
      <div className="scripts-output__head">
        <strong data-testid="output-server">{serverName}</strong>
        <Badge tone={runStatusTone(status)} dot>
          {runStatusLabel(status)}
        </Badge>
        <span className="mono small muted" data-testid="output-exit">
          {exitCode === null ? "exit —" : `exit ${exitCode}`}
        </span>
        <div className="scripts-output__search">
          <Search size={13} aria-hidden="true" />
          <Input
            type="search"
            placeholder="Search output…"
            value={outputSearch}
            onChange={(e) => setOutputSearch(e.target.value)}
            aria-label="Search output"
            data-testid="output-search"
          />
        </div>
        <Switch
          checked={wrap}
          onChange={setWrap}
          label="Wrap"
          aria-label="Wrap output lines"
        />
        <Switch
          checked={autoScroll}
          onChange={setAutoScroll}
          label="Auto-scroll"
          aria-label="Auto-scroll output"
        />
        <CopyButton text={text} label="Copy" ariaLabel="Copy output" />
        {!autoScroll && (
          <Button
            variant="ghost"
            size="sm"
            data-testid="output-jump-latest"
            onClick={() => {
              setAutoScroll(true);
              const el = preRef.current;
              if (el) el.scrollTop = el.scrollHeight;
            }}
          >
            Jump to latest
          </Button>
        )}
      </div>
      {output?.loading && (
        <p
          className="muted small"
          data-testid="output-loading"
          style={{ padding: "8px 12px" }}
        >
          Loading output…
        </p>
      )}
      {output?.error && (
        <p
          className="form-error"
          role="alert"
          data-testid="output-error"
          style={{ margin: "8px 12px" }}
        >
          {output.error}
        </p>
      )}
      <pre
        ref={preRef}
        onScroll={handleScroll}
        className={`scripts-output__body${wrap ? "" : " scripts-output__body--nowrap"}`}
        data-testid="script-output"
        tabIndex={0}
        aria-label={`Output for ${serverName}`}
      >
        {omitted > 0 && (
          <span className="scripts-output__omitted" data-testid="output-omitted">
            [... {omitted} bytes omitted ...]
          </span>
        )}
        {renderBody()}
      </pre>
      {output?.truncated && omitted === 0 && (
        <p
          className="muted small"
          data-testid="output-truncated"
          style={{ padding: "0 12px 8px" }}
        >
          Output was truncated to fit the retained limit.
        </p>
      )}
      <span hidden data-testid="output-run-id">
        {runId}
      </span>
    </div>
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
