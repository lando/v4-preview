import type { LandoPaths } from "@lando/paths";
import { StateStoreError } from "@lando/sdk/errors";
import type {
  HostMaintenanceContribution,
  HostRuntimePaths,
  HostTeardownResult,
  LandoPluginModule,
} from "@lando/sdk/plugins";
import type { HostPlatform } from "@lando/sdk/schema";
import type { StateStoreShape } from "@lando/sdk/services";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Context, Effect, Layer, Result, Schema } from "effect";
import { makePluginStateStore, preparePluginStateRoot } from "../plugins/context-state.ts";
import { CORE_VERSION } from "../version.ts";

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

const NotStoppedHostProcess = Schema.Struct({
  plugin: Schema.String,
  executable: Schema.String,
  pid: Schema.optionalKey(Schema.Number),
});

export const HostMaintainersTeardownSchema = Schema.Struct({
  stopped: Schema.Array(Schema.Struct({ plugin: Schema.String, pid: Schema.optionalKey(Schema.Number) })),
  notStopped: Schema.Array(NotStoppedHostProcess),
});

export type HostMaintainersTeardown = typeof HostMaintainersTeardownSchema.Type;

export const nothingToTearDown: HostMaintainersTeardown = { stopped: [], notStopped: [] };

export const hostProcessLabel = ({ executable, pid }: typeof NotStoppedHostProcess.Type): string =>
  pid === undefined ? executable : `${executable} (process ${pid})`;

/** What a user reads when host processes would not stop, or undefined when all of them did. */
export const notStoppedMessage = (
  { notStopped }: HostMaintainersTeardown,
  command: string,
): string | undefined => {
  if (notStopped.length === 0) return undefined;
  const [verb, them] = notStopped.length === 1 ? ["is", "it"] : ["are", "them"];
  return `${notStopped.map(hostProcessLabel).join(" and ")} ${verb} still running. End ${them}, then run \`${command}\` again.`;
};

export const teardownHostMaintainers = (
  registry: HostMaintenanceRegistryShape,
  input: {
    readonly paths: HostRuntimePaths & Pick<LandoPaths, "roots" | "pluginsDir" | "pluginStateDir">;
    readonly platform: HostPlatform;
    readonly stateStore: StateStoreShape;
    readonly privateFileAccess: PrivateFileAccess;
  },
): Effect.Effect<HostMaintainersTeardown> =>
  Effect.forEach(registry.maintainers, ({ pluginId, teardown }) => {
    if (teardown === undefined) {
      return Effect.succeed({ plugin: pluginId, result: { state: "idle" } satisfies HostTeardownResult });
    }
    return Effect.result(preparePluginStateRoot(input.paths, pluginId)).pipe(
      Effect.flatMap((root) => {
        const stateStore = Result.isSuccess(root)
          ? makePluginStateStore(input.stateStore, root.success, input.privateFileAccess, {
              writer: CORE_VERSION,
            })
          : {
              open: () =>
                Effect.fail(
                  new StateStoreError({
                    reason: root.failure.reason,
                    operation: "open",
                    path: root.failure.path,
                    cause: root.failure,
                    message: root.failure.message,
                    remediation: root.failure.remediation,
                  }),
                ),
              withLock: () =>
                Effect.fail(
                  new StateStoreError({
                    reason: root.failure.reason,
                    operation: "withLock",
                    path: root.failure.path,
                    cause: root.failure,
                    message: root.failure.message,
                    remediation: root.failure.remediation,
                  }),
                ),
            };
        return teardown({
          paths: input.paths,
          platform: input.platform,
          stateStore,
        }).pipe(Effect.map((result) => ({ plugin: pluginId, result })));
      }),
    );
  }).pipe(
    Effect.map((results) => ({
      stopped: results.flatMap(({ plugin, result }) =>
        result.state === "stopped"
          ? [{ plugin, ...(result.pid === undefined ? {} : { pid: result.pid }) }]
          : [],
      ),
      notStopped: results.flatMap(({ plugin, result }) =>
        result.state === "running"
          ? [
              {
                plugin,
                executable: result.executable,
                ...(result.pid === undefined ? {} : { pid: result.pid }),
              },
            ]
          : [],
      ),
    })),
  );
