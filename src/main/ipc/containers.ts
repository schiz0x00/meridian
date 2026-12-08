import { z } from "zod";
import { IPC } from "../../shared/ipc";
import {
  containersActionSchema,
  containersComposeActionSchema,
  containersDeleteTemplateSchema,
  containersDeployTemplateSchema,
  containersFollowLogsSchema,
  containersInspectSchema,
  containersLogsSchema,
  containersOverviewSchema,
  containersPullImageSchema,
  containersRemoveImageSchema,
  containersRunSchema,
  containersSaveTemplateSchema,
  containersServerSchema,
  containersStopLogsSchema,
} from "../../shared/schemas";
import type { ContainerService } from "../containers/service";
import { registerHandler, type IpcContext } from "./index";

const voidSchema = z.void();

export function registerContainersIpc(
  ctx: IpcContext,
  containers: ContainerService,
): void {
  const logger = ctx.logger;

  registerHandler(
    IPC.containersOverview,
    containersOverviewSchema,
    ({ serverId }) => containers.overview(serverId),
    { logger },
  );

  registerHandler(
    IPC.containersAction,
    containersActionSchema,
    ({ serverId, containerId, action, force, removeVolumes }) =>
      containers.action(serverId, containerId, action, { force, removeVolumes }),
    { logger },
  );

  registerHandler(
    IPC.containersInspect,
    containersInspectSchema,
    ({ serverId, containerId }) => containers.inspect(serverId, containerId),
    { logger },
  );

  registerHandler(
    IPC.containersLogs,
    containersLogsSchema,
    ({ serverId, containerId, tail, timestamps }) =>
      containers.logs(serverId, containerId, {
        ...(tail !== undefined ? { tail } : {}),
        ...(timestamps !== undefined ? { timestamps } : {}),
      }),
    { logger },
  );

  registerHandler(
    IPC.containersFollowLogs,
    containersFollowLogsSchema,
    ({ serverId, containerId, tail, timestamps }) =>
      containers.followLogs(serverId, containerId, {
        ...(tail !== undefined ? { tail } : {}),
        ...(timestamps !== undefined ? { timestamps } : {}),
      }),
    { logger },
  );

  registerHandler(
    IPC.containersStopLogs,
    containersStopLogsSchema,
    ({ streamId }) => containers.stopLogs(streamId),
    { logger },
  );

  registerHandler(
    IPC.containersStats,
    containersServerSchema,
    ({ serverId }) => containers.stats(serverId),
    { logger },
  );

  registerHandler(
    IPC.containersImages,
    containersServerSchema,
    ({ serverId }) => containers.images(serverId),
    { logger },
  );

  registerHandler(
    IPC.containersPullImage,
    containersPullImageSchema,
    ({ serverId, reference }) => containers.pullImage(serverId, reference),
    { logger },
  );

  registerHandler(
    IPC.containersRemoveImage,
    containersRemoveImageSchema,
    ({ serverId, imageId, force }) => containers.removeImage(serverId, imageId, force),
    { logger },
  );

  registerHandler(
    IPC.containersVolumes,
    containersServerSchema,
    ({ serverId }) => containers.volumes(serverId),
    { logger },
  );

  registerHandler(
    IPC.containersNetworks,
    containersServerSchema,
    ({ serverId }) => containers.networks(serverId),
    { logger },
  );

  registerHandler(
    IPC.containersSystem,
    containersServerSchema,
    ({ serverId }) => containers.system(serverId),
    { logger },
  );

  registerHandler(
    IPC.containersComposeProjects,
    containersServerSchema,
    ({ serverId }) => containers.composeProjects(serverId),
    { logger },
  );

  registerHandler(
    IPC.containersComposeAction,
    containersComposeActionSchema,
    ({ serverId, project, action }) =>
      containers.composeAction(serverId, project, action),
    { logger },
  );

  registerHandler(
    IPC.containersRun,
    containersRunSchema,
    ({ serverId, spec }) => containers.run(serverId, spec),
    { logger },
  );

  registerHandler(
    IPC.containersListTemplates,
    voidSchema,
    () => containers.listTemplates(),
    { logger },
  );

  registerHandler(
    IPC.containersSaveTemplate,
    containersSaveTemplateSchema,
    ({ input, id }) => containers.saveTemplate(input, id),
    { logger },
  );

  registerHandler(
    IPC.containersDeleteTemplate,
    containersDeleteTemplateSchema,
    ({ id }) => containers.deleteTemplate(id),
    { logger },
  );

  registerHandler(
    IPC.containersDeployTemplate,
    containersDeployTemplateSchema,
    ({ id, serverIds }) => containers.deployTemplate(id, serverIds),
    { logger },
  );
}
