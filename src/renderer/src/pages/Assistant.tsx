import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowDown,
  ChevronDown,
  ChevronRight,
  History,
  Pencil,
  Plus,
  Search,
  Send,
  Settings as SettingsIcon,
  Shield,
  Sparkles,
  Square,
  Trash2,
} from "lucide-react";
import Markdown from "react-markdown";
import { expandSkillPrompt, parseSkillCommand } from "@shared/skills";
import type {
  AssistantSkill,
  AssistantToolCall,
  AssistantTranscriptEntry,
} from "@shared/types";
import { api } from "../api/client";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { SectionHeader } from "../components/ui/SectionHeader";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { Badge } from "../components/ui/Badge";
import { EmptyState } from "../components/ui/EmptyState";
import { Textarea } from "../components/ui/Textarea";
import { Input } from "../components/ui/Input";
import { Select } from "../components/ui/Select";
import { Switch } from "../components/ui/Switch";
import { Checkbox } from "../components/ui/Checkbox";
import { IconButton } from "../components/ui/IconButton";
import { Modal } from "../components/ui/Modal";
import { CopyButton } from "../components/ui/CopyButton";
import { ProviderManager } from "../components/assistant/ProviderManager";
import { useAppStore } from "../state/app";
import { useUiStore } from "../state/ui";
import {
  pendingApprovalCount,
  pendingForConversation,
  useAssistantStore,
  type LiveTurn,
} from "../state/assistant";
import {
  formatUsage,
  groupConversationsByDate,
  isSafeExternalUrl,
  splitMarkdownTables,
  tokenizeInline,
  toolPlainName,
  toolStatusLabel,
  toolStatusTone,
  transcriptToRenderBlocks,
  turnStatusLabel,
  turnStatusTone,
  type RenderBlock,
} from "../lib/assistant";

const PRIVACY_KEY_PREFIX = "meridian.assistant.privacy.";

function privacySeen(providerId: string): boolean {
  try {
    return window.localStorage.getItem(PRIVACY_KEY_PREFIX + providerId) === "1";
  } catch {
    return false;
  }
}
function markPrivacySeen(providerId: string): void {
  try {
    window.localStorage.setItem(PRIVACY_KEY_PREFIX + providerId, "1");
  } catch {
    // ignore
  }
}

function extractText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (typeof node === "object" && "props" in node) {
    const props = (node as { props?: { children?: ReactNode } }).props;
    return extractText(props?.children);
  }
  return "";
}

function SafeLink({ href, children }: { href?: string; children: ReactNode }) {
  const safe = href !== undefined && isSafeExternalUrl(href);
  if (!safe) {
    return (
      <span>
        {children} <span className="assistant-md__link-removed">(link removed)</span>
      </span>
    );
  }
  return (
    <a
      href={href}
      onClick={(e) => {
        e.preventDefault();
        void api.openExternal(href).catch(() => undefined);
      }}
    >
      {children}
    </a>
  );
}

function InlineCell({ text }: { text: string }) {
  return (
    <>
      {tokenizeInline(text).map((token, i) => {
        switch (token.type) {
          case "code":
            return (
              <code key={i} className="assistant-md__inline-code">
                {token.text}
              </code>
            );
          case "bold":
            return <strong key={i}>{token.text}</strong>;
          case "italic":
            return <em key={i}>{token.text}</em>;
          case "link":
            return (
              <SafeLink key={i} href={token.href}>
                {token.text}
              </SafeLink>
            );
          default:
            return <span key={i}>{token.text}</span>;
        }
      })}
    </>
  );
}

