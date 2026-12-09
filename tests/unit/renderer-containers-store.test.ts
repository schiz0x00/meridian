import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContainerOverview, ContainerTemplate } from "../../src/shared/types";

const overviewMock = vi.fn();
const actionMock = vi.fn();
const statsMock = vi.fn();
const imagesMock = vi.fn();
const volumesMock = vi.fn();
const networksMock = vi.fn();
const systemMock = vi.fn();
const composeMock = vi.fn();
const logsMock = vi.fn();
const followMock = vi.fn();
const stopLogsMock = vi.fn();
const runMock = vi.fn();
const pullMock = vi.fn();
const removeImageMock = vi.fn();
const composeActionMock = vi.fn();
const listTemplatesMock = vi.fn();
const saveTemplateMock = vi.fn();
const deleteTemplateMock = vi.fn();
const deployTemplateMock = vi.fn();

vi.mock("../../src/renderer/src/api/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/renderer/src/api/client")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      containersOverview: (...a: unknown[]) => overviewMock(...a),
      containersAction: (...a: unknown[]) => actionMock(...a),
      containersStats: (...a: unknown[]) => statsMock(...a),
      containersImages: (...a: unknown[]) => imagesMock(...a),
      containersVolumes: (...a: unknown[]) => volumesMock(...a),
      containersNetworks: (...a: unknown[]) => networksMock(...a),
      containersSystem: (...a: unknown[]) => systemMock(...a),
      containersComposeProjects: (...a: unknown[]) => composeMock(...a),
      containersLogs: (...a: unknown[]) => logsMock(...a),
      containersFollowLogs: (...a: unknown[]) => followMock(...a),
      containersStopLogs: (...a: unknown[]) => stopLogsMock(...a),
      containersRun: (...a: unknown[]) => runMock(...a),
      containersPullImage: (...a: unknown[]) => pullMock(...a),
      containersRemoveImage: (...a: unknown[]) => removeImageMock(...a),
      containersComposeAction: (...a: unknown[]) => composeActionMock(...a),
      containersListTemplates: (...a: unknown[]) => listTemplatesMock(...a),
      containersSaveTemplate: (...a: unknown[]) => saveTemplateMock(...a),
      containersDeleteTemplate: (...a: unknown[]) => deleteTemplateMock(...a),
      containersDeployTemplate: (...a: unknown[]) => deployTemplateMock(...a),
    },
  };
});

import { useContainersStore } from "../../src/renderer/src/state/containers";

