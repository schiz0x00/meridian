import type { MeridianEvent, ToastPayload } from "@shared/ipc";
import { api } from "../api/client";
import { severityRank } from "../lib/alerts";
import { applyDocumentSettings } from "../lib/theme";
import { applyWindowFullscreen } from "../lib/window-chrome";
import { useAlertsStore } from "./alerts";
import { useAppStore } from "./app";
import { useMetricsStore } from "./metrics";
import { useFilesStore } from "./files";
import { useScriptsStore } from "./scripts";
import { useContainersStore } from "./containers";
import { useDiscoveryStore } from "./discovery";
import { useTunnelsStore } from "./tunnels";
import { useLockStore } from "./lock";
import { useSecretsStore } from "./secrets";
import { useAuditStore } from "./audit";
import { useAssistantStore } from "./assistant";
import { useAuthStore } from "./auth";
import { useUiStore } from "./ui";

function toastKind(kind: ToastPayload["kind"]): ToastPayload["kind"] {
  return kind;
}

type AlertToastKind = "info" | "warning" | "error";

/** Toast style per alert severity: critical → error, warning → warning, info → info. */
function severityToastKind(severity: string): AlertToastKind {
  switch (severity) {
    case "critical":
      return "error";
    case "warning":
      return "warning";
    default:
      return "info";
  }
}

/** Above this many simultaneous new alerts, show one summary toast instead. */
const ALERT_TOAST_BURST_LIMIT = 3;

/**
 * Subscribe once to the main-process event stream.
 *
 * - settings:changed -> update app store + document theme
 * - toast -> push a toast
 * - monitoring:state -> update monitoring store
 * - servers/groups/keys/hostkeys:changed -> replace the matching array
 *   in the bootstrap snapshot so every page updates live.
 *
 * Returns a cleanup that unsubscribes.
 */