function MarkdownBody({ text }: { text: string }) {
  const segments = splitMarkdownTables(text);
  return (
    <div className="assistant-md" data-testid="assistant-markdown">
      {segments.map((segment, i) =>
        segment.type === "table" ? (
          <div className="assistant-table-wrap" key={i}>
            <table className="assistant-table" data-testid="assistant-table">
              <thead>
                <tr>
                  {segment.table.headers.map((header, j) => (
                    <th
                      key={j}
                      style={{
                        textAlign: segment.table.aligns[j] ?? undefined,
                      }}
                    >
                      <InlineCell text={header} />
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {segment.table.rows.map((row, r) => (
                  <tr key={r}>
                    {row.map((cell, j) => (
                      <td
                        key={j}
                        style={{
                          textAlign: segment.table.aligns[j] ?? undefined,
                        }}
                      >
                        <InlineCell text={cell} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Markdown
            key={i}
            skipHtml
            urlTransform={(url) => (isSafeExternalUrl(url) ? url : "")}
            components={{
              a: ({ href, children }) => <SafeLink href={href}>{children}</SafeLink>,
              img: ({ alt, src }) => (
                <span
                  className="assistant-md__img"
                  data-testid="assistant-markdown-image"
                >
                  {alt ? `${alt} ` : ""}
                  {src ? `(${String(src)})` : ""}
                </span>
              ),
              pre: ({ children }) => {
                const codeText = extractText(children);
                return (
                  <div className="assistant-codeblock">
                    <div className="assistant-codeblock__bar">
                      <CopyButton
                        text={codeText}
                        label="Copy"
                        size="sm"
                        variant="ghost"
                      />
                    </div>
                    <pre>{children}</pre>
                  </div>
                );
              },
            }}
          >
            {segment.text}
          </Markdown>
        ),
      )}
    </div>
  );
}

interface ToolView {
  requestId?: string;
  toolName?: string;
  serverName?: string;
  serverId?: string;
  command?: string;
  path?: string;
  display?: string;
  reason?: string;
  status?: AssistantToolCall["status"];
  resultPreview?: string;
  error?: string;
}

function toolViewFromEntry(e: AssistantTranscriptEntry): ToolView {
  return {
    requestId: e.requestId,
    toolName: e.toolName,
    serverName: e.serverName,
    serverId: e.serverId,
    command: e.command,
    path: e.path,
    display: e.display,
    reason: e.reason,
    status: e.status,
    resultPreview: e.resultPreview,
    error: e.error,
  };
}

function toolViewFromCall(c: AssistantToolCall): ToolView {
  return {
    requestId: c.requestId,
    toolName: c.toolName,
    serverName: c.serverName,
    serverId: c.serverId,
    command: c.command,
    path: c.path,
    display: c.display,
    reason: c.reason,
    status: c.status,
    resultPreview: c.resultPreview,
    error: c.error,
  };
}

function ToolCard({
  tool,
  denyNote,
  onDenyNoteChange,
  onApprove,
  onDeny,
  busy,
}: {
  tool: ToolView;
  denyNote: string;
  onDenyNoteChange: (v: string) => void;
  onApprove: () => void;
  onDeny: () => void;
  busy: boolean;
}) {
  const [resultOpen, setResultOpen] = useState(false);
  const exact = tool.command ?? tool.path ?? tool.display ?? "";
  const awaiting = tool.status === "awaiting-approval";
  return (
    <div
      className="tool-card"
      data-testid="tool-card"
      data-tool-status={tool.status ?? ""}
    >
      <div className="tool-card__head">
        <span className="tool-card__name">{toolPlainName(tool.toolName ?? "")}</span>
        {tool.serverName && (
          <span className="tool-card__server">{tool.serverName}</span>
        )}
        {tool.status && (
          <Badge tone={toolStatusTone(tool.status)}>
            {toolStatusLabel(tool.status)}
          </Badge>
        )}
      </div>
      {tool.reason && <p className="tool-card__reason">{tool.reason}</p>}
      {exact && (
        <pre className="tool-card__command mono" data-testid="tool-command">
          {exact}
        </pre>
      )}
      {tool.error && (
        <p className="tool-card__error" role="alert" data-testid="tool-error">
          {tool.error}
        </p>
      )}
      {awaiting && tool.requestId && (
        <div className="tool-card__actions" data-testid="tool-approval">
          <Button
            variant="primary"
            size="sm"
            loading={busy}
            onClick={onApprove}
            data-testid="tool-approve"
          >
            Approve
          </Button>
          <Input
            aria-label="Deny note (optional)"
            placeholder="Note for the deny (optional)"
            value={denyNote}
            onChange={(e) => onDenyNoteChange(e.target.value)}
            data-testid="tool-deny-note"
          />
          <Button
            variant="danger"
            size="sm"
            loading={busy}
            onClick={onDeny}
            data-testid="tool-deny"
          >
            Deny
          </Button>
        </div>
      )}
      {tool.resultPreview && (
        <div className="tool-card__result">
          <button
            type="button"
            className="tool-card__result-toggle"
            aria-expanded={resultOpen}
            onClick={() => setResultOpen((o) => !o)}
            data-testid="tool-result-toggle"
          >
            {resultOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            Result preview
          </button>
          {resultOpen && (
            <pre className="tool-card__result-body mono" data-testid="tool-result">
              {tool.resultPreview}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

function ThinkingBlock({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (!text) return null;
  return (
    <div className="thinking-block">
      <button
        type="button"
        className="thinking-block__toggle"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        data-testid="thinking-toggle"
      >
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        Thinking
      </button>
      {open && (
        <div className="thinking-block__body" data-testid="thinking-body">
          {text}
        </div>
      )}
    </div>
  );
}

export function Assistant() {
  const providers = useAssistantStore((s) => s.providers);
  const skills = useAssistantStore((s) => s.skills);
  const conversations = useAssistantStore((s) => s.conversations);
  const openId = useAssistantStore((s) => s.openId);
  const view = useAssistantStore((s) => s.view);
  const liveByConversation = useAssistantStore((s) => s.liveByConversation);
  const storeError = useAssistantStore((s) => s.error);
  const assistantBusy = useAssistantStore((s) => s.busy);
  const load = useAssistantStore((s) => s.load);
  const openConversation = useAssistantStore((s) => s.openConversation);
  const createConversation = useAssistantStore((s) => s.createConversation);
  const updateConversation = useAssistantStore((s) => s.updateConversation);
  const deleteConversation = useAssistantStore((s) => s.deleteConversation);
  const clearConversations = useAssistantStore((s) => s.clearConversations);
  const send = useAssistantStore((s) => s.send);
  const stop = useAssistantStore((s) => s.stop);
  const resolveTool = useAssistantStore((s) => s.resolveTool);

  const servers = useAppStore((s) => s.snapshot?.servers ?? []);
  const settings = useAppStore((s) => s.snapshot?.settings);
  const requestConfirm = useUiStore((s) => s.requestConfirm);
  const navigateTo = useUiStore((s) => s.navigate);
  const pendingAssistantServerId = useUiStore((s) => s.pendingAssistantServerId);
  const pendingNewAssistant = useUiStore((s) => s.pendingNewAssistant);
  const clearPendingAssistant = useUiStore((s) => s.clearPendingAssistant);

  const [showProviders, setShowProviders] = useState(false);
  const [search, setSearch] = useState("");
  const [composer, setComposer] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [scopeOpen, setScopeOpen] = useState(false);
  const [scopeSearch, setScopeSearch] = useState("");
  const [denyNotes, setDenyNotes] = useState<Record<string, string>>({});
  const [privacyOpen, setPrivacyOpen] = useState(false);
  const [pendingSendText, setPendingSendText] = useState<string | null>(null);
  const [stickBottom, setStickBottom] = useState(true);
  const [listOpen, setListOpen] = useState(false);
  /* Skills (T11a) composer state. */
  const [skillDismissed, setSkillDismissed] = useState(false);
  const [activeSkillIndex, setActiveSkillIndex] = useState(0);
  const [skillPreviewOpen, setSkillPreviewOpen] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const handledPendingRef = useRef(false);

  useEffect(() => {
    void load();
  }, [load]);

  const defaultProviderId = settings?.assistant?.defaultProviderId ?? null;
  const defaultProvider = useMemo(() => {
    if (defaultProviderId) {
      const found = providers.find((p) => p.id === defaultProviderId && p.enabled);
      if (found) return found;
    }
    return providers.find((p) => p.enabled) ?? null;
  }, [providers, defaultProviderId]);

  useEffect(() => {
    if (!pendingNewAssistant) handledPendingRef.current = false;
  }, [pendingNewAssistant]);

  // Pending "Ask assistant" / palette new conversation.
  useEffect(() => {
    if (!pendingNewAssistant || handledPendingRef.current) return;
    if (providers.length === 0 && !useAssistantStore.getState().loaded) return;
    handledPendingRef.current = true;
    const serverId = pendingAssistantServerId;
    clearPendingAssistant();
    if (!defaultProvider) {
      void Promise.resolve().then(() => setShowProviders(true));
      return;
    }
    void createConversation({
      providerId: defaultProvider.id,
      serverIds: serverId ? [serverId] : [],
      planMode: false,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingNewAssistant, providers.length, defaultProvider?.id]);

  // Open selected conversation if its view isn't loaded.
  useEffect(() => {
    if (openId && view?.id !== openId) void openConversation(openId);
  }, [openId, view?.id, openConversation]);

  const live: LiveTurn | undefined = openId ? liveByConversation[openId] : undefined;
  const isRunning = live?.status === "running";
  const pendingCount = useMemo(
    () => pendingApprovalCount(liveByConversation, view),
    [liveByConversation, view],
  );

  const filteredConversations = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = q
      ? conversations.filter((c) => c.title.toLowerCase().includes(q))
      : conversations;
    return groupConversationsByDate(list);
  }, [conversations, search]);

  const blocks: RenderBlock[] = useMemo(
    () => transcriptToRenderBlocks(view?.transcript ?? []),
    [view?.transcript],
  );

  // Live tool calls not yet in transcript.
  const liveToolsNotInTranscript = useMemo(() => {
    if (!live) return [] as AssistantToolCall[];
    const inTranscript = new Set(
      (view?.transcript ?? [])
        .map((e) => e.requestId)
        .filter((x): x is string => Boolean(x)),
    );
    return Object.values(live.tools).filter((t) => !inTranscript.has(t.requestId));
  }, [live, view?.transcript]);

  const scrollToBottom = (): void => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  };

  useEffect(() => {
    if (stickBottom) scrollToBottom();
  }, [view?.transcript.length, live?.text, live?.thinking, live?.tools, stickBottom]);

  const onScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    setStickBottom(nearBottom);
  };

  const doSend = async (text: string): Promise<void> => {
    if (!openId) return;
    setComposer("");
    setSkillDismissed(false);
    setSkillPreviewOpen(false);
    await send(openId, text);
  };

  /* Skills (T11a): suggestion list while the composer is a leading `/word`
   * with no space yet, plus the expanded preview for a known skill. */
  const skillQueryMatch = /^\/([a-z0-9-]*)$/i.exec(composer);
  const skillQuery = skillQueryMatch ? skillQueryMatch[1]!.toLowerCase() : null;
  const filteredSkills: AssistantSkill[] =
    skillQuery === null
      ? []
      : skills.filter(
          (s) => s.name.startsWith(skillQuery) || s.name.includes(skillQuery),
        );
  const suggestionOpen = skillQuery !== null && !skillDismissed;
  const clampedActive =
    filteredSkills.length === 0
      ? 0
      : Math.min(activeSkillIndex, filteredSkills.length - 1);
  const acceptSkill = (skill: AssistantSkill): void => {
    setComposer(`/${skill.name} `);
    setSkillDismissed(true);
    setSkillPreviewOpen(false);
    composerRef.current?.focus();
  };
  const parsedComposerSkill = parseSkillCommand(composer);
  const composerSkill =
    parsedComposerSkill !== null
      ? skills.find((s) => s.name === parsedComposerSkill.name)
      : undefined;
  const scopedServerNames = view
    ? servers.filter((s) => view.serverIds.includes(s.id)).map((s) => s.name)
    : [];
  const composerSkillPreview =
    composerSkill !== undefined && parsedComposerSkill !== null
      ? expandSkillPrompt(
          composerSkill.prompt,
          scopedServerNames,
          parsedComposerSkill.input,
        )
      : null;
  const activeSkillId =
    suggestionOpen && filteredSkills[clampedActive]
      ? filteredSkills[clampedActive]!.id
      : null;
  // Keep the active suggestion visible when arrow-keying through a list
  // longer than the visible area ("nearest" is a no-op when already shown,
  // and instant rather than smooth, so reduced-motion is unaffected).
  useEffect(() => {
    if (!activeSkillId) return;
    document
      .getElementById(`skill-option-${activeSkillId}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeSkillId]);

  const handleSend = async (): Promise<void> => {
    const text = composer.trim();
    if (!text || !openId || !view) return;
    // Unknown `/word`: ask before sending as plain text.
    const parsed = parseSkillCommand(text);
    if (parsed !== null && !skills.some((s) => s.name === parsed.name)) {
      const ok = await requestConfirm({
        title: `No skill named /${parsed.name}`,
        message: `No skill named /${parsed.name} — send as plain text?`,
        confirmLabel: "Send as plain text",
        cancelLabel: "Cancel",
      });
      if (!ok) return;
    }
    if (!privacySeen(view.providerId)) {
      setPendingSendText(text);
      setPrivacyOpen(true);
      return;
    }
    await doSend(text);
  };

  const confirmPrivacy = (): void => {
    if (view) markPrivacySeen(view.providerId);
    setPrivacyOpen(false);
    const text = pendingSendText;
    setPendingSendText(null);
    if (text) void doSend(text);
  };

  const handleNew = async (): Promise<void> => {
    if (!defaultProvider) {
      setShowProviders(true);
      return;
    }
    await createConversation({
      providerId: defaultProvider.id,
      serverIds: [],
      planMode: false,
    });
    setStickBottom(true);
  };

  const handleRetry = (): void => {
    const text = live?.lastUserText ?? composer.trim();
    if (text && openId) void doSend(text);
  };

  const providerOptions = providers.map((p) => ({
    value: p.id,
    label: p.enabled ? p.name : `${p.name} (disabled)`,
    description: p.model,
    disabled: !p.enabled,
  }));

  const scopedServers = servers.filter((s) =>
    scopeSearch.trim()
      ? s.name.toLowerCase().includes(scopeSearch.trim().toLowerCase())
      : true,
  );

  const lastUsage = live?.usage;
  const turnStatus = live?.status ?? view?.lastTurnStatus;

  return (
    <Page transitionKey="assistant" className="assistant-page">
      <PageHeader
        eyebrow="Tools"
        title="Assistant"
        subtitle={
          providers.length === 0
            ? "Add an AI provider to start chatting."
            : "Chat with a model that can inspect the servers in scope."
        }
        actions={
          <>
            <Button
              variant="secondary"
              leftIcon={<Shield size={15} />}
              onClick={() => setPrivacyOpen(true)}
              data-testid="privacy-button"
            >
              Privacy
            </Button>
            <Button
              variant="secondary"
              leftIcon={<SettingsIcon size={15} />}
              onClick={() => setShowProviders(true)}
              data-testid="providers-button"
            >
              Providers
            </Button>
          </>
        }
      />
      <div className="page__body">
        {providers.length === 0 ? (
          <Card className="assistant-empty">
            <EmptyState
              icon={<Sparkles size={32} />}
              title="No provider configured"
              testId="assistant-provider-empty"
              body="The assistant needs an AI provider: a wire format (Anthropic Messages or OpenAI chat-completions), a base URL, a model, and optionally an API key. Hosted and local providers both work. Nothing is sent anywhere until you add a provider and send a message."
              action={
                <Button
                  variant="primary"
                  leftIcon={<Plus size={15} />}
                  onClick={() => setShowProviders(true)}
                  data-testid="empty-add-provider"
                >
                  Add a provider
                </Button>
              }
            />
          </Card>
        ) : (
          <div
            className={`assistant-layout ${listOpen ? "assistant-layout--list-open" : ""}`}
          >
            <Card className="assistant-conversations" aria-label="Conversations">
              <SectionHeader
                eyebrow="Conversations"
                title={`${conversations.length}`}
              />
              <div className="assistant-conv-toolbar">
                <div className="assistant-conv-search">
                  <Search size={14} aria-hidden="true" />
                  <input
                    aria-label="Search conversations"
                    placeholder="Search conversations"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    data-testid="conversation-search"
                  />
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  leftIcon={<Plus size={14} />}
                  onClick={() => void handleNew()}
                  data-testid="new-conversation"
                  loading={Boolean(assistantBusy.createConversation)}
                >
                  New
                </Button>
              </div>
              {conversations.length === 0 ? (
                <EmptyState
                  compact
                  icon={<History size={22} />}
                  title="No conversations"
                  body="Start a new conversation to chat with the assistant."
                />
              ) : (
                <>
                  <div className="assistant-conv-list" data-testid="conversation-list">
                    {filteredConversations.map((group) => (
                      <div key={group.label} className="assistant-conv-group">
                        <p className="assistant-conv-group-label">{group.label}</p>
                        {group.items.map((c) => {
                          const pending = pendingForConversation(
                            liveByConversation,
                            c.id,
                            view,
                          );
                          const isOpen = c.id === openId;
                          return (
                            <div
                              key={c.id}
                              className={`assistant-conv-item ${isOpen ? "assistant-conv-item--active" : ""}`}
                              data-testid={`conversation-item-${c.id}`}
                            >
                              {renamingId === c.id ? (
                                <form
                                  className="assistant-conv-rename"
                                  onSubmit={(e) => {
                                    e.preventDefault();
                                    const title = renameText.trim();
                                    if (title) void updateConversation(c.id, { title });
                                    setRenamingId(null);
                                  }}
                                >
                                  <Input
                                    aria-label="Conversation title"
                                    value={renameText}
                                    onChange={(e) => setRenameText(e.target.value)}
                                    autoFocus
                                    data-testid="conversation-rename-input"
                                  />
                                  <Button
                                    size="sm"
                                    variant="primary"
                                    type="submit"
                                    data-testid="conversation-rename-save"
                                  >
                                    Save
                                  </Button>
                                </form>
                              ) : (
                                <>
                                  <button
                                    type="button"
                                    className="assistant-conv-title"
                                    aria-current={isOpen ? "true" : undefined}
                                    onClick={() => {
                                      handledPendingRef.current = false;
                                      void openConversation(c.id);
                                      setStickBottom(true);
                                      setListOpen(false);
                                    }}
                                    data-testid={`conversation-open-${c.id}`}
                                  >
                                    <span className="assistant-conv-title-text">
                                      {c.title || "New conversation"}
                                    </span>
                                    {pending > 0 && (
                                      <span
                                        className="conv-pending-badge"
                                        title={`${pending} tool call${pending > 1 ? "s" : ""} awaiting approval`}
                                        aria-label={`${pending} tool call${pending > 1 ? "s" : ""} awaiting approval`}
                                        data-testid="conversation-pending-badge"
                                      >
                                        {pending}
                                      </span>
                                    )}
                                    {c.planMode && <Badge tone="blue">Plan</Badge>}
                                  </button>
                                  <span className="assistant-conv-item-actions">
                                    <IconButton
                                      label={`Rename conversation ${c.title}`}
                                      icon={<Pencil size={13} />}
                                      onClick={() => {
                                        setRenamingId(c.id);
                                        setRenameText(c.title);
                                      }}
                                      data-testid={`conversation-rename-${c.id}`}
                                    />
                                    <IconButton
                                      label={`Delete conversation ${c.title}`}
                                      icon={<Trash2 size={13} />}
                                      onClick={() => {
                                        void (async () => {
                                          const ok = await requestConfirm({
                                            title: "Delete this conversation?",
                                            message:
                                              "The conversation and its transcript will be removed.",
                                            confirmLabel: "Delete",
                                            destructive: true,
                                          });
                                          if (ok) await deleteConversation(c.id);
                                        })();
                                      }}
                                      data-testid={`conversation-delete-${c.id}`}
                                    />
                                  </span>
                                </>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                  <div className="assistant-conv-footer">
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        void (async () => {
                          const ok = await requestConfirm({
                            title: "Clear all conversations?",
                            message:
                              "Every conversation and transcript will be removed.",
                            confirmLabel: "Clear all",
                            destructive: true,
                          });
                          if (ok) await clearConversations();
                        })();
                      }}
                      data-testid="clear-conversations"
                    >
                      Clear all
                    </Button>
                  </div>
                </>
              )}
            </Card>

            <Card className="assistant-chat">
              <div className="assistant-list-toggle-row">
                <Button
                  size="sm"
                  variant="secondary"
                  leftIcon={<History size={14} />}
                  aria-expanded={listOpen}
                  onClick={() => setListOpen((o) => !o)}
                  data-testid="conversations-toggle"
                >
                  Conversations
                </Button>
              </div>
              {view ? (
                <>
                  <div className="assistant-chat__header">
                    <div className="assistant-chat__title-row">
                      <form
                        className="assistant-title-form"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const title = String(
                            new FormData(e.currentTarget).get("title") ?? "",
                          ).trim();
                          if (title && title !== view.title)
                            void updateConversation(view.id, { title });
                        }}
                      >
                        <label className="sr-only" htmlFor="assistant-title-input">
                          Conversation title
                        </label>
                        <input
                          id="assistant-title-input"
                          name="title"
                          defaultValue={view.title}
                          placeholder="New conversation"
                          key={`${view.id}-${view.title}`}
                          className="assistant-title-input"
                          data-testid="conversation-title"
                        />
                      </form>
                      {pendingCount > 0 ? (
                        <Badge tone="amber" data-testid="pending-approvals-badge">
                          {pendingCount} awaiting approval
                        </Badge>
                      ) : (
                        turnStatus && (
                          <Badge
                            tone={turnStatusTone(turnStatus)}
                            data-testid="turn-status"
                          >
                            {turnStatusLabel(turnStatus)}
                          </Badge>
                        )
                      )}
                      {lastUsage && (
                        <span className="assistant-usage mono" data-testid="turn-usage">
                          {formatUsage(lastUsage)}
                        </span>
                      )}
                    </div>

                    <div className="assistant-chat__controls">
                      <Select
                        label="Provider"
                        hideLabel
                        value={view.providerId}
                        onChange={(v) =>
                          void updateConversation(view.id, { providerId: v })
                        }
                        options={providerOptions}
                        disabled={isRunning}
                        testId="conversation-provider"
                      />
                      <div className="scope-picker" data-testid="scope-picker">
                        <button
                          type="button"
                          className="btn btn--secondary scope-picker__trigger"
                          aria-expanded={scopeOpen}
                          aria-haspopup="true"
                          onClick={() => setScopeOpen((o) => !o)}
                          disabled={isRunning}
                          data-testid="scope-picker-toggle"
                        >
                          Servers in scope:{" "}
                          {view.serverIds.length === 0
                            ? "None"
                            : `${view.serverIds.length} selected`}
                        </button>
                        {scopeOpen && (
                          <div
                            className="scope-picker__panel"
                            role="group"
                            aria-label="Servers in scope"
                          >
                            <Input
                              aria-label="Search servers"
                              placeholder="Search servers"
                              value={scopeSearch}
                              onChange={(e) => setScopeSearch(e.target.value)}
                              data-testid="scope-search"
                            />
                            <p className="muted scope-picker__help">
                              The assistant cannot touch servers that are not in scope.
                              “No servers” is a valid choice.
                            </p>
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() =>
                                void updateConversation(view.id, { serverIds: [] })
                              }
                              data-testid="scope-none"
                            >
                              No servers
                            </Button>
                            <div className="scope-picker__list">
                              {scopedServers.map((s) => (
                                <Checkbox
                                  key={s.id}
                                  checked={view.serverIds.includes(s.id)}
                                  onChange={(checked) => {
                                    const next = checked
                                      ? [...view.serverIds, s.id]
                                      : view.serverIds.filter((x) => x !== s.id);
                                    void updateConversation(view.id, {
                                      serverIds: next,
                                    });
                                  }}
                                  label={s.name}
                                />
                              ))}
                              {scopedServers.length === 0 && (
                                <p className="muted">No servers match.</p>
                              )}
                            </div>
                            <Button
                              size="sm"
                              variant="secondary"
                              onClick={() => setScopeOpen(false)}
                              data-testid="scope-close"
                            >
                              Done
                            </Button>
                          </div>
                        )}
                      </div>
                      <label
                        className="assistant-plan-toggle"
                        data-testid="plan-mode-toggle"
                        title="Plan mode: propose only — run_command is never offered to the model"
                      >
                        <Switch
                          checked={view.planMode}
                          onChange={(v) =>
                            void updateConversation(view.id, { planMode: v })
                          }
                          aria-label="Plan mode"
                          disabled={isRunning}
                        />
                        <span>Plan mode</span>
                      </label>
                    </div>
                  </div>

                  {view.toolsUnavailable && (
                    <div
                      className="assistant-banner assistant-banner--warning"
                      role="status"
                      data-testid="tools-unavailable-banner"
                    >
                      This provider does not support tools; answers are text-only.
                    </div>
                  )}
                  {view.readOnly && (
                    <div
                      className="assistant-banner assistant-banner--warning"
                      role="status"
                      data-testid="readonly-banner"
                    >
                      <span>
                        {view.notice ??
                          "This conversation reached the history limit and is read-only."}
                      </span>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => void handleNew()}
                        data-testid="readonly-new"
                      >
                        Start a new conversation
                      </Button>
                    </div>
                  )}

                  <div className="assistant-thread-wrap">
                    <div
                      className="assistant-chat__thread"
                      ref={scrollRef}
                      onScroll={onScroll}
                      data-testid="chat-thread"
                      aria-live="polite"
                    >
                      {blocks.length === 0 && !live?.text && (
                        <EmptyState
                          icon={<Sparkles size={28} />}
                          title="No messages yet"
                          body="Ask the assistant a question. It can only touch servers in scope, and commands always need your approval."
                        />
                      )}
                      {blocks.map((block) => {
                        if (block.type === "user") {
                          return (
                            <div
                              key={block.entry.id}
                              className="msg msg--user"
                              data-testid="msg-user"
                            >
                              <div className="msg__body">
                                {block.entry.skillName && (
                                  <span
                                    className="skill-chip mono"
                                    data-testid="skill-chip"
                                    title={`Sent via skill /${block.entry.skillName}`}
                                  >
                                    /{block.entry.skillName}
                                  </span>
                                )}
                                {block.entry.text}
                              </div>
                            </div>
                          );
                        }
                        if (block.type === "error") {
                          return (
                            <div
                              key={block.entry.id}
                              className="msg msg--error"
                              role="alert"
                              data-testid="msg-error"
                            >
                              {block.entry.text ?? block.entry.error}
                            </div>
                          );
                        }
                        if (block.type === "tool") {
                          const tool = enrichTool(toolViewFromEntry(block.entry), live);
                          return (
                            <div key={block.entry.id} className="msg msg--assistant">
                              <ToolCard
                                tool={tool}
                                denyNote={denyNotes[tool.requestId ?? ""] ?? ""}
                                onDenyNoteChange={(v) =>
                                  setDenyNotes((n) => ({
                                    ...n,
                                    [tool.requestId ?? ""]: v,
                                  }))
                                }
                                onApprove={() =>
                                  tool.requestId &&
                                  void resolveTool(tool.requestId, "approve")
                                }
                                onDeny={() =>
                                  tool.requestId &&
                                  void resolveTool(
                                    tool.requestId,
                                    "deny",
                                    denyNotes[tool.requestId] || undefined,
                                  )
                                }
                                busy={Boolean(
                                  tool.requestId && assistantBusy[tool.requestId],
                                )}
                              />
                            </div>
                          );
                        }
                        return (
                          <div
                            key={block.entry.id}
                            className="msg msg--assistant"
                            data-testid="msg-assistant"
                          >
                            {block.entry.thinking && (
                              <ThinkingBlock text={block.entry.thinking} />
                            )}
                            {block.entry.text && (
                              <MarkdownBody text={block.entry.text} />
                            )}
                            {block.entry.stopped && (
                              <p className="msg__stopped muted">(stopped)</p>
                            )}
                            {block.entry.truncated && (
                              <p className="msg__stopped muted">(truncated)</p>
                            )}
                            {block.tools.map((t) => {
                              const tool = enrichTool(toolViewFromEntry(t), live);
                              return (
                                <ToolCard
                                  key={t.id}
                                  tool={tool}
                                  denyNote={denyNotes[tool.requestId ?? ""] ?? ""}
                                  onDenyNoteChange={(v) =>
                                    setDenyNotes((n) => ({
                                      ...n,
                                      [tool.requestId ?? ""]: v,
                                    }))
                                  }
                                  onApprove={() =>
                                    tool.requestId &&
                                    void resolveTool(tool.requestId, "approve")
                                  }
                                  onDeny={() =>
                                    tool.requestId &&
                                    void resolveTool(
                                      tool.requestId,
                                      "deny",
                                      denyNotes[tool.requestId] || undefined,
                                    )
                                  }
                                  busy={Boolean(
                                    tool.requestId && assistantBusy[tool.requestId],
                                  )}
                                />
                              );
                            })}
                          </div>
                        );
                      })}

                      {!live?.committed &&
                        (live?.text ||
                          live?.thinking ||
                          liveToolsNotInTranscript.length > 0) && (
                          <div className="msg msg--assistant" data-testid="msg-live">
                            {live?.thinking && <ThinkingBlock text={live.thinking} />}
                            {live?.text && <MarkdownBody text={live.text} />}
                            {liveToolsNotInTranscript.map((call) => (
                              <ToolCard
                                key={call.requestId}
                                tool={toolViewFromCall(call)}
                                denyNote={denyNotes[call.requestId] ?? ""}
                                onDenyNoteChange={(v) =>
                                  setDenyNotes((n) => ({ ...n, [call.requestId]: v }))
                                }
                                onApprove={() =>
                                  void resolveTool(call.requestId, "approve")
                                }
                                onDeny={() =>
                                  void resolveTool(
                                    call.requestId,
                                    "deny",
                                    denyNotes[call.requestId] || undefined,
                                  )
                                }
                                busy={Boolean(assistantBusy[call.requestId])}
                              />
                            ))}
                            {isRunning && !live?.text && (
                              <p className="muted" data-testid="turn-running">
                                Assistant is thinking…
                              </p>
                            )}
                          </div>
                        )}
                    </div>

                    {!stickBottom && (
                      <Button
                        size="sm"
                        variant="secondary"
                        className="assistant-jump"
                        leftIcon={<ArrowDown size={14} />}
                        onClick={() => {
                          setStickBottom(true);
                          scrollToBottom();
                        }}
                        data-testid="jump-to-latest"
                      >
                        Jump to latest
                      </Button>
                    )}
                  </div>

                  {live?.status === "error" && (
                    <div
                      className="assistant-banner assistant-banner--error"
                      role="alert"
                      data-testid="turn-error"
                    >
                      <span>{live.error ?? "The assistant turn failed."}</span>
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={handleRetry}
                        data-testid="turn-retry"
                      >
                        Retry
                      </Button>
                    </div>
                  )}
                  {live?.status === "refused" && (
                    <div
                      className="assistant-banner assistant-banner--warning"
                      role="status"
                      data-testid="turn-refused"
                    >
                      The model declined this request
                      {live.error ? `: ${live.error}` : ""}
                    </div>
                  )}
                  {live?.status === "truncated" && (
                    <div
                      className="assistant-banner assistant-banner--warning"
                      role="status"
                      data-testid="turn-truncated"
                    >
                      The response was truncated (output limit reached).
                    </div>
                  )}
                  {storeError && !live?.error && (
                    <div
                      className="assistant-banner assistant-banner--error"
                      role="alert"
                      data-testid="assistant-error"
                    >
                      {storeError}
                    </div>
                  )}

                  <div className="assistant-composer-wrap">
                    {suggestionOpen && (
                      <div
                        className="skill-suggestions"
                        role="listbox"
                        id="skill-suggestions"
                        aria-label="Skills"
                        data-testid="skill-suggestions"
                      >
                        {filteredSkills.map((skill, i) => (
                          <button
                            key={skill.id}
                            type="button"
                            role="option"
                            id={`skill-option-${skill.id}`}
                            aria-selected={i === clampedActive}
                            className={`skill-suggestion ${i === clampedActive ? "skill-suggestion--active" : ""}`}
                            data-testid={`skill-suggestion-${skill.name}`}
                            onMouseEnter={() => setActiveSkillIndex(i)}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              acceptSkill(skill);
                            }}
                          >
                            <span className="skill-suggestion__name mono">
                              /{skill.name}
                            </span>
                            {skill.description && (
                              <span className="skill-suggestion__desc">
                                {skill.description}
                              </span>
                            )}
                            {skill.planMode && <Badge tone="blue">Plan mode</Badge>}
                          </button>
                        ))}
                        {filteredSkills.length === 0 && (
                          <p className="skill-suggestions__empty muted">
                            No skills match.
                          </p>
                        )}
                        <button
                          type="button"
                          className="skill-suggestion skill-suggestion--manage"
                          data-testid="skill-manage"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            navigateTo({ name: "settings", section: "assistant" });
                          }}
                        >
                          Manage skills…
                        </button>
                      </div>
                    )}
                    {composerSkillPreview !== null && (
                      <div className="skill-preview" data-testid="skill-preview">
                        <span className="skill-preview__label muted">
                          Will send via /{composerSkill!.name}:
                        </span>
                        {skillPreviewOpen ? (
                          <pre
                            className="skill-preview__full mono"
                            data-testid="skill-preview-full"
                          >
                            {composerSkillPreview}
                          </pre>
                        ) : (
                          <span className="skill-preview__line">
                            {composerSkillPreview.split("\n")[0]}
                          </span>
                        )}
                        <button
                          type="button"
                          className="skill-preview__toggle"
                          aria-expanded={skillPreviewOpen}
                          onClick={() => setSkillPreviewOpen((o) => !o)}
                          data-testid="skill-preview-toggle"
                        >
                          {skillPreviewOpen ? "Hide full prompt" : "View full prompt"}
                        </button>
                      </div>
                    )}
                    <div className="assistant-composer">
                      <Textarea
                        ref={composerRef}
                        aria-label="Message"
                        placeholder="Message the assistant… (Enter to send, Shift+Enter for a new line)"
                        value={composer}
                        disabled={isRunning || view.readOnly}
                        role="combobox"
                        aria-expanded={suggestionOpen}
                        aria-controls="skill-suggestions"
                        aria-activedescendant={
                          suggestionOpen && filteredSkills[clampedActive]
                            ? `skill-option-${filteredSkills[clampedActive]!.id}`
                            : undefined
                        }
                        autoComplete="off"
                        onChange={(e) => {
                          setComposer(e.target.value);
                          setSkillDismissed(false);
                          setActiveSkillIndex(0);
                        }}
                        onKeyDown={(e) => {
                          if (suggestionOpen) {
                            if (e.key === "ArrowDown") {
                              e.preventDefault();
                              if (filteredSkills.length > 0)
                                setActiveSkillIndex(
                                  (i) => (i + 1) % filteredSkills.length,
                                );
                              return;
                            }
                            if (e.key === "ArrowUp") {
                              e.preventDefault();
                              if (filteredSkills.length > 0)
                                setActiveSkillIndex(
                                  (i) =>
                                    (i - 1 + filteredSkills.length) %
                                    filteredSkills.length,
                                );
                              return;
                            }
                            if (
                              (e.key === "Enter" || e.key === "Tab") &&
                              filteredSkills[clampedActive]
                            ) {
                              e.preventDefault();
                              acceptSkill(filteredSkills[clampedActive]!);
                              return;
                            }
                            if (e.key === "Escape") {
                              e.preventDefault();
                              setSkillDismissed(true);
                              return;
                            }
                          }
                          if (e.key === "Enter" && !e.shiftKey) {
                            e.preventDefault();
                            void handleSend();
                          }
                        }}
                        rows={2}
                        data-testid="composer-input"
                      />
                      {composerSkill?.planMode && (
                        <span className="skill-plan-note" data-testid="skill-plan-mode">
                          <Badge tone="blue">Plan mode</Badge> for this turn
                        </span>
                      )}
                      {isRunning ? (
                        <Button
                          variant="danger"
                          leftIcon={<Square size={14} />}
                          onClick={() => void stop(view.id)}
                          data-testid="stop-button"
                          data-primary-action="true"
                        >
                          Stop
                        </Button>
                      ) : (
                        <Button
                          variant="primary"
                          leftIcon={<Send size={15} />}
                          disabled={!composer.trim() || view.readOnly}
                          onClick={() => void handleSend()}
                          data-testid="send-button"
                          data-primary-action="true"
                        >
                          Send
                        </Button>
                      )}
                    </div>
                  </div>
                </>
              ) : (
                <EmptyState
                  icon={<Sparkles size={32} />}
                  title="Select or start a conversation"
                  body="Pick a conversation from the list, or start a new one."
                  action={
                    <Button
                      variant="primary"
                      leftIcon={<Plus size={15} />}
                      onClick={() => void handleNew()}
                      data-testid="empty-new-conversation"
                    >
                      New conversation
                    </Button>
                  }
                />
              )}
            </Card>
          </div>
        )}
      </div>

      <Modal
        open={privacyOpen}
        onClose={() => {
          setPrivacyOpen(false);
          setPendingSendText(null);
        }}
        title="Assistant privacy"
        width={520}
        footer={
          pendingSendText ? (
            <>
              <Button
                variant="secondary"
                onClick={() => {
                  setPrivacyOpen(false);
                  setPendingSendText(null);
                }}
                data-testid="privacy-cancel"
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                onClick={confirmPrivacy}
                data-testid="privacy-confirm"
              >
                I understand — continue
              </Button>
            </>
          ) : (
            <Button
              variant="primary"
              onClick={() => setPrivacyOpen(false)}
              data-testid="privacy-close"
            >
              Close
            </Button>
          )
        }
      >
        <div data-testid="privacy-notice">
          <p>
            When you send a message, the following is sent to the provider you selected
            for this conversation:
          </p>
          <ul>
            <li>your messages in this conversation;</li>
            <li>tool results you approve, such as command output and file contents;</li>
            <li>the names of the servers in scope for this conversation.</li>
          </ul>
          <p>
            Nothing is sent to the provider until you send a message. Commands and file
            reads always need your approval before they run.
          </p>
        </div>
      </Modal>

      <ProviderManager open={showProviders} onClose={() => setShowProviders(false)} />
    </Page>
  );
}

function enrichTool(tool: ToolView, live: LiveTurn | undefined): ToolView {
  if (!tool.requestId || !live) return tool;
  const call = live.tools[tool.requestId];
  if (!call) return tool;
  return { ...tool, ...toolViewFromCall(call) };
}
