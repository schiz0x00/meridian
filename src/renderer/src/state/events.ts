import type { MeridianEvent, ToastPayload } from "@shared/ipc";
import { api } from "../api/client";
import { applyDocumentSettings } from "../lib/theme";
import { useAppStore } from "./app";
import { useMetricsStore } from "./metrics";
import { useFilesStore } from "./files";
import { useUiStore } from "./ui";

function toastKind(kind: ToastPayload["kind"]): ToastPayload["kind"] {
  return kind;
}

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
        void useMetricsStore.getState().loadSnapshot(ids);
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
      case "sftp:transfer": {
        useFilesStore.getState().applyTransfer(event.transfer);
        break;
      }
    }
  });
  return off;
}
