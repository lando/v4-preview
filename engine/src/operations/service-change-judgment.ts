import type { AppPlan, AppPlanBase, ServiceChangeFact, ServiceName, ServicePlan } from "@lando/sdk/schema";
import {
  type EnvironmentValueResolverSession,
  PathsService,
  type PreviewApplyOptions,
  type ProviderError,
  type RuntimeProviderShape,
  type ServiceChangePreview,
  StateStore,
} from "@lando/sdk/services";
import { Effect } from "effect";
import { artifactBuildStoreKey } from "../services/build-artifact-name.ts";
import { projectArtifacts } from "../services/build-artifact-projection.ts";
import type { ImageLookupProvider } from "../services/source-artifact.ts";
import { filteredPlan } from "./service-selection.ts";

/** A plan with the images its next build would give it. */
interface ServiceImages {
  readonly plan: AppPlan;
  /** Services whose image is known now. */
  readonly settled: ReadonlySet<ServiceName>;
  /** Services whose image Lando builds first. */
  readonly builds: ReadonlyArray<ServicePlan>;
}

export const builtImages = (plan: AppPlan): ServiceImages => ({
  plan,
  settled: new Set(Object.values(plan.services).map(({ name }) => name)),
  builds: [],
});

/** Projects the images of `services` without pulling, building, or recording anything. */
export const projectServiceImages = Effect.fnUntraced(function* (
  { provider, app }: { readonly provider: ImageLookupProvider; readonly app: AppPlanBase },
  plan: AppPlan,
  services: ReadonlyArray<ServicePlan>,
) {
  if (services.length === 0) return { plan, settled: new Set(), builds: [] } satisfies ServiceImages;
  const names = new Set(services.map(({ name }) => name));
  const projected = yield* projectArtifacts(
    {
      provider,
      plan,
      app: app.services,
      stateStore: yield* StateStore,
      storeKey: yield* artifactBuildStoreKey((yield* PathsService).roots.userCacheRoot),
    },
    names,
  );
  return {
    plan: projected.plan,
    settled: new Set([...names].filter((name) => !projected.unsettled.has(name))),
    builds: projected.builds,
  } satisfies ServiceImages;
});

/**
 * What the next apply of the named services does to their containers, by the provider's own decision.
 * `undefined` when the provider cannot tell.
 */
export const judgeServiceChanges = Effect.fnUntraced(function* (
  provider: Pick<RuntimeProviderShape, "previewApply">,
  request: Omit<PreviewApplyOptions, "open" | "resolveSecretFiles"> & {
    readonly images: ServiceImages;
    readonly names: ReadonlyArray<ServiceName>;
    /** Facts that start overlays leave open. */
    readonly open: PreviewApplyOptions["open"];
    /** Reads the secret files of a container that would start again; `readable` leaves out a service's. */
    readonly secretFiles?: {
      readonly session: EnvironmentValueResolverSession;
      readonly readable?: (service: ServicePlan) => boolean;
    };
  },
): Effect.fn.Return<Readonly<Record<string, ServiceChangePreview>> | undefined, ProviderError> {
  if (provider.previewApply === undefined) return undefined;
  const { images, names, open, secretFiles, ...options } = request;
  const judged = filteredPlan(images.plan, names);
  const factsOf = (service: ServicePlan): ReadonlyArray<ServiceChangeFact> => [
    ...(open?.[service.name] ?? []),
    ...(images.settled.has(service.name) ? [] : (["image-build"] as const)),
    ...(Object.values(service.environment).some(
      (value) => typeof value !== "string" && value._tag === "RouteText",
    )
      ? (["route-urls"] as const)
      : []),
  ];
  return yield* provider.previewApply(judged, {
    ...options,
    ...(secretFiles === undefined
      ? {}
      : {
          resolveSecretFiles: (service) =>
            secretFiles.readable?.(service) === false
              ? Effect.succeed(undefined)
              : secretFiles.session
                  .resolveSecretFiles(images.plan, service)
                  .pipe(Effect.orElseSucceed(() => undefined)),
        }),
    open: Object.fromEntries(
      Object.values(judged.services).map((service) => [service.name, factsOf(service)]),
    ),
  });
});
