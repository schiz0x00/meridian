import { create } from "zustand";
import type {
  ComposeProject,
  ContainerAction,
  ContainerOverview,
  ContainerRunSpec,
  ContainerStats,
  ContainerTemplate,
  DockerImage,
  DockerNetwork,
  DockerSystemInfo,
  DockerVolume,
  TemplateDeployResult,
} from "@shared/types";
import type { ContainerTemplateInput } from "@shared/schemas";
import { api, toMeridianError } from "../api/client";
import {
  appendToLogBuffer,
  emptyLogBuffer,
  logTextToBuffer,
  MAX_LOG_LINES,
  type LogBuffer,
} from "../lib/containers";
import { useUiStore } from "./ui";

export interface LogSnapshotState extends LogBuffer {
  loading: boolean;
  error: string | null;
  truncated: boolean;
  tail: number;
  timestamps: boolean;
}

export interface LogStreamState extends LogBuffer {
  streamId: string;
  serverId: string | null;
  containerId: string | null;
  endedReason: "stopped" | "exited" | "error" | null;
  endMessage?: string;
}

export type LazyKey = "images" | "volumes" | "networks" | "system" | "compose";

interface ContainersState {
  /* overview */
  overviewByServer: Record<string, ContainerOverview>;
  overviewLoadingByServer: Record<string, boolean>;
  overviewErrorByServer: Record<string, string>;
  overviewLoadedAtByServer: Record<string, number>;
  highlightedByServer: Record<string, string | null>;
  /* stats */
  statsByServer: Record<string, ContainerStats[]>;
  statsLoadingByServer: Record<string, boolean>;
  statsErrorByServer: Record<string, string>;
  statsLoadedAtByServer: Record<string, number>;
  /* lazy tabs */
  imagesByServer: Record<string, DockerImage[]>;
  imagesLoadingByServer: Record<string, boolean>;
  imagesErrorByServer: Record<string, string>;
  imagesLoadedByServer: Record<string, boolean>;
  volumesByServer: Record<string, DockerVolume[]>;
  volumesLoadingByServer: Record<string, boolean>;
  volumesErrorByServer: Record<string, string>;
  volumesLoadedByServer: Record<string, boolean>;
  networksByServer: Record<string, DockerNetwork[]>;
  networksLoadingByServer: Record<string, boolean>;
  networksErrorByServer: Record<string, string>;
  networksLoadedByServer: Record<string, boolean>;
  systemByServer: Record<string, DockerSystemInfo>;
  systemLoadingByServer: Record<string, boolean>;
  systemErrorByServer: Record<string, string>;
  systemLoadedByServer: Record<string, boolean>;
  composeByServer: Record<string, ComposeProject[]>;
  composeLoadingByServer: Record<string, boolean>;
  composeErrorByServer: Record<string, string>;
  composeLoadedByServer: Record<string, boolean>;
  /* actions */
  /** `${serverId}:${containerId}` -> action in flight */
  actionBusy: Record<string, ContainerAction>;
  pullBusyByServer: Record<string, boolean>;
  pullOutputByServer: Record<string, string>;
  composeBusy: Record<string, string>;
  composeOutputByServer: Record<string, string>;
  /* logs */
  snapshotLogsByKey: Record<string, LogSnapshotState>;
  logStreams: Record<string, LogStreamState>;
  /* templates */
  templates: ContainerTemplate[];
  templatesLoaded: boolean;
  templatesLoading: boolean;
  templatesError: string | null;

