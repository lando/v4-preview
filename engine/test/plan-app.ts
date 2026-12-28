import { AbsolutePath, type ProviderCapabilities } from "@lando/sdk/schema";
import type { PluginRegistry } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import { type PlanAppInput, planApp as assemble } from "../src/planner/assemble.ts";
import type { PlacementFor } from "../src/planner/capability-source.ts";
import { FileSyncPolicy } from "../src/plugins/file-sync-policy.ts";

/** Answers whichever provider planning settles on with `capabilities`. */
export const placedAs =
  (capabilities: ProviderCapabilities): PlacementFor<never> =>
  (provider) =>
    Effect.succeed({ provider, capabilities });

export const planApp = <R, E>(
  input: Omit<PlanAppInput, "appRoot" | "placement"> & {
    readonly appRoot?: string;
    readonly providerCapabilities: ProviderCapabilities;
  },
  services: Layer.Layer<PluginRegistry | R, E>,
) => {
  const { providerCapabilities, ...rest } = input;
  return assemble({
    ...rest,
    placement: placedAs(providerCapabilities),
    appRoot: input.appRoot === undefined ? input.landofile.context.appRoot : AbsolutePath.make(input.appRoot),
  }).pipe(Effect.provide(FileSyncPolicy.layer.pipe(Layer.provideMerge(services))));
};
