import type { FeatureRef, PluginRegistry, ServiceTypeResolution } from "@lando/sdk/services";
import { type Context, Effect } from "effect";
import type { ComposeServiceFeature } from "../services/feature.ts";
import { HOST_PROXY_FEATURE_ID } from "../subsystems/host-proxy/worker-service-plan.ts";
import { baseDefaultFeatureIds } from "./service-types.ts";

export const declaredServiceFeatures = (
  resolution: ServiceTypeResolution,
  gpgForward: boolean,
  includeHostProxy: boolean,
) => {
  const explicitIds = new Set(resolution.features.map((feature) => feature.id));
  const baseDefaultIds = baseDefaultFeatureIds(resolution.base).filter(
    (id) => !explicitIds.has(id) && (includeHostProxy || id !== HOST_PROXY_FEATURE_ID),
  );
  const features = includeHostProxy
    ? resolution.features
    : resolution.features.filter((feature) => feature.id !== HOST_PROXY_FEATURE_ID);
  return {
    baseDefaultIds,
    featureRefs: [
      ...(resolution.base === "lando" && gpgForward ? [{ id: "lando.gpg-agent" }] : []),
      ...baseDefaultIds.map((id) => ({ id })),
      ...features,
    ],
  };
};

export const loadServiceFeatures = Effect.fnUntraced(function* (
  registry: Context.Service.Shape<typeof PluginRegistry>,
  input: {
    readonly baseDefaultIds: readonly string[];
    readonly featureRefs: readonly FeatureRef[];
    readonly serviceTypeId: string;
  },
) {
  const loadFeature = (id: string) => registry.loadServiceFeature(id, input.serviceTypeId);
  const configured = input.featureRefs.filter(
    (ref) => !input.baseDefaultIds.includes(ref.id) || ref.config !== undefined,
  );
  const configuredIds = new Set(configured.map((ref) => ref.id));
  const features = yield* Effect.forEach(configured, (ref) =>
    loadFeature(ref.id).pipe(
      Effect.map(
        (loaded): ComposeServiceFeature => ({
          id: ref.id,
          ...loaded,
          ...(ref.config === undefined ? {} : { config: ref.config }),
        }),
      ),
    ),
  );
  const defaults = yield* Effect.forEach(
    input.baseDefaultIds.filter((id) => !configuredIds.has(id)),
    (id) => loadFeature(id).pipe(Effect.map((loaded): ComposeServiceFeature => ({ id, ...loaded }))),
  );
  return [...defaults, ...features];
});
