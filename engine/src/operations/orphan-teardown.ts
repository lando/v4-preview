import { withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import {
  isGlobalScopedVolume,
  teardownVolumeClasses,
  volumeClassFromLabels,
} from "@lando/container-runtime/volume-classes";
import { orDieWithRole } from "@lando/sdk/command-result";
import {
  type AppLockTimeoutError,
  type AppResolveError,
  type AppliedStateVersionError,
  ProviderUnavailableError,
  type StateStoreError,
} from "@lando/sdk/errors";
import { commandWarningEvent } from "@lando/sdk/events";
import type {
  AbsolutePath,
  AppPlanBase,
  AppRef,
  ContainerBringDownReceipt,
  OwnedResourcesCleanupResult,
  ServiceShutdownObservation,
  VolumeRemovalCounts,
} from "@lando/sdk/schema";
import { addVolumeRemovalCounts, noVolumesRemoved } from "@lando/sdk/schema";
import {
  type AppliedOrphanGroup,
  EventService,
  type PathsService,
  type ProviderError,
  type ProviderSelectionError,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import type { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { DateTime, Effect, Option } from "effect";

import { removeExactVolumes, volumeInUseFailure } from "../lifecycle/volume-removal.ts";
import { TeardownProvider } from "../providers/app-placement.ts";
import { appLockTarget, withAppMutationLock } from "./app-mutation-lock.ts";
import { cleanupAppWorkers } from "./destroy-provider.ts";
import { ownedCleanupChanged, prepareOwnedResourceCleanup } from "./owned-resource-teardown.ts";
import { type OwnedTeardownDisposition, unknownStorageRetirement } from "./ownership-retirement.ts";
import { withShutdownObservations } from "./shutdown-observations.ts";

/** A damaged or newer-format applied record protects its app's resources from the sweep. */
export const isProtectedAppliedState = <E extends { readonly _tag: string }>(
  error: E,
): error is Extract<E, ProviderUnavailableError | AppliedStateVersionError> =>
  error._tag === "AppliedStateVersionError" ||
  (error instanceof ProviderUnavailableError && error.operation === "applied-state.read");

export interface OrphanTeardownOptions {
  /** Remove the data volumes recorded against the root. */
  readonly volumes: boolean;
  /** Remove the cache volumes recorded against the root. */
  readonly purgeCaches: boolean;
}

export interface OrphanTeardownResult {
  readonly app: string;
  /** Exactly the services whose container the provider stopped and removed. */
  readonly services: ReadonlyArray<string>;
  readonly containers: readonly ContainerBringDownReceipt[];
  readonly volumesRemoved: VolumeRemovalCounts;
  readonly ownedChanged: boolean;
  /** App IDs whose observed containers were torn down, not owners with only volume evidence. */
  readonly verifiedWorkerApps: readonly string[];
  /** Resources left in place and why; omitted when nothing was skipped. */
  readonly skipped?: OwnedResourcesCleanupResult["skipped"];
  /** Provider-contributed shutdown facts; omitted when no removal supplied observations. */
  readonly shutdownObservations?: readonly ServiceShutdownObservation[];
}

export type OrphanTeardownError =
  | AppResolveError
  | ProviderError
  | ProviderSelectionError
  | AppLockTimeoutError
  | StateStoreError;

const now = () => DateTime.nowUnsafe();

/**
 * `RuntimeProviderRegistry.select` resolves a provider from `plan.provider` alone, and the app
 * mutation lock is keyed on the app being torn down, so an orphan group still needs a plan-shaped
 * value for both even though no plan survives. It describes no resources: every container and
 * volume here is acted on by the identity the provider itself observed.
 */
export const orphanSelectionPlan = (group: AppliedOrphanGroup, root: AbsolutePath): AppPlanBase => ({
  id: group.appId,
  name: String(group.appId),
  slug: String(group.appId),
  root,
  provider: group.providerId,
  services: {},
  routes: [],
  stores: [],
  fileSync: [],
  metadata: { resolvedAt: now(), source: "orphan-teardown", runtime: 4 },
  extensions: {},
});

/** JSON preserves separate resource identities even when their names contain commas. */
const orphanGroupResources = (group: AppliedOrphanGroup, includeVolumes: boolean): string => {
  const identities = new Map<string, { readonly kind: "container" | "volume"; readonly id: string }>();
  const add = (kind: "container" | "volume", id: string): void => {
    identities.set(`${kind}\u0000${id}`, { kind, id });
  };
  for (const service of group.services)
    add("container", service.containerId ?? service.nativeName ?? String(service.service));
  if (includeVolumes)
    for (const volume of group.volumes) add("volume", volume.identity?.nativeName ?? volume.ref.store);
  const sorted = [...identities.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, identity]) => identity);
  return JSON.stringify(sorted);
};

export const publishProtectedOrphanWarning = Effect.fnUntraced(function* (
  group: AppliedOrphanGroup,
  error: AppliedStateVersionError | ProviderUnavailableError,
  includeVolumes: boolean,
) {
  const events = yield* Effect.serviceOption(EventService);
  if (Option.isNone(events)) return;
  yield* events.value
    .publish(
      commandWarningEvent(
        {
          code: "LANDO_RESOURCES_SKIPPED",
          message: `Skipped resources for app ${group.appId}: ${error.message}`,
          remediation: error.remediation,
          context: {
            app: String(group.appId),
            provider: String(group.providerId),
            resources: orphanGroupResources(group, includeVolumes),
          },
        },
        now(),
      ),
    )
    .pipe(orDieWithRole("cleanup"));
});

/**
 * Removes the runtime resources recorded against an app root that no applied plan accounts for.
 * Containers and volumes alike go by observed identity, never through provider state looked up by
 * app id, so the caller reports exactly what went away and nothing else.
 */
export const tearDownOrphans = Effect.fnUntraced(function* (input: {
  readonly root: AbsolutePath;
  readonly groups: ReadonlyArray<AppliedOrphanGroup>;
  readonly options: OrphanTeardownOptions;
  readonly ownedCleanup?: Effect.Effect<OwnedResourcesCleanupResult, ProviderError>;
  readonly disposition?: OwnedTeardownDisposition;
  readonly preservesWorkers?: (owner: Pick<AppRef, "id" | "root">) => boolean;
}): Effect.fn.Return<
  OrphanTeardownResult,
  OrphanTeardownError,
  RuntimeProviderRegistry | PathsService | PrivateFileAccessService
> {
  return yield* withAppMutationLock(
    { id: input.groups[0]?.appId ?? input.root, root: input.root },
    Effect.gen(function* () {
      const registry = yield* RuntimeProviderRegistry;
      // The app's workers may serve another provider, so a scoped destroy retires them by record.
      const scopedProvider = yield* TeardownProvider;
      const { cleanup, disposition } =
        input.ownedCleanup === undefined
          ? yield* prepareOwnedResourceCleanup(input.root, input.options, input.disposition)
          : { cleanup: input.ownedCleanup, disposition: input.disposition };
      const removeVolumes = input.options.volumes || input.options.purgeCaches;
      const volumeClasses = teardownVolumeClasses(input.options);
      const services: string[] = [];
      const verifiedWorkerApps = new Set<string>();
      const containers: ContainerBringDownReceipt[] = [];
      const observationSources: Array<readonly ServiceShutdownObservation[] | undefined> = [];
      const volumesRemoved: { data: number; cache: number } = { ...noVolumesRemoved };
      const skipped: Array<NonNullable<OwnedResourcesCleanupResult["skipped"]>[number]> = [];
      for (const group of input.groups) {
        if (disposition?.recordOnly(group.providerId, group.appId)) continue;
        const proof = disposition?.storageFor(group.providerId);
        const plan = orphanSelectionPlan(group, input.root);
        const ref = { id: group.appId, root: input.root };
        let retainWorkers = false;
        yield* withAppMutationLock(
          appLockTarget(plan),
          Effect.gen(function* () {
            const provider = yield* registry.select(plan);
            if (proof !== undefined && provider.readEngineIdentity === undefined)
              return yield* unknownStorageRetirement(group.providerId);
            for (const service of group.services) {
              const { shutdownObservations, ...receipt } = yield* provider.bringDownObserved(
                service,
                "remove",
              );
              observationSources.push(shutdownObservations);
              containers.push(receipt);
              if (receipt.action === "removed") services.push(String(service.service));
            }
            if (group.services.length > 0) verifiedWorkerApps.add(group.appId);
            if (!removeVolumes) return;
            const candidates = group.volumes.flatMap((volume) => {
              if (volume.identity === undefined) return [];
              const volumeClass = volumeClassFromLabels(volume.labels);
              if (volumeClass === "data" && isGlobalScopedVolume(volume.labels)) return [];
              return volumeClasses.includes(volumeClass)
                ? [{ ref: volume.ref, identity: volume.identity, volumeClass }]
                : [];
            });
            if (candidates.length === 0) return;
            yield* removeExactVolumes(provider, "destroy", candidates, (candidate, outcome) => {
              switch (outcome.outcome) {
                case "removed":
                  return Effect.sync(() => {
                    volumesRemoved[candidate.volumeClass] += 1;
                  });
                case "absent":
                  return Effect.void;
                case "changed":
                  return Effect.sync(() => {
                    skipped.push({
                      appId: group.appId,
                      kind: "volume",
                      resource: candidate.identity.nativeName,
                      reason: "volume changed after enumeration",
                    });
                  });
                case "in-use":
                  return Effect.fail(volumeInUseFailure(provider.id, candidate.ref, outcome.holders));
                default:
                  return outcome satisfies never;
              }
            });
          }).pipe(
            (body) => withTeardownStorage(proof, body),
            Effect.tapError((error) =>
              Effect.sync(() => {
                retainWorkers =
                  (error instanceof ProviderUnavailableError && error.operation === "storage-identity") ||
                  isProtectedAppliedState(error);
              }),
            ),
            Effect.ensuring(
              Effect.suspend(() =>
                retainWorkers || scopedProvider !== undefined || input.preservesWorkers?.(ref)
                  ? Effect.void
                  : cleanupAppWorkers(ref, "retire"),
              ),
            ),
          ),
        ).pipe(
          Effect.catchIf(isProtectedAppliedState, (error) => {
            const removed = new Set(
              containers.flatMap(({ action, containerId }) => (action === "removed" ? [containerId] : [])),
            );
            for (const { containerId, nativeName, service } of group.services)
              if (containerId === undefined || !removed.has(containerId))
                skipped.push({
                  appId: group.appId,
                  kind: "container",
                  resource: nativeName ?? containerId ?? String(service),
                  reason: error.message,
                  errorTag: error._tag,
                  remediation: error.remediation,
                });
            return publishProtectedOrphanWarning(group, error, removeVolumes);
          }),
        );
      }
      const owned = yield* cleanup;
      skipped.push(...(owned.skipped ?? []));
      return withShutdownObservations(
        {
          app: String(input.groups[0]?.appId ?? ""),
          services: [...new Set([...services, ...owned.servicesRemoved])],
          containers,
          volumesRemoved: addVolumeRemovalCounts(volumesRemoved, owned.volumesRemoved),
          ownedChanged: ownedCleanupChanged(owned),
          verifiedWorkerApps: [...verifiedWorkerApps],
          ...(skipped.length === 0 ? {} : { skipped }),
        },
        ...observationSources,
      );
    }),
  );
});
