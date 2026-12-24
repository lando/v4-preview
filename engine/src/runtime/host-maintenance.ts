import type { LandoPaths } from "@lando/paths";
import type {
  HostMaintenanceContribution,
  HostRuntimePaths,
  HostTeardownResult,
  LandoPluginModule,
} from "@lando/sdk/plugins";
import { AbsolutePath, type HostPlatform } from "@lando/sdk/schema";
import type { StateStoreShape } from "@lando/sdk/services";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Context, Effect, Layer } from "effect";
import { makePluginStateStore } from "../plugins/context-state.ts";

export interface HostMaintenanceRegistryShape {
  readonly maintainers: ReadonlyArray<HostMaintenanceContribution & { readonly pluginId: string }>;
}

export class HostMaintenanceRegistry extends Context.Service<
  HostMaintenanceRegistry,
  HostMaintenanceRegistryShape
>()("@lando/engine/HostMaintenanceRegistry") {}

export const makeHostMaintenanceRegistryLayer = (
  modules: ReadonlyArray<LandoPluginModule>,
): Layer.Layer<HostMaintenanceRegistry> =>
  Layer.succeed(
    HostMaintenanceRegistry,
    HostMaintenanceRegistry.of({
      maintainers: modules.flatMap((module) =>
        (module.hostMaintainers ?? []).map((maintainer) => ({ ...maintainer, pluginId: module.name })),
      ),
    }),
  );

export interface HostMaintainersTeardown extends HostTeardownResult {
  /** The plugin whose host process is still running; `pid` is that process. */
  readonly unstopped?: string;
}

export const teardownHostMaintainers = (
  registry: HostMaintenanceRegistryShape,
  input: {
    readonly paths: HostRuntimePaths & Pick<LandoPaths, "pluginStateDir">;
    readonly platform: HostPlatform;
    readonly stateStore: StateStoreShape;
    readonly privateFileAccess: PrivateFileAccess;
  },
): Effect.Effect<HostMaintainersTeardown> =>
  Effect.forEach(registry.maintainers, (maintainer) =>
    maintainer.teardown === undefined
      ? Effect.succeed({ pluginId: maintainer.pluginId, terminated: false, pid: undefined })
      : maintainer
          .teardown({
            paths: input.paths,
            platform: input.platform,
            stateStore: makePluginStateStore(
              input.stateStore,
              AbsolutePath.make(input.paths.pluginStateDir(maintainer.pluginId)),
              input.privateFileAccess,
            ),
          })
          .pipe(Effect.map(({ terminated, pid }) => ({ pluginId: maintainer.pluginId, terminated, pid }))),
  ).pipe(
    Effect.map((results) => {
      // One process that would not stop is the result, whatever else stopped.
      const unstopped = results.find((result) => !result.terminated && result.pid !== undefined);
      if (unstopped?.pid !== undefined)
        return { terminated: false, pid: unstopped.pid, unstopped: unstopped.pluginId };
      const resultWithPid = results.find((result) => result.pid !== undefined);
      return {
        terminated: results.some((result) => result.terminated),
        ...(resultWithPid?.pid === undefined ? {} : { pid: resultWithPid.pid }),
      };
    }),
  );