  loadOverview: (
    serverId: string,
    options?: { force?: boolean; maxAgeMs?: number },
  ) => Promise<ContainerOverview | null>;
  loadStats: (
    serverId: string,
    options?: { force?: boolean },
  ) => Promise<ContainerStats[]>;
  loadTab: (
    serverId: string,
    tab: LazyKey,
    options?: { force?: boolean },
  ) => Promise<void>;
  runAction: (
    serverId: string,
    containerId: string,
    containerName: string,
    action: ContainerAction,
    options?: { force?: boolean; removeVolumes?: boolean },
  ) => Promise<boolean>;
  runContainer: (
    serverId: string,
    spec: ContainerRunSpec,
  ) => Promise<{ containerId: string } | null>;
  /** Refresh overview + stats now, and once more after 2 s (status settles). */
  refreshAfterAction: (serverId: string) => Promise<void>;
  pullImage: (serverId: string, reference: string) => Promise<string | null>;
  removeImage: (serverId: string, imageId: string, force?: boolean) => Promise<boolean>;
  composeAction: (
    serverId: string,
    project: string,
    action: "up" | "down" | "restart" | "stop",
  ) => Promise<string | null>;
  loadSnapshotLogs: (
    serverId: string,
    containerId: string,
    options?: { tail?: number; timestamps?: boolean },
  ) => Promise<void>;
  startFollow: (
    serverId: string,
    containerId: string,
    options?: { tail?: number; timestamps?: boolean },
  ) => Promise<string | null>;
  stopFollow: (streamId: string) => Promise<void>;
  appendLogChunk: (streamId: string, chunk: string) => void;
  endLogStream: (
    streamId: string,
    reason: "stopped" | "exited" | "error",
    message?: string,
  ) => void;
  clearSnapshotLogs: (serverId: string, containerId: string) => void;
  clearStreamLogs: (streamId: string) => void;
  loadTemplates: (options?: { force?: boolean }) => Promise<void>;
  applyTemplates: (templates: ContainerTemplate[]) => void;
  saveTemplate: (
    input: ContainerTemplateInput,
    id?: string,
  ) => Promise<ContainerTemplate | null>;
  deleteTemplate: (id: string) => Promise<boolean>;
  deployTemplate: (
    id: string,
    serverIds: string[],
  ) => Promise<TemplateDeployResult[] | null>;
  prune: (validIds: string[]) => void;
}

export function snapshotLogKey(serverId: string, containerId: string): string {
  return `${serverId}:${containerId}`;
}

export function actionBusyKey(serverId: string, containerId: string): string {
  return snapshotLogKey(serverId, containerId);
}

/* In-flight de-duplication (not reactive state). */
const overviewInflight = new Map<string, Promise<ContainerOverview | null>>();
const statsInflight = new Map<string, Promise<ContainerStats[]>>();

function toastError(title: string, error: unknown): void {
  useUiStore.getState().pushToast({
    kind: "error",
    title,
    message: toMeridianError(error).message,
  });
}

