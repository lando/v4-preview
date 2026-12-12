import { type ProviderCapabilities, ProviderId } from "@lando/sdk/schema";
import { PathsService, PluginRegistry } from "@lando/sdk/services";
import { Context, Effect, Option } from "effect";
import { ExcludedGlobalPrimaryTargets } from "../planner/primary-service.ts";
import { GlobalPluginManifests } from "../plugins/global-manifests.ts";
import { hostProviderId } from "../providers/host-provider.ts";
import { bundledFirstGlobalServiceLoader } from "../services/bundled-global-service-loader.ts";
import { type GlobalResolution, resolveGlobalServices } from "../services/global-services.ts";
import { type GlobalPolicy, readGlobalPolicy } from "./enablement.ts";

export {
  type EffectiveGlobalServices,
  type GlobalContributionState,
  GlobalContributionStateSchema,
  type GlobalResolution,
  assertEffectiveGlobalServices,
  assertGlobalResolution,
  projectEffectiveGlobalResolution,
  resolveEffectiveGlobalServices,
} from "../services/global-services.ts";

const RuntimeGlobalCapabilities = Context.Reference<
  | {
      readonly providerId: string;
      readonly capabilities: ProviderCapabilities;
    }
  | undefined
>("@lando/engine/RuntimeGlobalCapabilities", { defaultValue: () => undefined });

/** A runtime that already acquired capabilities supplies them to the same read-only resolver. */
export const withGlobalResolutionCapabilities = <A, E, R>(
  providerId: string,
  capabilities: ProviderCapabilities,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  body.pipe(Effect.provideService(RuntimeGlobalCapabilities, { providerId, capabilities }));

export const withGlobalPrimaryExclusions = <A, E, R>(
  resolution: GlobalResolution,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => {
  // An authored removal is not a policy exclusion, even for a catalog service.
  const absent = new Set(
    resolution.entries.filter(({ reasons }) => reasons.includes("configuration-absent")).map(({ id }) => id),
  );
  return body.pipe(
    Effect.provideService(
      ExcludedGlobalPrimaryTargets,
      resolution.excludedIds.filter((id) => !absent.has(id)),
    ),
  );
};

export const captureGlobalResolution = Effect.fn("GlobalApp.captureResolution")(function* (
  options: {
    readonly policy?: GlobalPolicy;
    readonly providerCapabilities?: ProviderCapabilities;
    readonly providerId?: string;
  } = {},
) {
  const registry = yield* PluginRegistry;
  const paths = yield* PathsService;
  const globalManifests = yield* Effect.serviceOption(GlobalPluginManifests);
  const manifests = Option.isSome(globalManifests) ? yield* globalManifests.value.list : yield* registry.list;
  const policy = options.policy ?? (yield* readGlobalPolicy());
  const providerId = options.providerId ?? (yield* hostProviderId);
  const runtime = yield* RuntimeGlobalCapabilities;
  const runtimeCapabilities =
    options.providerCapabilities ?? (runtime?.providerId === providerId ? runtime.capabilities : undefined);
  const capabilities =
    runtimeCapabilities ??
    registry.declaredProviderCapabilities?.(ProviderId.make(providerId), paths.platform);
  return {
    manifests,
    policy,
    providerId,
    ...(capabilities === undefined
      ? {}
      : {
          providerCapabilities: capabilities,
          capabilitySource: runtimeCapabilities === undefined ? ("declared" as const) : ("runtime" as const),
        }),
    loadServiceConfig: bundledFirstGlobalServiceLoader.load,
  };
});

export const readGlobalResolution = Effect.fn("GlobalApp.readResolution")(function* (
  options: Parameters<typeof captureGlobalResolution>[0] = {},
) {
  return yield* resolveGlobalServices(yield* captureGlobalResolution(options));
});
