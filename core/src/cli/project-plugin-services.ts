import { readProjectPlugins, readProjectPluginsForRuntime } from "@lando/engine/plugins/project-plugins";
import { disablePluginsFromSources } from "@lando/engine/runtime/cli-options";
import { CORE_VERSION } from "@lando/engine/version";
import type { LandoPaths } from "@lando/paths";
import { PathsService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { layerAt } from "@lando/state-store/service";
import { Effect, Layer } from "effect";
import type { CliInvocationContext } from "../runtime/invocation-context.ts";
import { BUNDLED_PLUGIN_MANIFESTS } from "./generated/bundled-command-descriptors.ts";

/** What selecting a project's approved plugins needs, for the places that do it before there is a runtime. */
export const projectPluginServices = (paths: LandoPaths, context: CliInvocationContext) =>
  Layer.mergeAll(
    Layer.succeed(PathsService, PathsService.of(paths)),
    layerAt(paths.roots, { writer: CORE_VERSION }, context.privateFileAccess),
    context.privateFileAccess === undefined
      ? PrivateFileAccessService.layer
      : Layer.succeed(PrivateFileAccessService, context.privateFileAccess),
  );

/**
 * The plugins of the project at `appRoot`, as this invocation would select them. `beforeRuntime` leaves
 * them for the runtime that the command builds next.
 */
export const invocationProjectPlugins = (
  appRoot: string,
  context: CliInvocationContext,
  { beforeRuntime = false }: { readonly beforeRuntime?: boolean } = {},
) =>
  Effect.map(
    (beforeRuntime ? readProjectPluginsForRuntime : readProjectPlugins)({
      appRoot,
      bundled: new Set(BUNDLED_PLUGIN_MANIFESTS.map(({ name }) => name)),
      disabled: new Set(disablePluginsFromSources(context)),
    }),
    ({ selection }) => selection,
  );
