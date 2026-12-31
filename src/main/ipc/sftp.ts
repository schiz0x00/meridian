import { isTestMode } from "../paths";
import { dialog } from "electron";
import { delimiter } from "node:path";
import { z } from "zod";
import { IPC } from "../../shared/ipc";
import {
  sftpCancelTransferSchema,
  sftpChmodSchema,
  sftpClearRecentSchema,
  sftpCopySchema,
  sftpDownloadSchema,
  sftpHomeSchema,
  sftpListBookmarksSchema,
  sftpListRecentSchema,
  sftpListSchema,
  sftpMkdirSchema,
  sftpReadPreviewSchema,
  sftpReadTextSchema,
  sftpRecordRecentSchema,
  sftpRemoveBookmarkSchema,
  sftpRemoveSchema,
  sftpRenameSchema,
  sftpSaveBookmarkSchema,
  sftpStatSchema,
  sftpUploadPathsSchema,
  sftpUploadSchema,
  sftpWriteTextSchema,
  sftpWriteTextSudoSchema,
} from "../../shared/schemas";
import type { SftpService } from "../sftp/service";
import { getMainWindow } from "../window";
import { registerHandler, type IpcContext } from "./index";

const voidSchema = z.void();

/**
 * Test-mode dialog hook (no equivalent exists in shell.ts): when
 * MERIDIAN_TEST_MODE=1, MERIDIAN_TEST_DIALOG_OPEN (OS-delimiter-separated
 * paths) / MERIDIAN_TEST_DIALOG_SAVE (one path) stand in for native dialogs.
 * Honoured ONLY in test mode; returns null when inactive.
 */
function testDialogOpenPaths(): string[] | null {
  if (!isTestMode()) return null;
  const raw = process.env.MERIDIAN_TEST_DIALOG_OPEN;
  if (raw === undefined) return null;
  return raw.split(delimiter).filter((p) => p.length > 0);
}

function testDialogSavePath(): string | null {
  if (!isTestMode()) return null;
  const raw = process.env.MERIDIAN_TEST_DIALOG_SAVE;
  if (raw === undefined || raw.length === 0) return null;
  return raw;
}

