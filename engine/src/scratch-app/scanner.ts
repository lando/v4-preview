import {
  APP_LABEL,
  PROVIDER_LABEL,
  SCRATCH_ID_LABEL,
  SCRATCH_LABEL,
  VOLUME_INSTANCE_LABEL,
  VOLUME_OWNER_LABEL,
} from "@lando/container-runtime/labels";
import {
  adoptionReceiptsFromSummary,
  decideDataRootOwnership,
} from "@lando/container-runtime/native-ownership";
import { withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import { VOLUME_SELECTOR_LABEL, coherentVolumeOwnership } from "@lando/container-runtime/volume-ownership";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { readCurrentEngine } from "@lando/sdk/engine-placement";
import { ScratchAppError } from "@lando/sdk/errors";
import {
  type AbsolutePath,
  AppId,
  LANDO_DATA_ROOT_LABEL,
  type OwnedResourcesCleanupResult,
  ProviderId,
  isLandoScratchSlug,
} from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { Context, Effect, Layer, Option } from "effect";
import { removeExactVolumes, volumeInUseFailure } from "../lifecycle/volume-removal.ts";
import { currentDataRoot } from "../operations/data-root-scope.ts";
import { unknownStorageRetirement } from "../operations/ownership-retirement.ts";
import { runtimeOnline } from "../providers/runtime-observation.ts";

const scratchIdFromLabels = (
  labels: Readonly<Record<string, string>> | undefined,
  appId?: string,
): string | undefined => {
  if (labels?.[SCRATCH_LABEL] !== "TRUE") return undefined;
  const id = labels[SCRATCH_ID_LABEL];
  if (id === undefined || !isLandoScratchSlug(id)) return undefined;
  if (appId !== undefined && appId !== id) return undefined;
  return id;
};

const scannerError = (operation: string, message: string, cause: unknown): ScratchAppError =>
  new ScratchAppError({
    operation,
    message,
    cause,
    remediation:
      causeRemediation(cause) ??
      "Run `lando doctor`, fix the provider runtime, then run the same command again.",
  });

export type SkippedScratchResource = NonNullable<OwnedResourcesCleanupResult["skipped"]>[number];
export const scratchProviderUnverified = "owning provider could not be verified";

export interface ScratchVolumeDestroyOutcome {
  readonly removed: boolean;
  readonly skipped: ReadonlyArray<SkippedScratchResource>;
}

interface ScratchOrphanScope {
  readonly recordOnlyProviders?: ReadonlySet<ProviderId>;
  readonly storageFor?: (providerId: ProviderId) => Parameters<typeof withTeardownStorage>[0];
  readonly root?: AbsolutePath;
  readonly reportUnowned?: boolean;
}

export interface ScratchResourceScannerService {
  readonly listScratchIds: Effect.Effect<ReadonlyArray<string>, ScratchAppError>;
  readonly pruneScratch: (id: string) => Effect.Effect<void, ScratchAppError>;
  readonly prepareScratch: (
    id: string,
    keepVolumes: boolean,
    scope?: ScratchOrphanScope,
  ) => Effect.Effect<
    {
      readonly stop: Effect.Effect<boolean, ScratchAppError>;
      readonly destroy: Effect.Effect<ScratchVolumeDestroyOutcome, ScratchAppError>;
      readonly hasServices: boolean;
    },
    ScratchAppError
  >;
}

export class ScratchResourceScanner extends Context.Service<
  ScratchResourceScanner,
  ScratchResourceScannerService
>()("@lando/engine/ScratchResourceScanner") {
  static readonly layer = Layer.effect(
    this,
    Effect.gen(function* () {
      const registryOption = yield* Effect.serviceOption(RuntimeProviderRegistry);
      const paths = yield* Effect.serviceOption(PathsService);
      if (Option.isNone(registryOption) || Option.isNone(paths)) {
        return ScratchResourceScanner.of({
          listScratchIds: Effect.succeed([]),
          pruneScratch: () => Effect.void,
          prepareScratch: () =>
            Effect.succeed({
              stop: Effect.succeed(false),
              destroy: Effect.succeed({ removed: false, skipped: [] }),
              hasServices: false,
            }),
        });
      }
      const registry = registryOption.value;
      const scopedRoot = yield* Effect.cached(
        currentDataRoot.pipe(Effect.provideService(PathsService, paths.value)),
      );
      const owns = Effect.fnUntraced(function* (target: {
        readonly provider: RuntimeProviderShape;
        readonly appRoot?: AbsolutePath | undefined;
        readonly app: string;
        readonly native: Parameters<typeof decideDataRootOwnership>[0];
      }) {
        const dataRoot = yield* scopedRoot;
        const { native, appRoot, provider, app } = target;
        const summary =
          native.labels?.[LANDO_DATA_ROOT_LABEL] === undefined && appRoot !== undefined
            ? yield* registry.resourceOwnership?.(ProviderId.make(provider.id), appRoot) ??
                Effect.succeed(undefined)
            : undefined;
        const receipts = (yield* adoptionReceiptsFromSummary(summary, provider)).filter(
          (receipt) =>
            receipt.appRoot === appRoot && receipt.providerId === provider.id && receipt.appId === app,
        );
        return decideDataRootOwnership(native, { dataRoot, receipts }) === "owned";
      });
      const listServices = (provider: RuntimeProviderShape) =>
        provider.list({ includeScratch: true, includeUnplanned: true }).pipe(
          Effect.flatMap((services) =>
            Effect.filter(services, (service) =>
              scratchIdFromLabels(service.labels, String(service.app)) === undefined
                ? Effect.succeed(false)
                : owns({
                    provider,
                    appRoot: service.appRoot,
                    app: service.app,
                    native: {
                      kind: "container",
                      nativeName: service.nativeName ?? "",
                      nativeId: service.containerId,
                      labels: service.labels,
                    },
                  }),
            ),
          ),
        );
      const listVolumes = (provider: RuntimeProviderShape) =>
        provider.listVolumes({ labels: { [SCRATCH_LABEL]: "TRUE" } }).pipe(
          Effect.flatMap((volumes) =>
            Effect.filter(volumes, (volume) =>
              scratchIdFromLabels(volume.labels) === undefined
                ? Effect.succeed(false)
                : owns({
                    provider,
                    appRoot: volume.identity?.ownerRoot,
                    app: volume.ref.app,
                    native: {
                      kind: "volume",
                      nativeName: volume.identity?.nativeName ?? volume.ref.store,
                      volumeInstance: volume.labels?.[VOLUME_INSTANCE_LABEL],
                      labels: volume.labels,
                    },
                  }),
            ),
          ),
        );

      const loadResources = Effect.fn("ScratchResourceScanner.loadResources")(
        function* (scope: ScratchOrphanScope | undefined) {
          const ids = yield* registry.list;
          return yield* Effect.forEach(
            [...new Set(ids)].filter((id) => !scope?.recordOnlyProviders?.has(id)),
            (id) =>
              Effect.gen(function* () {
                const provider = yield* registry.select(id).pipe(
                  Effect.flatMap((selected) =>
                    runtimeOnline(selected).pipe(Effect.map((online) => (online ? selected : undefined))),
                  ),
                  Effect.catchTag("ProviderUnavailableError", () => Effect.succeed(undefined)),
                );
                if (provider === undefined || scope?.recordOnlyProviders?.has(ProviderId.make(provider.id)))
                  return [];
                const proof = scope?.storageFor?.(id);
                if (
                  proof !== undefined &&
                  (provider.id !== proof.providerId ||
                    provider.readEngineIdentity === undefined ||
                    (yield* readCurrentEngine(provider))?.fingerprint !== proof.identity.fingerprint)
                )
                  return yield* unknownStorageRetirement(id);
                const resources = yield* Effect.all(
                  {
                    services: listServices(provider),
                    volumes: listVolumes(provider),
                  },
                  { concurrency: "unbounded" },
                );
                return [{ provider, proof, ...resources }];
              }),
            { concurrency: "unbounded" },
          ).pipe(Effect.map((observations) => observations.flat()));
        },
        mapFailures((cause) =>
          scannerError("gc", "Unable to list labeled scratch provider resources.", cause),
        ),
      );

      const prepareScratch = Effect.fn("ScratchResourceScanner.prepareScratch")(function* (
        id: string,
        keepVolumes: boolean,
        scope?: ScratchOrphanScope,
      ) {
        if (!isLandoScratchSlug(id))
          return {
            stop: Effect.succeed(false),
            destroy: Effect.succeed({ removed: false, skipped: [] }),
            hasServices: false,
          };
        const observations = yield* loadResources(scope);
        const matchesRoot = (root: string | undefined) => scope?.root === undefined || root === scope.root;
        const hasExclusions = (scope?.recordOnlyProviders?.size ?? 0) > 0;
        // A compatibility adapter may see the same store. An unlabeled resource cannot rule out an excluded owner.
        const matchesProvider = (label: string | undefined, providerId: string) =>
          label === undefined ? !hasExclusions : label === providerId;
        const serviceInScope = (service: (typeof observations)[number]["services"][number]) =>
          matchesRoot(service.appRoot) && scratchIdFromLabels(service.labels, service.app) === id;
        const matchesService = (
          service: (typeof observations)[number]["services"][number],
          providerId: string,
        ) =>
          // Legacy creates forwarded authored provider labels; the observer ID only names the adapter.
          !hasExclusions &&
          serviceInScope(service) &&
          service.providerId === providerId &&
          matchesProvider(service.labels?.[PROVIDER_LABEL], providerId);
        const volumeInScope = (volume: (typeof observations)[number]["volumes"][number]) => {
          const root = volume.identity?.ownerRoot ?? volume.labels?.[VOLUME_OWNER_LABEL];
          return (
            !keepVolumes &&
            (root === undefined || matchesRoot(root)) &&
            scratchIdFromLabels(volume.labels, volume.ref.app) === id
          );
        };
        const matchesVolume = (
          volume: (typeof observations)[number]["volumes"][number],
          providerId: string,
        ) => {
          const { labels, identity } = volume;
          const providerLabel = labels?.[PROVIDER_LABEL];
          return labels?.[VOLUME_SELECTOR_LABEL] === undefined
            ? matchesProvider(providerLabel, providerId)
            : (providerLabel === undefined || providerLabel === providerId) &&
                labels[APP_LABEL] === volume.ref.app &&
                (identity === undefined || labels[VOLUME_OWNER_LABEL] === identity.ownerRoot) &&
                coherentVolumeOwnership(labels, providerId);
        };
        const matches = yield* Effect.forEach(observations, ({ provider, proof, services, volumes }) =>
          Effect.forEach(
            volumes.filter((volume) => volumeInScope(volume) && matchesVolume(volume, provider.id)),
            (volume) => {
              const identity = volume.identity;
              return identity === undefined
                ? Effect.fail(
                    scannerError(
                      "gc",
                      `Scratch volume for ${id} is missing generation identity, so it cannot be pruned safely.`,
                      undefined,
                    ),
                  )
                : Effect.succeed({ ref: volume.ref, identity });
            },
          ).pipe(
            Effect.map((validatedVolumes) => ({
              provider,
              proof,
              services: services.filter((service) => matchesService(service, provider.id)),
              volumes: validatedVolumes,
            })),
          ),
        );
        const seenVolumes = new Set<string>();
        const uniqueVolumes = matches.flatMap((match) =>
          match.volumes.flatMap((volume) => {
            const key = JSON.stringify([volume.identity.coordinationKey, volume.identity.generation]);
            if (seenVolumes.has(key)) return [];
            seenVolumes.add(key);
            return [{ match, ...volume }];
          }),
        );
        const stop = Effect.forEach(
          matches,
          ({ provider, proof, services }) =>
            services.length === 0
              ? Effect.succeed([])
              : listServices(provider).pipe(
                  Effect.flatMap((fresh) =>
                    Effect.forEach(
                      fresh.filter(
                        (service) =>
                          service.containerId !== undefined &&
                          matchesService(service, provider.id) &&
                          services.some((candidate) => candidate.containerId === service.containerId),
                      ),
                      (service) => withTeardownStorage(proof, provider.bringDownObserved(service, "remove")),
                      { concurrency: "unbounded" },
                    ),
                  ),
                ),
          { concurrency: "unbounded" },
        ).pipe(
          Effect.map((results) => results.flat().some((result) => result.action === "removed")),
          mapFailures((cause) =>
            scannerError("gc", `Unable to prune provider resources for scratch app ${id}.`, cause),
          ),
        );
        const destroy = Effect.gen(function* () {
          let removed = false;
          const skipped: SkippedScratchResource[] = [];
          for (const [{ provider, proof }, volumes] of Map.groupBy(uniqueVolumes, (volume) => volume.match)) {
            yield* removeExactVolumes(provider, "scratch:gc", volumes, (volume, outcome) => {
              switch (outcome.outcome) {
                case "removed":
                  return Effect.sync(() => {
                    removed = true;
                  });
                case "absent":
                  return Effect.void;
                case "changed":
                  return Effect.sync(() => {
                    skipped.push({
                      appId: AppId.make(id),
                      kind: "volume",
                      resource: volume.identity.nativeName,
                      reason: "volume changed after enumeration",
                    });
                  });
                case "in-use":
                  return Effect.fail(volumeInUseFailure(provider.id, volume.ref, outcome.holders));
                default:
                  return outcome satisfies never;
              }
            }).pipe((body) => withTeardownStorage(proof, body));
          }
          if (scope?.reportUnowned || hasExclusions) {
            const unowned = new Map<string, SkippedScratchResource>();
            const retain = (kind: "container" | "volume", resource: string) =>
              unowned.set(JSON.stringify([kind, resource]), {
                appId: AppId.make(id),
                kind,
                resource,
                reason: scratchProviderUnverified,
              });
            // Check aliases after the owning adapter has acted: duplicate observations of
            // a deleted resource are gone, including across different socket spellings.
            for (const { provider, services, volumes } of observations) {
              if (services.some(serviceInScope)) {
                for (const service of yield* listServices(provider)) {
                  if (
                    service.containerId !== undefined &&
                    serviceInScope(service) &&
                    !matchesService(service, provider.id)
                  )
                    retain("container", service.nativeName ?? service.containerId);
                }
              }
              if (
                scope?.reportUnowned &&
                volumes.some((volume) => volumeInScope(volume) && !matchesVolume(volume, provider.id))
              ) {
                for (const volume of yield* listVolumes(provider)) {
                  if (volumeInScope(volume) && !matchesVolume(volume, provider.id))
                    retain("volume", volume.identity?.nativeName ?? volume.ref.store);
                }
              }
            }
            skipped.push(...unowned.values());
          }
          return { removed, skipped };
        }).pipe(
          mapFailures((cause) => scannerError("gc", `Unable to finish pruning scratch app ${id}.`, cause)),
        );
        return { stop, destroy, hasServices: matches.some(({ services }) => services.length > 0) };
      });
      return ScratchResourceScanner.of({
        prepareScratch,
        pruneScratch: Effect.fn("ScratchResourceScanner.pruneScratch")(function* (id) {
          const prepared = yield* prepareScratch(id, false);
          yield* prepared.stop;
          yield* prepared.destroy;
        }),
        listScratchIds: loadResources(undefined).pipe(
          Effect.map((observations) => {
            const ids = new Set<string>();
            for (const { services, volumes } of observations) {
              for (const service of services) {
                const id = scratchIdFromLabels(service.labels, String(service.app));
                if (id !== undefined) ids.add(id);
              }
              for (const volume of volumes) {
                const id = scratchIdFromLabels(volume.labels);
                if (id !== undefined) ids.add(id);
              }
            }
            return [...ids].sort();
          }),
        ),
      });
    }),
  );
}
