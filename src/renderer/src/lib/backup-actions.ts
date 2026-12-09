import { api, toMeridianError } from "../api/client";
import { formatCount } from "./security";
import { useUiStore } from "../state/ui";

/**
 * What the plain (unencrypted) config export contains and leaves out,
 * in one plain sentence. Shown at every plain-export trigger point:
 * the confirmation in `runExportConfig` (Overview quick action,
 * Settings button, command palette) and the Settings backup section.
 */
export const PLAIN_EXPORT_SENTENCE =
  "This plain export includes server profiles, scripts, startup scripts, " +
  "container templates and custom metric commands exactly as written — so " +
  "anything secret typed into those fields is in the file — and it leaves " +
  "out passwords, keys, API keys and assistant conversations.";

/** Run a real backup export; confirm contents first, then toast the result. */
export async function runExportConfig(): Promise<void> {
  const ui = useUiStore.getState();
  const ok = await ui.requestConfirm({
    title: "Export plain configuration",
    message: PLAIN_EXPORT_SENTENCE,
    confirmLabel: "Export config",
  });
  if (!ok) return;
  try {
    const result = await api.exportConfig();
    if (result.canceled) {
      ui.pushToast({ kind: "info", title: "Export cancelled" });
      return;
    }
    ui.pushToast({
      kind: "success",
      title: "Config exported",
      message: result.path ?? "Saved",
    });
  } catch (error) {
    const err = toMeridianError(error);
    ui.pushToast({ kind: "error", title: "Export failed", message: err.message });
  }
}

/** Run a real backup import with confirmation; toast the result. */
export async function runImportConfig(mode: "merge" | "replace"): Promise<void> {
  const ui = useUiStore.getState();
  const ok = await ui.requestConfirm({
    title: mode === "replace" ? "Replace configuration" : "Import configuration",
    message:
      mode === "replace"
        ? "Import a backup file and replace all current collections? Secrets are not included."
        : "Import a backup file and merge it into your current configuration? Secrets are not included.",
    confirmLabel: mode === "replace" ? "Replace" : "Import",
    destructive: mode === "replace",
  });
  if (!ok) return;

  try {
    const result = await api.importConfig(mode);
    if (result.canceled) {
      ui.pushToast({ kind: "info", title: "Import cancelled" });
      return;
    }
    const imported = result.imported;
    const summary = imported
      ? `${formatCount(imported.servers, "server")}, ${formatCount(imported.groups, "group")}, ${formatCount(imported.keys, "key")}`
      : "Imported";
    ui.pushToast({ kind: "success", title: "Config imported", message: summary });
  } catch (error) {
    const err = toMeridianError(error);
    ui.pushToast({ kind: "error", title: "Import failed", message: err.message });
  }
}

/** Open the logs folder in the OS file manager. */
export async function runOpenLogFolder(): Promise<void> {
  const pushToast = useUiStore.getState().pushToast;
  try {
    await api.openLogFolder();
  } catch (error) {
    const err = toMeridianError(error);
    pushToast({
      kind: "error",
      title: "Couldn't open log folder",
      message: err.message,
    });
  }
}