export const useContainersStore = create<ContainersState>((set, get) => ({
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

  async loadOverview(serverId, options) {
    const state = get();
    const maxAge = options?.maxAgeMs ?? 0;
    if (!options?.force && maxAge > 0) {
      const loadedAt = state.overviewLoadedAtByServer[serverId];
      if (
        loadedAt !== undefined &&
        Date.now() - loadedAt < maxAge &&
        state.overviewByServer[serverId]
      ) {
        return state.overviewByServer[serverId]!;
      }
    }
    const inflight = overviewInflight.get(serverId);
    if (inflight && !options?.force) return inflight;

    const promise = (async (): Promise<ContainerOverview | null> => {
      set((s) => ({
        overviewLoadingByServer: { ...s.overviewLoadingByServer, [serverId]: true },
      }));
      try {
        const overview = await api.containersOverview(serverId);
        set((s) => {
          const errors = { ...s.overviewErrorByServer };
          delete errors[serverId];
          return {
            overviewByServer: { ...s.overviewByServer, [serverId]: overview },
            overviewLoadingByServer: {
              ...s.overviewLoadingByServer,
              [serverId]: false,
            },
            overviewLoadedAtByServer: {
              ...s.overviewLoadedAtByServer,
              [serverId]: Date.now(),
            },
            overviewErrorByServer: errors,
          };
        });
        return overview;
      } catch (error) {
        const err = toMeridianError(error);
        set((s) => ({
          overviewLoadingByServer: { ...s.overviewLoadingByServer, [serverId]: false },
          overviewErrorByServer: {
            ...s.overviewErrorByServer,
            [serverId]: err.message,
          },
          overviewLoadedAtByServer: {
            ...s.overviewLoadedAtByServer,
            [serverId]: Date.now(),
          },
        }));
        return null;
      } finally {
        overviewInflight.delete(serverId);
      }
    })();
    overviewInflight.set(serverId, promise);
    return promise;
  },

  async loadStats(serverId, options) {
    const inflight = statsInflight.get(serverId);
    if (inflight && !options?.force) return inflight;
    const promise = (async (): Promise<ContainerStats[]> => {
      set((s) => ({
        statsLoadingByServer: { ...s.statsLoadingByServer, [serverId]: true },
      }));
      try {
        const stats = await api.containersStats(serverId);
        set((s) => {
          const errors = { ...s.statsErrorByServer };
          delete errors[serverId];
          return {
            statsByServer: { ...s.statsByServer, [serverId]: stats },
            statsLoadingByServer: { ...s.statsLoadingByServer, [serverId]: false },
            statsLoadedAtByServer: {
              ...s.statsLoadedAtByServer,
              [serverId]: Date.now(),
            },
            statsErrorByServer: errors,
          };
        });
        return stats;
      } catch (error) {
        set((s) => ({
          statsLoadingByServer: { ...s.statsLoadingByServer, [serverId]: false },
          statsErrorByServer: {
            ...s.statsErrorByServer,
            [serverId]: toMeridianError(error).message,
          },
        }));
        return get().statsByServer[serverId] ?? [];
      } finally {
        statsInflight.delete(serverId);
      }
    })();
    statsInflight.set(serverId, promise);
    return promise;
  },

  async loadTab(serverId, tab, options) {
    const loaded =
      tab === "images"
        ? get().imagesLoadedByServer[serverId]
        : tab === "volumes"
          ? get().volumesLoadedByServer[serverId]
          : tab === "networks"
            ? get().networksLoadedByServer[serverId]
            : tab === "system"
              ? get().systemLoadedByServer[serverId]
              : get().composeLoadedByServer[serverId];
    if (loaded && !options?.force) return;
    const loadingKey = `${tab}LoadingByServer` as const;
    const errorKey = `${tab}ErrorByServer` as const;
    set(
      (s) =>
        ({
          [loadingKey]: { ...s[loadingKey], [serverId]: true },
        }) as Partial<ContainersState>,
    );
    try {
      if (tab === "images") {
        const data = await api.containersImages(serverId);
        set((s) => {
          const errors = { ...s.imagesErrorByServer };
          delete errors[serverId];
          return {
            imagesByServer: { ...s.imagesByServer, [serverId]: data },
            imagesLoadingByServer: { ...s.imagesLoadingByServer, [serverId]: false },
            imagesLoadedByServer: { ...s.imagesLoadedByServer, [serverId]: true },
            imagesErrorByServer: errors,
          };
        });
      } else if (tab === "volumes") {
        const data = await api.containersVolumes(serverId);
        set((s) => {
          const errors = { ...s.volumesErrorByServer };
          delete errors[serverId];
          return {
            volumesByServer: { ...s.volumesByServer, [serverId]: data },
            volumesLoadingByServer: { ...s.volumesLoadingByServer, [serverId]: false },
            volumesLoadedByServer: { ...s.volumesLoadedByServer, [serverId]: true },
            volumesErrorByServer: errors,
          };
        });
      } else if (tab === "networks") {
        const data = await api.containersNetworks(serverId);
        set((s) => {
          const errors = { ...s.networksErrorByServer };
          delete errors[serverId];
          return {
            networksByServer: { ...s.networksByServer, [serverId]: data },
            networksLoadingByServer: {
              ...s.networksLoadingByServer,
              [serverId]: false,
            },
            networksLoadedByServer: { ...s.networksLoadedByServer, [serverId]: true },
            networksErrorByServer: errors,
          };
        });
      } else if (tab === "system") {
        const data = await api.containersSystem(serverId);
        set((s) => {
          const errors = { ...s.systemErrorByServer };
          delete errors[serverId];
          return {
            systemByServer: { ...s.systemByServer, [serverId]: data },
            systemLoadingByServer: { ...s.systemLoadingByServer, [serverId]: false },
            systemLoadedByServer: { ...s.systemLoadedByServer, [serverId]: true },
            systemErrorByServer: errors,
          };
        });
      } else {
        const data = await api.containersComposeProjects(serverId);
        set((s) => {
          const errors = { ...s.composeErrorByServer };
          delete errors[serverId];
          return {
            composeByServer: { ...s.composeByServer, [serverId]: data },
            composeLoadingByServer: { ...s.composeLoadingByServer, [serverId]: false },
            composeLoadedByServer: { ...s.composeLoadedByServer, [serverId]: true },
            composeErrorByServer: errors,
          };
        });
      }
    } catch (error) {
      const message = toMeridianError(error).message;
      set(
        (s) =>
          ({
            [loadingKey]: { ...s[loadingKey], [serverId]: false },
            [errorKey]: { ...s[errorKey], [serverId]: message },
          }) as Partial<ContainersState>,
      );
    }
  },

  async refreshAfterAction(serverId) {
    await get().loadOverview(serverId, { force: true });
    void get().loadStats(serverId, { force: true });
    /* Docker status text ("Up …") and stats settle a moment later. */
    globalThis.setTimeout(() => {
      if (get().overviewByServer[serverId]) {
        void get().loadOverview(serverId, { force: true });
        void get().loadStats(serverId, { force: true });
      }
    }, 2000);
  },

  async runAction(serverId, containerId, containerName, action, options) {
    const key = actionBusyKey(serverId, containerId);
    set((s) => ({ actionBusy: { ...s.actionBusy, [key]: action } }));
    try {
      await api.containersAction(serverId, containerId, action, options);
      await get().refreshAfterAction(serverId);
      return true;
    } catch (error) {
      toastError(`Couldn't ${action} container ${containerName}`, error);
      return false;
    } finally {
      set((s) => {
        const next = { ...s.actionBusy };
        delete next[key];
        return { actionBusy: next };
      });
    }
  },

  async runContainer(serverId, spec) {
    try {
      const result = await api.containersRun(serverId, spec);
      set((s) => ({
        highlightedByServer: {
          ...s.highlightedByServer,
          [serverId]: result.containerId,
        },
      }));
      /* Fade the highlight after ~3 s. */
      globalThis.setTimeout(() => {
        set((s) => {
          if (s.highlightedByServer[serverId] !== result.containerId) return s;
          const next = { ...s.highlightedByServer };
          delete next[serverId];
          return { highlightedByServer: next };
        });
      }, 3000);
      await get().refreshAfterAction(serverId);
      useUiStore.getState().pushToast({
        kind: "success",
        title: "Container started",
        message: spec.name ?? result.containerId,
      });
      return result;
    } catch (error) {
      toastError("Couldn't run container", error);
      return null;
    }
  },

  async pullImage(serverId, reference) {
    set((s) => ({
      pullBusyByServer: { ...s.pullBusyByServer, [serverId]: true },
      pullOutputByServer: { ...s.pullOutputByServer, [serverId]: "" },
    }));
    try {
      const { output } = await api.containersPullImage(serverId, reference);
      set((s) => ({
        pullBusyByServer: { ...s.pullBusyByServer, [serverId]: false },
        pullOutputByServer: { ...s.pullOutputByServer, [serverId]: output },
      }));
      await get().loadTab(serverId, "images", { force: true });
      return output;
    } catch (error) {
      set((s) => ({
        pullBusyByServer: { ...s.pullBusyByServer, [serverId]: false },
        pullOutputByServer: {
          ...s.pullOutputByServer,
          [serverId]: toMeridianError(error).message,
        },
      }));
      toastError("Couldn't pull image", error);
      return null;
    }
  },

  async removeImage(serverId, imageId, force) {
    try {
      await api.containersRemoveImage(serverId, imageId, force);
      await get().loadTab(serverId, "images", { force: true });
      return true;
    } catch (error) {
      toastError("Couldn't remove image", error);
      return false;
    }
  },

  async composeAction(serverId, project, action) {
    const key = `${serverId}:${project}`;
    set((s) => ({ composeBusy: { ...s.composeBusy, [key]: action } }));
    try {
      const { output } = await api.containersComposeAction(serverId, project, action);
      set((s) => ({
        composeOutputByServer: { ...s.composeOutputByServer, [serverId]: output },
      }));
      await get().loadTab(serverId, "compose", { force: true });
      return output;
    } catch (error) {
      toastError(`Couldn't ${action} compose project ${project}`, error);
      return null;
    } finally {
      set((s) => {
        const next = { ...s.composeBusy };
        delete next[key];
        return { composeBusy: next };
      });
    }
  },

  async loadSnapshotLogs(serverId, containerId, options) {
    const key = snapshotLogKey(serverId, containerId);
    const tail = options?.tail ?? 500;
    const timestamps = options?.timestamps ?? false;
    set((s) => ({
      snapshotLogsByKey: {
        ...s.snapshotLogsByKey,
        [key]: {
          ...(s.snapshotLogsByKey[key] ?? { ...emptyLogBuffer(), truncated: false }),
          loading: true,
          error: null,
          tail,
          timestamps,
        },
      },
    }));
    try {
      const result = await api.containersLogs(serverId, containerId, {
        tail,
        timestamps,
      });
      const buffer = logTextToBuffer(result.text, MAX_LOG_LINES);
      set((s) => ({
        snapshotLogsByKey: {
          ...s.snapshotLogsByKey,
          [key]: {
            ...buffer,
            loading: false,
            error: null,
            truncated: result.truncated,
            tail,
            timestamps,
          },
        },
      }));
    } catch (error) {
      set((s) => ({
        snapshotLogsByKey: {
          ...s.snapshotLogsByKey,
          [key]: {
            ...(s.snapshotLogsByKey[key] ?? { ...emptyLogBuffer(), truncated: false }),
            loading: false,
            error: toMeridianError(error).message,
            tail,
            timestamps,
          },
        },
      }));
    }
  },

  async startFollow(serverId, containerId, options) {
    try {
      const { streamId } = await api.containersFollowLogs(serverId, containerId, {
        tail: options?.tail ?? 500,
        timestamps: options?.timestamps ?? false,
      });
      set((s) => {
        const existing = s.logStreams[streamId];
        return {
          logStreams: {
            ...s.logStreams,
            [streamId]: {
              ...(existing ?? { ...emptyLogBuffer() }),
              streamId,
              serverId,
              containerId,
              endedReason: null,
            },
          },
        };
      });
      return streamId;
    } catch (error) {
      toastError("Couldn't follow logs", error);
      return null;
    }
  },

  async stopFollow(streamId) {
    try {
      await api.containersStopLogs(streamId);
    } catch {
      // Stream may already have ended; logEnd handling is authoritative.
    }
  },

  appendLogChunk(streamId, chunk) {
    set((s) => {
      const stream = s.logStreams[streamId];
      const base = stream ?? {
        streamId,
        serverId: null,
        containerId: null,
        endedReason: null,
        lines: [],
        partial: "",
      };
      const next = appendToLogBuffer(base, chunk, MAX_LOG_LINES);
      return {
        logStreams: { ...s.logStreams, [streamId]: { ...base, ...next } },
      };
    });
  },

  endLogStream(streamId, reason, message) {
    set((s) => {
      const stream = s.logStreams[streamId];
      if (!stream) return s;
      return {
        logStreams: {
          ...s.logStreams,
          [streamId]: {
            ...stream,
            endedReason: reason,
            ...(message !== undefined ? { endMessage: message } : {}),
          },
        },
      };
    });
  },

  clearSnapshotLogs(serverId, containerId) {
    const key = snapshotLogKey(serverId, containerId);
    set((s) => {
      const existing = s.snapshotLogsByKey[key];
      if (!existing) return s;
      return {
        snapshotLogsByKey: {
          ...s.snapshotLogsByKey,
          [key]: { ...existing, lines: [], partial: "" },
        },
      };
    });
  },

  clearStreamLogs(streamId) {
    set((s) => {
      const existing = s.logStreams[streamId];
      if (!existing) return s;
      return {
        logStreams: {
          ...s.logStreams,
          [streamId]: { ...existing, lines: [], partial: "" },
        },
      };
    });
  },

  async loadTemplates(options) {
    if (get().templatesLoaded && !options?.force) return;
    set({ templatesLoading: true, templatesError: null });
    try {
      const templates = await api.containersListTemplates();
      set({
        templates,
        templatesLoaded: true,
        templatesLoading: false,
        templatesError: null,
      });
    } catch (error) {
      set({ templatesLoading: false, templatesError: toMeridianError(error).message });
    }
  },

  applyTemplates(templates) {
    set({
      templates,
      templatesLoaded: true,
      templatesLoading: false,
      templatesError: null,
    });
  },

  async saveTemplate(input, id) {
    try {
      const saved = await api.containersSaveTemplate(input, id);
      set((s) => ({
        /* The containers:templates event may already have added this. */
        templates: s.templates.some((t) => t.id === saved.id)
          ? s.templates.map((t) => (t.id === saved.id ? saved : t))
          : [...s.templates, saved],
        templatesLoaded: true,
      }));
      return saved;
    } catch (error) {
      toastError("Couldn't save template", error);
      return null;
    }
  },

  async deleteTemplate(id) {
    try {
      await api.containersDeleteTemplate(id);
      set((s) => ({ templates: s.templates.filter((t) => t.id !== id) }));
      return true;
    } catch (error) {
      toastError("Couldn't delete template", error);
      return false;
    }
  },

  async deployTemplate(id, serverIds) {
    try {
      const results = await api.containersDeployTemplate(id, serverIds);
      for (const sid of serverIds) {
        void get().refreshAfterAction(sid);
      }
      return results;
    } catch (error) {
      toastError("Couldn't deploy template", error);
      return null;
    }
  },

  prune(validIds) {
    const valid = new Set(validIds);
    set((s) => {
      const keepServer = <T>(record: Record<string, T>): Record<string, T> => {
        const out: Record<string, T> = {};
        for (const [k, v] of Object.entries(record)) {
          if (valid.has(k)) out[k] = v;
        }
        return out;
      };
      return {
        overviewByServer: keepServer(s.overviewByServer),
        overviewLoadingByServer: keepServer(s.overviewLoadingByServer),
        overviewErrorByServer: keepServer(s.overviewErrorByServer),
        overviewLoadedAtByServer: keepServer(s.overviewLoadedAtByServer),
        highlightedByServer: keepServer(s.highlightedByServer),
        statsByServer: keepServer(s.statsByServer),
        statsLoadingByServer: keepServer(s.statsLoadingByServer),
        statsErrorByServer: keepServer(s.statsErrorByServer),
        statsLoadedAtByServer: keepServer(s.statsLoadedAtByServer),
        imagesByServer: keepServer(s.imagesByServer),
        imagesLoadingByServer: keepServer(s.imagesLoadingByServer),
        imagesErrorByServer: keepServer(s.imagesErrorByServer),
        imagesLoadedByServer: keepServer(s.imagesLoadedByServer),
        volumesByServer: keepServer(s.volumesByServer),
        volumesLoadingByServer: keepServer(s.volumesLoadingByServer),
        volumesErrorByServer: keepServer(s.volumesErrorByServer),
        volumesLoadedByServer: keepServer(s.volumesLoadedByServer),
        networksByServer: keepServer(s.networksByServer),
        networksLoadingByServer: keepServer(s.networksLoadingByServer),
        networksErrorByServer: keepServer(s.networksErrorByServer),
        networksLoadedByServer: keepServer(s.networksLoadedByServer),
        systemByServer: keepServer(s.systemByServer),
        systemLoadingByServer: keepServer(s.systemLoadingByServer),
        systemErrorByServer: keepServer(s.systemErrorByServer),
        systemLoadedByServer: keepServer(s.systemLoadedByServer),
        composeByServer: keepServer(s.composeByServer),
        composeLoadingByServer: keepServer(s.composeLoadingByServer),
        composeErrorByServer: keepServer(s.composeErrorByServer),
        composeLoadedByServer: keepServer(s.composeLoadedByServer),
        pullBusyByServer: keepServer(s.pullBusyByServer),
        pullOutputByServer: keepServer(s.pullOutputByServer),
        composeOutputByServer: keepServer(s.composeOutputByServer),
        templates:
          s.templatesLoaded || s.templates.length > 0
            ? s.templates.map((t) => ({
                ...t,
                serverIds: t.serverIds.filter((id) => valid.has(id)),
              }))
            : s.templates,
      };
    });
  },
}));
