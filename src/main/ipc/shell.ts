import { dialog } from "electron";
import type { BrowserWindow, FileFilter } from "electron";
import { IPC } from "../../shared/ipc";
import { pickFileSchema, pickSaveFileSchema } from "../../shared/schemas";
import type { FilePurpose } from "../../shared/schemas";
import { getMainWindow } from "../window";
import { registerHandler, type IpcContext } from "./index";

function filtersForPurpose(purpose: FilePurpose): FileFilter[] {
  switch (purpose) {
    case "key":
      return [
        { name: "SSH keys", extensions: ["pem", "key", "pub", "ppk", "crt", "txt"] },
        { name: "All files", extensions: ["*"] },
      ];
    case "config":
      return [
        {
          name: "Configuration",
          extensions: ["json", "yaml", "yml", "toml", "ini", "conf", "cfg"],
        },
        { name: "All files", extensions: ["*"] },
      ];
    case "backup":
      return [
        { name: "Backup", extensions: ["json"] },
        { name: "All files", extensions: ["*"] },
      ];
    case "image":
      return [
        {
          name: "Images",
          extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg", "ico", "bmp"],
        },
        { name: "All files", extensions: ["*"] },
      ];
    case "script":
      return [
        {
          name: "Scripts",
          extensions: ["sh", "bash", "zsh", "ksh", "py", "pl", "rb", "js", "ts", "ps1"],
        },
        { name: "All files", extensions: ["*"] },
      ];
    case "any":
      return [{ name: "All files", extensions: ["*"] }];
  }
}

function parentWindow(): BrowserWindow | null {
  return getMainWindow();
}

export function registerShellIpc(ctx: IpcContext): void {
  const logger = ctx.logger;

  registerHandler(
    IPC.shellPickFile,
    pickFileSchema,
    async ({ purpose, multiple }) => {
      const properties: ("openFile" | "multiSelections")[] = multiple
        ? ["openFile", "multiSelections"]
        : ["openFile"];
      const options = {
        title: "Select file",
        properties,
        filters: filtersForPurpose(purpose),
      };
      const parent = parentWindow();
      const result = parent
        ? await dialog.showOpenDialog(parent, options)
        : await dialog.showOpenDialog(options);
      if (result.canceled) return [];
      return result.filePaths;
    },
    { logger },
  );

  registerHandler(
    IPC.shellPickSaveFile,
    pickSaveFileSchema,
    async ({ purpose, defaultName }) => {
      const options = {
        title: "Save file",
        defaultPath: defaultName,
        filters: filtersForPurpose(purpose),
      };
      const parent = parentWindow();
      const result = parent
        ? await dialog.showSaveDialog(parent, options)
        : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) return null;
      return result.filePath;
    },
    { logger },
  );
}