export function subscribeEvents(): () => void {
  const off = api.onEvent((event: MeridianEvent) => {
    switch (event.type) {
      case "settings:changed": {
        useAppStore.getState().applySettings(event.settings);
        applyDocumentSettings(event.settings);
        break;
      }
      case "toast": {
        const toast = event.toast;
        useUiStore.getState().pushToast({
          kind: toastKind(toast.kind),
          title: toast.title,
          message: toast.message,
          durationMs: toast.durationMs,
        });
        break;
      }
      case "auth:prompt": {
        const { type: _type, ...request } = event;
        useAuthStore.getState().enqueue(request);
        break;
      }
      case "auth:done": {
        useAuthStore.getState().resolve(event.requestId);
        break;
      }
      case "lock:state": {
        useLockStore.getState().applyStatus(event.status);
        break;
      }
      case "secrets:state": {
        // T12a: apply the secret-store status; once unlocked, re-read
        // bootstrap so startup secret reads (metrics, providers, tray)
        // that failed locked now resolve.
        useSecretsStore.getState().applyStatus(event.status);
        if (!event.status.locked) {
          void useAppStore.getState().refresh();
        }
        break;
      }
      case "window:state": {
        applyWindowFullscreen(event.fullscreen);
        break;
      }
      case "menu:action": {
        // T10d M3/M4: native-menu actions and notification clicks reach the
        // renderer as enumerated ids; handle them with existing navigation.
        const ui = useUiStore.getState();
        switch (event.action) {
          case "new-terminal":
            ui.navigate({ name: "terminal" });
            break;
          case "command-palette":
            ui.openPalette();
            break;
          case "settings":
            ui.navigate({ name: "settings" });
            break;
          case "lock-now":
            void useLockStore
              .getState()
              .lockNow()
              .catch(() => undefined);
            break;
          case "reload":
            window.location.reload();
            break;
          case "devtools":
            // Toggled natively in the main process.
            break;
          case "open-alert":
            ui.navigate({ name: "alerts" });
            break;
          case "open-batch":
            ui.navigate({ name: "scripts" });
            break;
        }
        break;
      }
      case "audit:appended": {
        useAuditStore.getState().prepend(event.entry);
        break;
      }
      case "monitoring:state": {
        useUiStore.getState().setMonitoring(event.state);
        useMetricsStore.getState().applyMonitoring(event.state);
        break;
      }
      case "metrics:update": {
        useMetricsStore.getState().applyUpdate(event.runtime, event.point);
        break;
      }
      case "servers:changed": {
        useAppStore.getState().applyServers(event.servers);
        const ids = event.servers.map((s) => s.id);
        useMetricsStore.getState().prune(ids);
        useContainersStore.getState().prune(ids);
        void useMetricsStore.getState().loadSnapshot(ids);
        break;
      }
      case "containers:log": {
        useContainersStore.getState().appendLogChunk(event.streamId, event.chunk);
        break;
      }
      case "containers:logEnd": {
        useContainersStore
          .getState()
          .endLogStream(event.streamId, event.reason, event.message);
        break;
      }
      case "containers:templates": {
        useContainersStore.getState().applyTemplates(event.templates);
        break;
      }
      case "groups:changed": {
        useAppStore.getState().applyGroups(event.groups);
        break;
      }
      case "keys:changed": {
        useAppStore.getState().applyKeys(event.keys);
        break;
      }
      case "hostkeys:changed": {
        useAppStore.getState().applyKnownHosts(event.knownHosts);
        break;
      }
      case "proxies:changed": {
        useAppStore.getState().applyProxies(event.proxies);
        break;
      }
      case "sftp:transfer": {
        useFilesStore.getState().applyTransfer(event.transfer);
        break;
      }
      case "assistant:providers": {
        useAssistantStore.getState().applyProviders(event.providers);
        break;
      }
      case "assistant:skills": {
        useAssistantStore.getState().applySkills(event.skills);
        break;
      }
      case "assistant:conversations": {
        useAssistantStore.getState().applyConversations(event.conversations);
        break;
      }
      case "assistant:delta": {
        useAssistantStore
          .getState()
          .applyDelta(event.conversationId, event.turnId, event.kind, event.text);
        break;
      }
      case "assistant:tool": {
        useAssistantStore
          .getState()
          .applyTool(event.conversationId, event.turnId, event.call);
        break;
      }
      case "assistant:turn": {
        useAssistantStore
          .getState()
          .applyTurn(
            event.conversationId,
            event.turnId,
            event.status,
            event.error,
            event.usage,
          );
        break;
      }
      case "assistant:conversation": {
        useAssistantStore.getState().applyConversationView(event.conversation);
        break;
      }
      case "alerts:rules": {
        useAlertsStore.getState().applyRules(event.rules);
        useAppStore.getState().applyAlertRules(event.rules);
        break;
      }
      case "scripts:snippets": {
        useScriptsStore.getState().applySnippets(event.snippets);
        break;
      }
      case "scripts:batch": {
        useScriptsStore.getState().applyBatch(event.batch);
        break;
      }
      case "scripts:output": {
        useScriptsStore
          .getState()
          .applyOutputChunk(event.runId, event.batchId, event.chunk);
        break;
      }
      case "tunnels:changed": {
        useTunnelsStore.getState().applyChanged(event.tunnels);
        break;
      }
      case "discovery:progress": {
        useDiscoveryStore
          .getState()
          .applyProgress(event.scanId, event.scanned, event.total, event.found);
        break;
      }
      case "discovery:done": {
        useDiscoveryStore
          .getState()
          .applyDone(event.scanId, event.found, event.cancelled);
        break;
      }
      case "alerts:changed": {
        const fresh = useAlertsStore
          .getState()
          .applyAlertsChanged(event.alerts, event.activeCount);
        if (fresh.length > ALERT_TOAST_BURST_LIMIT) {
          // Burst: one summary toast styled by the worst severity in it.
          const worst = fresh.reduce((a, b) =>
            severityRank(b.severity) > severityRank(a.severity) ? b : a,
          );
          useUiStore.getState().pushToast({
            kind: severityToastKind(worst.severity),
            title: `${fresh.length} alerts fired`,
            message: worst.message,
          });
          break;
        }
        for (const alert of fresh) {
          useUiStore.getState().pushToast({
            kind: severityToastKind(alert.severity),
            title: "Alert fired",
            message: alert.message,
          });
        }
        break;
      }
    }
  });
  return off;
}