export function registerSftpIpc(ctx: IpcContext, sftp: SftpService): void {
  const logger = ctx.logger;

  registerHandler(IPC.sftpHome, sftpHomeSchema, ({ serverId }) => sftp.home(serverId), {
    logger,
  });

  registerHandler(
    IPC.sftpList,
    sftpListSchema,
    ({ serverId, path }) => sftp.list(serverId, path),
    { logger },
  );

  registerHandler(
    IPC.sftpStat,
    sftpStatSchema,
    ({ serverId, path }) => sftp.stat(serverId, path),
    { logger },
  );

  registerHandler(
    IPC.sftpMkdir,
    sftpMkdirSchema,
    ({ serverId, path }) => sftp.mkdir(serverId, path),
    { logger },
  );

  registerHandler(
    IPC.sftpRename,
    sftpRenameSchema,
    ({ serverId, from, to }) => sftp.rename(serverId, from, to),
    { logger },
  );

  registerHandler(
    IPC.sftpRemove,
    sftpRemoveSchema,
    ({ serverId, path, recursive }) => sftp.remove(serverId, path, recursive),
    { logger },
  );

  registerHandler(
    IPC.sftpChmod,
    sftpChmodSchema,
    ({ serverId, path, mode }) => sftp.chmod(serverId, path, mode),
    { logger },
  );

  registerHandler(
    IPC.sftpReadText,
    sftpReadTextSchema,
    ({ serverId, path }) => sftp.readText(serverId, path),
    { logger },
  );

  registerHandler(
    IPC.sftpWriteText,
    sftpWriteTextSchema,
    ({ serverId, path, content, expectedModifiedAt, create }) =>
      sftp.writeText(serverId, path, content, {
        ...(expectedModifiedAt !== undefined ? { expectedModifiedAt } : {}),
        create,
      }),
    { logger },
  );

  registerHandler(
    IPC.sftpWriteTextSudo,
    sftpWriteTextSudoSchema,
    ({ serverId, path, content, expectedModifiedAt }) =>
      sftp.writeTextSudo(serverId, path, content, {
        ...(expectedModifiedAt !== undefined ? { expectedModifiedAt } : {}),
      }),
    { logger },
  );

  registerHandler(
    IPC.sftpUpload,
    sftpUploadSchema,
    async ({ serverId, remoteDir }) => {
      let localPaths = testDialogOpenPaths();
      if (localPaths === null) {
        const options = {
          title: "Upload files",
          properties: ["openFile", "multiSelections"] as (
            "openFile" | "multiSelections"
          )[],
        };
        const parent = getMainWindow();
        const result = parent
          ? await dialog.showOpenDialog(parent, options)
          : await dialog.showOpenDialog(options);
        if (result.canceled) return [];
        localPaths = result.filePaths;
      }
      return localPaths.map((localPath) =>
        sftp.enqueueUpload(serverId, localPath, remoteDir),
      );
    },
    { logger },
  );

  registerHandler(
    IPC.sftpUploadPaths,
    sftpUploadPathsSchema,
    ({ serverId, remoteDir, paths }) =>
      sftp.enqueueUploadPaths(serverId, remoteDir, paths),
    { logger },
  );

  registerHandler(
    IPC.sftpDownload,
    sftpDownloadSchema,
    async ({ serverId, remotePath }) => {
      let localPath = testDialogSavePath();
      if (localPath === null) {
        const options = {
          title: "Download file",
          defaultPath: remotePath.split("/").pop() ?? undefined,
        };
        const parent = getMainWindow();
        const result = parent
          ? await dialog.showSaveDialog(parent, options)
          : await dialog.showSaveDialog(options);
        if (result.canceled || !result.filePath) return null;
        localPath = result.filePath;
      }
      return sftp.enqueueDownload(serverId, remotePath, localPath);
    },
    { logger },
  );

  registerHandler(IPC.sftpTransfers, voidSchema, () => sftp.transfers(), { logger });

  registerHandler(
    IPC.sftpCancelTransfer,
    sftpCancelTransferSchema,
    ({ id }) => sftp.cancelTransfer(id),
    { logger },
  );

  registerHandler(
    IPC.sftpClearFinishedTransfers,
    voidSchema,
    () => sftp.clearFinishedTransfers(),
    { logger },
  );

  registerHandler(
    IPC.sftpReadPreview,
    sftpReadPreviewSchema,
    ({ serverId, path, offset, tail }) =>
      sftp.readPreview(serverId, path, {
        ...(offset !== undefined ? { offset } : {}),
        ...(tail !== undefined ? { tail } : {}),
      }),
    { logger },
  );
  registerHandler(
    IPC.sftpListBookmarks,
    sftpListBookmarksSchema,
    ({ serverId }) => sftp.listBookmarks(serverId),
    { logger },
  );
  registerHandler(
    IPC.sftpSaveBookmark,
    sftpSaveBookmarkSchema,
    (input) => sftp.saveBookmark(input),
    { logger },
  );
  registerHandler(
    IPC.sftpRemoveBookmark,
    sftpRemoveBookmarkSchema,
    ({ serverId, id }) => sftp.removeBookmark(serverId, id),
    { logger },
  );
  registerHandler(
    IPC.sftpListRecent,
    sftpListRecentSchema,
    ({ serverId }) => sftp.listRecent(serverId),
    { logger },
  );
  registerHandler(
    IPC.sftpRecordRecent,
    sftpRecordRecentSchema,
    (input) => sftp.recordRecent(input),
    { logger },
  );
  registerHandler(
    IPC.sftpClearRecent,
    sftpClearRecentSchema,
    ({ serverId }) => sftp.clearRecent(serverId),
    { logger },
  );
  registerHandler(IPC.sftpCopy, sftpCopySchema, (input) => sftp.enqueueCopy(input), {
    logger,
  });
}
