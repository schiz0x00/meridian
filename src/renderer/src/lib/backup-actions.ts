import { api, toMeridianError } from "../api/client";
import { formatCount } from "./security";
import { useUiStore } from "../state/ui";

/** Run a real backup export; toast the result. */
export async function runExportConfig(): Promise<void> {
  const pushToast = useUiStore.getState().pushToast;
  try {
    const result = await api.exportConfig();
    if (result.canceled) {
      pushToast({ kind: "info", title: "Export cancelled" });
      return;
    }
    pushToast({
      kind: "success",
      title: "Config exported",
      message: result.path ?? "Saved",
    });
  } catch (error) {
    const err = toMeridianError(error);
    pushToast({ kind: "error", title: "Export failed", message: err.message });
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
