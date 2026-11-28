import { History, Send, Settings as SettingsIcon, Sparkles } from "lucide-react";
import { Page } from "../components/shell/Page";
import { PageHeader } from "../components/ui/PageHeader";
import { SectionHeader } from "../components/ui/SectionHeader";
import { Card } from "../components/ui/Card";
import { Button } from "../components/ui/Button";
import { EmptyState } from "../components/ui/EmptyState";
import { Textarea } from "../components/ui/Textarea";
import { Tooltip } from "../components/ui/Tooltip";
import { useAppStore } from "../state/app";
import { useUiStore } from "../state/ui";

export function Assistant() {
  const snapshot = useAppStore((s) => s.snapshot);
  const navigate = useUiStore((s) => s.navigate);
  const providers = snapshot?.assistant.providers ?? [];
  const conversationCount = snapshot?.assistant.conversationCount ?? 0;
  const hasProvider = providers.some((p) => p.enabled && p.hasApiKey);

  return (
    <Page transitionKey="assistant">
      <PageHeader
        eyebrow="Tools"
        title="Assistant"
        subtitle="AI assistant. No provider configured."
      />
      <div className="page__body">
        <div className="assistant-layout">
          <Card className="assistant-conversations">
            <SectionHeader eyebrow="Conversations" title={`${conversationCount}`} />
            <EmptyState
              compact
              icon={<History size={22} />}
              title="No conversations"
              body="Start a chat once a provider is configured."
            />
          </Card>

          <Card className="assistant-chat">
            <div className="assistant-chat__thread">
              {providers.length === 0 ? (
                <EmptyState
                  icon={<Sparkles size={32} />}
                  title="No provider configured"
                  body="Add an AI provider in Settings to enable the assistant. No messages are sent anywhere until you do."
                  action={
                    <Button
                      variant="primary"
                      leftIcon={<SettingsIcon size={15} />}
                      onClick={() => navigate({ name: "settings", section: "about" })}
                    >
                      Open Settings
                    </Button>
                  }
                />
              ) : (
                <EmptyState
                  icon={<Sparkles size={32} />}
                  title="No messages yet"
                  body="Ask the assistant a question."
                />
              )}
            </div>
            <div className="assistant-composer">
              <Textarea
                placeholder={
                  hasProvider ? "Message…" : "Configure a provider to start chatting"
                }
                disabled
                aria-label="Message"
                rows={2}
              />
              <Tooltip
                content={
                  hasProvider
                    ? "Assistant is wired in the next slice"
                    : "Configure a provider in Settings first"
                }
                side="top"
              >
                <span>
                  <Button variant="primary" disabled leftIcon={<Send size={15} />}>
                    Send
                  </Button>
                </span>
              </Tooltip>
            </div>
          </Card>
        </div>
      </div>
    </Page>
  );
}