function overview(serverId = "s1"): ContainerOverview {
  return {
    runtime: "docker",
    available: true,
    version: "27.0.0",
    containers: [
      {
        id: "c1",
        name: "web",
        image: "busybox:1.36",
        state: "running",
        status: "Up",
        ports: [],
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };
  void serverId;
}

function template(id = "t1"): ContainerTemplate {
  return {
    id,
    name: "ticker",
    image: "busybox:1.36",
    command: "",
    ports: [],
    env: [],
    mounts: [],
    labels: [],
    serverIds: ["s1"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function reset(): void {
  useContainersStore.setState({
    overviewByServer: {},
    overviewLoadingByServer: {},
    overviewErrorByServer: {},
    overviewLoadedAtByServer: {},
    highlightedByServer: {},
    statsByServer: {},
    statsLoadingByServer: {},
    statsErrorByServer: {},
    statsLoadedAtByServer: {},
    imagesByServer: {},
    imagesLoadingByServer: {},
    imagesErrorByServer: {},
    imagesLoadedByServer: {},
    volumesByServer: {},
    volumesLoadingByServer: {},
    volumesErrorByServer: {},
    volumesLoadedByServer: {},
    networksByServer: {},
    networksLoadingByServer: {},
    networksErrorByServer: {},
    networksLoadedByServer: {},
    systemByServer: {},
    systemLoadingByServer: {},
    systemErrorByServer: {},
    systemLoadedByServer: {},
    composeByServer: {},
    composeLoadingByServer: {},
    composeErrorByServer: {},
    composeLoadedByServer: {},
    actionBusy: {},
    pullBusyByServer: {},
    pullOutputByServer: {},
    composeBusy: {},
    composeOutputByServer: {},
    snapshotLogsByKey: {},
    logStreams: {},
    templates: [],
    templatesLoaded: false,
    templatesLoading: false,
    templatesError: null,
  });
  for (const m of [
    overviewMock,
    actionMock,
    statsMock,
    imagesMock,
    volumesMock,
    networksMock,
    systemMock,
    composeMock,
    logsMock,
    followMock,
    stopLogsMock,
    runMock,
    pullMock,
    removeImageMock,
    composeActionMock,
    listTemplatesMock,
    saveTemplateMock,
    deleteTemplateMock,
    deployTemplateMock,
  ]) {
    m.mockReset();
  }
  overviewMock.mockResolvedValue(overview());
  actionMock.mockResolvedValue(undefined);
  statsMock.mockResolvedValue([]);
  logsMock.mockResolvedValue({ text: "line1\nline2\n", truncated: false });
  followMock.mockResolvedValue({ streamId: "stream-1" });
  stopLogsMock.mockResolvedValue(undefined);
  runMock.mockResolvedValue({ containerId: "new1" });
  listTemplatesMock.mockResolvedValue([]);
}

beforeEach(reset);

describe("containers store overview", () => {
  it("loads and stores an overview", async () => {
    const result = await useContainersStore
      .getState()
      .loadOverview("s1", { force: true });
    expect(result?.available).toBe(true);
    expect(useContainersStore.getState().overviewByServer.s1?.version).toBe("27.0.0");
    expect(useContainersStore.getState().overviewErrorByServer.s1).toBeUndefined();
  });

  it("records connection errors without an overview", async () => {
    overviewMock.mockRejectedValue(new Error("NETWORK: refused"));
    const result = await useContainersStore
      .getState()
      .loadOverview("s1", { force: true });
    expect(result).toBeNull();
    expect(useContainersStore.getState().overviewErrorByServer.s1).toContain("refused");
  });

  it("respects maxAgeMs throttling", async () => {
    await useContainersStore.getState().loadOverview("s1", { maxAgeMs: 60_000 });
    overviewMock.mockClear();
    await useContainersStore.getState().loadOverview("s1", { maxAgeMs: 60_000 });
    expect(overviewMock).not.toHaveBeenCalled();
    await useContainersStore.getState().loadOverview("s1", { force: true });
    expect(overviewMock).toHaveBeenCalledTimes(1);
  });

  it("stores unavailable overviews (not-installed etc.) without error", async () => {
    overviewMock.mockResolvedValue({
      runtime: "docker",
      available: false,
      unavailableReason: "not-installed",
      message: "docker: command not found",
      containers: [],
    });
    await useContainersStore.getState().loadOverview("s1", { force: true });
    const state = useContainersStore.getState();
    expect(state.overviewByServer.s1?.unavailableReason).toBe("not-installed");
    expect(state.overviewErrorByServer.s1).toBeUndefined();
  });
});

describe("containers store actions", () => {
  it("runAction sets busy, calls API, and refreshes overview", async () => {
    const ok = await useContainersStore.getState().runAction("s1", "c1", "web", "stop");
    expect(ok).toBe(true);
    expect(actionMock).toHaveBeenCalledWith("s1", "c1", "stop", undefined);
    expect(useContainersStore.getState().actionBusy["s1:c1"]).toBeUndefined();
    // overview reloaded (force) after the action
    expect(overviewMock).toHaveBeenCalled();
  });

  it("runAction failure clears busy and returns false", async () => {
    actionMock.mockRejectedValue(new Error("CONFLICT: already stopped"));
    const ok = await useContainersStore.getState().runAction("s1", "c1", "web", "stop");
    expect(ok).toBe(false);
    expect(useContainersStore.getState().actionBusy["s1:c1"]).toBeUndefined();
  });

  it("runContainer highlights the new container", async () => {
    const result = await useContainersStore.getState().runContainer("s1", {
      image: "busybox:1.36",
      ports: [],
      env: [],
      mounts: [],
      labels: [],
    });
    expect(result?.containerId).toBe("new1");
    expect(useContainersStore.getState().highlightedByServer.s1).toBe("new1");
  });

  it("highlight fades after ~3s and refresh repeats after 2s", async () => {
    statsMock.mockResolvedValue([]);
    vi.useFakeTimers();
    try {
      const result = await useContainersStore.getState().runContainer("s1", {
        image: "busybox:1.36",
        ports: [],
        env: [],
        mounts: [],
        labels: [],
      });
      expect(result?.containerId).toBe("new1");
      expect(useContainersStore.getState().highlightedByServer.s1).toBe("new1");
      overviewMock.mockClear();
      statsMock.mockClear();
      await vi.advanceTimersByTimeAsync(2000);
      // Second refresh (overview + stats) fired at 2 s.
      expect(overviewMock).toHaveBeenCalled();
      expect(statsMock).toHaveBeenCalled();
      expect(useContainersStore.getState().highlightedByServer.s1).toBe("new1");
      await vi.advanceTimersByTimeAsync(1500);
      expect(useContainersStore.getState().highlightedByServer.s1).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("runAction also schedules the delayed second refresh", async () => {
    statsMock.mockResolvedValue([]);
    vi.useFakeTimers();
    try {
      await useContainersStore.getState().runAction("s1", "c1", "web", "restart");
      overviewMock.mockClear();
      await vi.advanceTimersByTimeAsync(2000);
      expect(overviewMock).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("loadTab loads lazily once per tab", async () => {
    imagesMock.mockResolvedValue([
      {
        id: "sha256:abc",
        repository: "busybox",
        tag: "1.36",
        size: 10,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ]);
    await useContainersStore.getState().loadTab("s1", "images");
    await useContainersStore.getState().loadTab("s1", "images");
    expect(imagesMock).toHaveBeenCalledTimes(1);
    expect(useContainersStore.getState().imagesByServer.s1).toHaveLength(1);
    await useContainersStore.getState().loadTab("s1", "images", { force: true });
    expect(imagesMock).toHaveBeenCalledTimes(2);
  });

  it("pullImage stores output and reloads images", async () => {
    pullMock.mockResolvedValue({ output: "pulled" });
    imagesMock.mockResolvedValue([]);
    const out = await useContainersStore.getState().pullImage("s1", "busybox:1.36");
    expect(out).toBe("pulled");
    expect(useContainersStore.getState().pullOutputByServer.s1).toBe("pulled");
    expect(useContainersStore.getState().pullBusyByServer.s1).toBe(false);
  });
});

describe("containers store logs", () => {
  it("loadSnapshotLogs stores split lines", async () => {
    await useContainersStore.getState().loadSnapshotLogs("s1", "c1", { tail: 500 });
    const snap = useContainersStore.getState().snapshotLogsByKey["s1:c1"];
    expect(snap?.lines).toEqual(["line1", "line2"]);
    expect(snap?.loading).toBe(false);
  });

  it("follow: chunks append with partial lines, logEnd records reason", async () => {
    const streamId = await useContainersStore
      .getState()
      .startFollow("s1", "c1", { tail: 10 });
    expect(streamId).toBe("stream-1");
    const store = useContainersStore.getState();
    store.appendLogChunk("stream-1", "tick-0\ntick-");
    store.appendLogChunk("stream-1", "1\n");
    store.endLogStream("stream-1", "exited");
    const stream = useContainersStore.getState().logStreams["stream-1"];
    expect(stream?.lines).toEqual(["tick-0", "tick-1"]);
    expect(stream?.endedReason).toBe("exited");
    expect(stream?.serverId).toBe("s1");
  });

  it("log buffer is capped at 5000 lines", () => {
    const chunk = Array.from({ length: 6000 }, (_, i) => `line-${i}`).join("\n") + "\n";
    useContainersStore.getState().appendLogChunk("s-cap", chunk);
    const stream = useContainersStore.getState().logStreams["s-cap"];
    expect(stream?.lines).toHaveLength(5000);
    expect(stream?.lines[0]).toBe("line-1000");
  });

  it("stopFollow calls the API", async () => {
    await useContainersStore.getState().stopFollow("stream-1");
    expect(stopLogsMock).toHaveBeenCalledWith("stream-1");
  });

  it("clearStreamLogs empties lines but keeps metadata", async () => {
    await useContainersStore.getState().startFollow("s1", "c1");
    useContainersStore.getState().appendLogChunk("stream-1", "a\n");
    useContainersStore.getState().clearStreamLogs("stream-1");
    const stream = useContainersStore.getState().logStreams["stream-1"];
    expect(stream?.lines).toEqual([]);
    expect(stream?.containerId).toBe("c1");
  });
});

describe("containers store templates", () => {
  it("applyTemplates replaces from events", () => {
    useContainersStore.getState().applyTemplates([template()]);
    expect(useContainersStore.getState().templates).toHaveLength(1);
    expect(useContainersStore.getState().templatesLoaded).toBe(true);
  });

  it("loadTemplates fetches once", async () => {
    listTemplatesMock.mockResolvedValue([template()]);
    await useContainersStore.getState().loadTemplates();
    await useContainersStore.getState().loadTemplates();
    expect(listTemplatesMock).toHaveBeenCalledTimes(1);
    expect(useContainersStore.getState().templates).toHaveLength(1);
  });

  it("saveTemplate appends then updates", async () => {
    saveTemplateMock.mockResolvedValue(template("t9"));
    const saved = await useContainersStore.getState().saveTemplate({
      name: "ticker",
      image: "busybox:1.36",
      ports: [],
      env: [],
      mounts: [],
      labels: [],
      serverIds: ["s1"],
    });
    expect(saved?.id).toBe("t9");
    expect(useContainersStore.getState().templates).toHaveLength(1);

    saveTemplateMock.mockResolvedValue({ ...template("t9"), name: "renamed" });
    await useContainersStore.getState().saveTemplate(
      {
        name: "renamed",
        image: "busybox:1.36",
        ports: [],
        env: [],
        mounts: [],
        labels: [],
        serverIds: ["s1"],
      },
      "t9",
    );
    expect(useContainersStore.getState().templates[0]?.name).toBe("renamed");
  });

  it("deployTemplate returns per-server results", async () => {
    deployTemplateMock.mockResolvedValue([
      { serverId: "s1", ok: true, containerId: "c9" },
      {
        serverId: "s2",
        ok: false,
        error: { code: "UNSUPPORTED", message: "no docker" },
      },
    ]);
    const results = await useContainersStore
      .getState()
      .deployTemplate("t1", ["s1", "s2"]);
    expect(results).toHaveLength(2);
    expect(results?.[0]?.containerId).toBe("c9");
    expect(results?.[1]?.error?.message).toBe("no docker");
  });

  it("prune drops state for removed servers", async () => {
    await useContainersStore.getState().loadOverview("s1", { force: true });
    await useContainersStore.getState().loadOverview("gone", { force: true });
    useContainersStore.getState().prune(["s1"]);
    const state = useContainersStore.getState();
    expect(state.overviewByServer.s1).toBeTruthy();
    expect(state.overviewByServer.gone).toBeUndefined();
  });
});
