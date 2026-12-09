import { useCallback, useEffect, useMemo, useState } from "react";
import { Download, Eye, RefreshCw } from "lucide-react";
import { formatBytes, formatDateTime } from "@shared/format";
import type { SftpEntry, SftpPreviewResult } from "@shared/types";
import { Button } from "../ui/Button";
import { Drawer } from "../ui/Drawer";
import { Skeleton } from "../ui/Skeleton";
import { api, toMeridianError } from "../../api/client";
import {
  baseName,
  formatModeOctal,
  formatPermissions,
  isLogPath,
} from "../../lib/files";
import { useFilesStore } from "../../state/files";
import { useUiStore } from "../../state/ui";

export function FilePreview({
  serverId,
  entry,
  onClose,
}: {
  serverId: string;
  entry: SftpEntry | null;
  onClose: () => void;
}) {
  const pushToast = useUiStore((s) => s.pushToast);
  const [result, setResult] = useState<SftpPreviewResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [wrap, setWrap] = useState(false);
  const [fit, setFit] = useState(true);
  const [imgSize, setImgSize] = useState<{ w: number; h: number } | null>(null);
  const [tailMode, setTailMode] = useState(false);

  const path = entry?.path ?? null;
  const isLog = path ? isLogPath(path) : false;
  // A result for a different path is stale: treat it as "still loading".
  const current = result && result.path === path ? result : null;

  const fetchPreview = useCallback(
    async (
      opts: { offset?: number; tail?: boolean } = {},
    ): Promise<SftpPreviewResult> => {
      if (!path) throw new Error("No file selected");
      return api.sftp.readPreview(serverId, path, {
        ...(opts.offset !== undefined ? { offset: opts.offset } : {}),
        ...(opts.tail !== undefined ? { tail: opts.tail } : {}),
      });
    },
    [path, serverId],
  );

  const applyResult = useCallback(
    (res: SftpPreviewResult, append: boolean): void => {
      if (append && res.kind === "text") {
        setResult((prev) =>
          prev && prev.kind === "text" && prev.path === res.path
            ? {
                ...res,
                offset: prev.offset,
                content: (prev.content ?? "") + (res.content ?? ""),
                consumedBytes: (prev.consumedBytes ?? 0) + (res.consumedBytes ?? 0),
              }
            : res,
        );
      } else {
        setResult(res);
      }
      if (path) {
        void useFilesStore
          .getState()
          .recordRecent({ serverId, path, kind: "file" })
          .catch(() => undefined);
      }
    },
    [path, serverId],
  );

  const load = useCallback(
    async (
      opts: { offset?: number; tail?: boolean; append?: boolean } = {},
    ): Promise<void> => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetchPreview(opts);
        applyResult(res, opts.append ?? false);
      } catch (e) {
        setError(toMeridianError(e).message);
      } finally {
        setLoading(false);
      }
    },
    [fetchPreview, applyResult],
  );

  useEffect(() => {
    if (!entry) return;
    let cancelled = false;
    void fetchPreview()
      .then((res) => {
        if (!cancelled) applyResult(res, false);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(toMeridianError(e).message);
      });
    return () => {
      cancelled = true;
    };
  }, [entry, fetchPreview, applyResult]);

  const blobUrl = useMemo(() => {
    if (!current || current.kind !== "image" || !current.data || !current.mimeType)
      return null;
    const bytes =
      current.data instanceof Uint8Array
        ? new Uint8Array(current.data)
        : new Uint8Array(current.data as unknown as ArrayLike<number>);
    return URL.createObjectURL(new Blob([bytes.buffer], { type: current.mimeType }));
  }, [current]);

  useEffect(() => {
    return () => {
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [blobUrl]);

  if (!entry) return null;
  const name = baseName(entry.path);
  const lines = current?.kind === "text" ? (current.content ?? "").split("\n") : [];

  return (
    <Drawer
      open
      onClose={onClose}
      title={<span data-testid="preview-title">{name}</span>}
      width={720}
      ariaLabel={`Preview ${name}`}
    >
      <div className="files-preview" data-testid="file-preview">
        <dl className="files-editor__meta">
          <div>
            <dt>Path</dt>
            <dd className="mono" title={entry.path}>
              {entry.path}
            </dd>
          </div>
          <div>
            <dt>Size</dt>
            <dd className="mono">{formatBytes(entry.size)}</dd>
          </div>
          <div>
            <dt>Mode</dt>
            <dd className="mono">
              {formatPermissions(entry.mode, entry.type)} ({formatModeOctal(entry.mode)}
              )
            </dd>
          </div>
          <div>
            <dt>Owner</dt>
            <dd className="mono">
              {entry.uid}:{entry.gid}
            </dd>
          </div>
          <div>
            <dt>Modified</dt>
            <dd>{formatDateTime(entry.modifiedAt)}</dd>
          </div>
          {entry.linkTarget ? (
            <div>
              <dt>Link target</dt>
              <dd className="mono">{entry.linkTarget}</dd>
            </div>
          ) : null}
        </dl>
        <div className="files-preview__toolbar">
          {isLog ? (
            <>
              <span className="muted small">Log file</span>
              <Button
                variant="secondary"
                size="sm"
                leftIcon={<Eye size={14} />}
                aria-pressed={!tailMode}
                onClick={() => {
                  setTailMode(false);
                  void load({});
                }}
                data-testid="preview-head"
              >
                Head
              </Button>
              <Button
                variant="secondary"
                size="sm"
                leftIcon={<Eye size={14} />}
                aria-pressed={tailMode}
                onClick={() => {
                  setTailMode(true);
                  void load({ tail: true });
                }}
                data-testid="preview-tail"
              >
                Tail
              </Button>
              <Button
                variant="ghost"
                size="sm"
                leftIcon={<RefreshCw size={14} />}
                disabled={!tailMode || loading}
                onClick={() => void load({ tail: true })}
                data-testid="preview-refresh"
              >
                Refresh
              </Button>
            </>
          ) : null}
          {current?.kind === "text" ? (
            <label className="files-preview__wrap">
              <input
                type="checkbox"
                checked={wrap}
                onChange={(e) => setWrap(e.target.checked)}
                data-testid="preview-wrap"
              />{" "}
              Wrap lines
            </label>
          ) : null}
          {current?.kind === "image" ? (
            <>
              <span className="muted small" data-testid="preview-dimensions">
                {imgSize ? `${imgSize.w} × ${imgSize.h}` : "…"}
              </span>
              <Button
                variant="secondary"
                size="sm"
                aria-pressed={fit}
                onClick={() => setFit(true)}
                data-testid="preview-fit"
              >
                Fit
              </Button>
              <Button
                variant="secondary"
                size="sm"
                aria-pressed={!fit}
                onClick={() => setFit(false)}
                data-testid="preview-actual"
              >
                Actual size
              </Button>
            </>
          ) : null}
          <Button
            variant="secondary"
            size="sm"
            leftIcon={<Download size={14} />}
            onClick={() =>
              void useFilesStore
                .getState()
                .downloadFile(serverId, entry.path)
                .catch((e: unknown) =>
                  pushToast({
                    kind: "error",
                    title: "Couldn't download",
                    message: toMeridianError(e).message,
                  }),
                )
            }
            data-testid="preview-download"
          >
            Download
          </Button>
          {current?.kind === "metadata" ? (
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                onClose();
                void useFilesStore
                  .getState()
                  .openFile(serverId, entry.path)
                  .catch((e: unknown) =>
                    pushToast({
                      kind: "error",
                      title: "Couldn't open in editor",
                      message: toMeridianError(e).message,
                    }),
                  );
              }}
              data-testid="preview-open-editor"
            >
              Open in editor
            </Button>
          ) : null}
        </div>
        {loading && !current ? (
          <div data-testid="preview-loading">
            <Skeleton lines={6} />
          </div>
        ) : null}
        {error ? (
          <p className="files-editor__error" role="alert" data-testid="preview-error">
            {error}
          </p>
        ) : null}
        {current && current.kind === "image" && blobUrl ? (
          <div className="files-preview__image-wrap">
            <img
              src={blobUrl}
              alt={name}
              data-testid="preview-image"
              className={
                fit ? "files-preview__image--fit" : "files-preview__image--actual"
              }
              onLoad={(e) =>
                setImgSize({
                  w: e.currentTarget.naturalWidth,
                  h: e.currentTarget.naturalHeight,
                })
              }
            />
          </div>
        ) : null}
        {current && current.kind === "text" ? (
          <div
            className={`files-preview__text${wrap ? " files-preview__text--wrap" : ""}`}
            data-testid="preview-text"
            tabIndex={0}
            aria-label={`Text preview of ${name}`}
          >
            <table className="files-preview__lines">
              <tbody>
                {lines.map((line, i) => (
                  <tr key={i}>
                    {!(current.isTail && (current.offset ?? 0) > 0) ? (
                      <td className="files-preview__lineno">{i + 1}</td>
                    ) : null}
                    <td className="files-preview__line">{line || " "}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {current && current.kind === "metadata" ? (
          <div data-testid="preview-metadata">
            <p className="muted">
              {current.reason ?? "No preview available for this file type."}
            </p>
            <p className="muted small">
              Download the file or try opening it in the editor if it is text.
            </p>
          </div>
        ) : null}
        {current?.kind === "text" && current.hasMore ? (
          <Button
            variant="secondary"
            size="sm"
            loading={loading}
            onClick={() =>
              void load({
                offset:
                  (current.offset ?? 0) +
                  (current.consumedBytes ??
                    new TextEncoder().encode(current.content ?? "").length),
                append: true,
              })
            }
            data-testid="preview-load-more"
          >
            Load more
          </Button>
        ) : null}
      </div>
    </Drawer>
  );
}
