import type { LandoPaths } from "@lando/paths";
import { PathsService, type StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { layerAt } from "@lando/state-store/service";
import { Effect, Layer } from "effect";
import { resolvePluginManifests } from "../plugins/manifest-resolution.ts";
import { admitProjectPlugins } from "../plugins/project-plugins.ts";
import { projectApprovalLayer } from "../project-approval/authorize.ts";

/** What selecting a project's plugins needs, with the approvals and the copies under `paths`. */
export const projectPluginServices = (
  paths: LandoPaths,
): Layer.Layer<PathsService | StateStore | PrivateFileAccessService> =>
  Layer.mergeAll(
    Layer.succeed(PathsService, PathsService.of(paths)),
    layerAt(paths.roots),
    PrivateFileAccessService.layer,
  );

/** Approve a project's own plugins exactly as they are now, like a yes in a terminal. */
export const approveProjectPlugins = (appRoot: string, paths: LandoPaths): Promise<void> => {
  const services = projectPluginServices(paths);
  return Effect.runPromise(
    Effect.gen(function* () {
      const { projectPlugins } = yield* resolvePluginManifests({ bundled: [], directories: [], appRoot });
      yield* admitProjectPlugins(projectPlugins, "ask");
    }).pipe(
      Effect.provide(projectApprovalLayer(undefined, () => Effect.succeed(true))),
      Effect.provide(services),
    ),
  );
};
