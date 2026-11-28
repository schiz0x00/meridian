import type { MeridianEvent, ToastPayload } from "@shared/ipc";
import { api } from "../api/client";
import { applyDocumentSettings } from "../lib/theme";
import { useAppStore } from "./app";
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
        break;
      }
    }
  });
  return off;
}
