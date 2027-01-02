import { CleanupForgetInstruction, withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AbsolutePath,
  type AppId,
  type OwnedResourcesCleanupResult,
  type ProviderId,
  type ResourceOwnership,
  type VolumeRemovalCounts,
  addVolumeRemovalCounts,
  noVolumesRemoved,
  volumesRemovedAny,
} from "@lando/sdk/schema";
import { type OwnedResourcesCleanupOptions, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import { runAllAndMergeFailures } from "../lifecycle/failure-compensation.ts";
import { forgetOwnedCommand } from "./ownership-recovery-guidance.ts";
import {
  type OwnedCleanupContext,
  type OwnedTeardownDisposition,
  classifyOwnershipRetirement,
} from "./ownership-retirement.ts";

export const prepareOwnedResourceCleanup = Effect.fnUntraced(function* (
  root: AbsolutePath,
  options: OwnedResourcesCleanupOptions,
  prior?: OwnedTeardownDisposition,
) {
  const registry = yield* RuntimeProviderRegistry;
  const evidence = yield* registry.resolveTeardownEvidence(root);
  const ownership = evidence.kind !== "absent" ? (evidence.ownership ?? []) : [];
  const eligible = ownership.flatMap((hints) => {
    const appIds = hints.appIds.filter((id) => !prior?.recordOnly(hints.providerId, id));
    return appIds.length === 0 ? [] : [{ ...hints, appIds }];
  });
  const prepared = yield* prepareOwnedResourceTeardown(
    eligible,
    root,
    options,
    prior === undefined ? undefined : { priorStorage: prior.storageFor },
  );
  yield* prepared.forget;
  const disposition: OwnedTeardownDisposition = {
    recordOnly: (providerId, appId) =>
      prior?.recordOnly(providerId, appId) === true || prepared.recordOnly(providerId, appId),
    storageFor: (providerId) => prior?.storageFor(providerId) ?? prepared.storageFor(providerId),
  };
  return { cleanup: prepared.cleanup, disposition };
});

export const prepareOwnedResourceCleanupFrom = Effect.fnUntraced(function* (
  ownership: ReadonlyArray<ResourceOwnership>,
  root: AbsolutePath,
  options: OwnedResourcesCleanupOptions,
  context?: OwnedCleanupContext,
) {
  const prepared = yield* prepareOwnedResourceTeardown(ownership, root, options, context);
  yield* prepared.forget;
  return prepared.cleanup;
});

export const prepareOwnedResourceTeardown = Effect.fnUntraced(function* (
  ownership: ReadonlyArray<ResourceOwnership>,
  root: AbsolutePath,
  options: OwnedResourcesCleanupOptions,
  context?: OwnedCleanupContext,
) {
  const registry = yield* RuntimeProviderRegistry;
  const providers = yield* Effect.forEach(ownership, (hints) =>
    Effect.gen(function* () {
      const provider = yield* registry.select(hints.providerId);
      const placement = yield* classifyOwnershipRetirement({
        provider,
        hints,
        root,
        context,
      });
      const { storage, recordOnly, canClean, forget } = placement;
      const disposition = { providerId: hints.providerId, ...placement };
      if (!canClean) return { ...disposition, cleanup: undefined };
      const cleanup = provider.cleanupOwnedResources;
      if (cleanup === undefined || !(yield* provider.isAvailable))
        return yield* Effect.fail(
          new ProviderUnavailableError({
            providerId: hints.providerId,
            operation: "cleanupOwnedResources",
            message: "The ownership inventory provider is unavailable or cannot clean up resources.",
            remediation: "Restore the owning provider, then run the same command again.",
          }),
        );
      if ((yield* provider.getStatus).state === "idle")
        return yield* Effect.fail(
          new ProviderUnavailableError({
            providerId: hints.providerId,
            operation: "cleanupOwnedResources",
            message: "The owning runtime is still idle; stored resources could not be inspected or removed.",
            remediation:
              "Inspect the runtime readiness failure with `lando doctor`, then run the same command again.",
          }),
        );
      return {
        ...disposition,
        cleanup: withTeardownStorage(
          storage,
          cleanup(root, {
            ...options,
            // Plain cleanup still needs the foreign IDs to report their retained inventory holdings.
            appIds:
              forget === undefined ? hints.appIds : hints.appIds.filter((id) => !recordOnly.includes(id)),
          }).pipe(
            Effect.provideService(CleanupForgetInstruction, {
              providerId: hints.providerId,
              root,
              command: forgetOwnedCommand({
                providerId: hints.providerId,
                root,
                owner: context?.owner,
                rootExists: context?.rootExists,
              }),
            }),
          ),
        ),
      };
    }),
  );
  const cleanups = providers.flatMap(({ cleanup }) => (cleanup === undefined ? [] : [cleanup]));
  const cleanup = Effect.gen(function* () {
    const result: {
      servicesRemoved: Array<OwnedResourcesCleanupResult["servicesRemoved"][number]>;
      networksRemoved: number;
      volumesRemoved: VolumeRemovalCounts;
      skipped: Array<NonNullable<OwnedResourcesCleanupResult["skipped"]>[number]>;
    } = {
      servicesRemoved: [],
      networksRemoved: 0,
      volumesRemoved: { ...noVolumesRemoved },
      skipped: [],
    };
    yield* runAllAndMergeFailures(
      cleanups.map((cleanup) =>
        cleanup.pipe(
          Effect.flatMap((removed) =>
            Effect.sync(() => {
              result.servicesRemoved.push(...removed.servicesRemoved);
              result.networksRemoved += removed.networksRemoved;
              result.volumesRemoved = addVolumeRemovalCounts(result.volumesRemoved, removed.volumesRemoved);
              result.skipped.push(...(removed.skipped ?? []));
            }),
          ),
        ),
      ),
    );
    const { skipped, ...removed } = result;
    return { ...removed, ...(skipped.length === 0 ? {} : { skipped }) };
  });
  return {
    cleanup,
    hasForeignClaims: providers.some((entry) => entry.hasForeignClaims),
    hasForeignRetirement: providers.some(({ forget }) => forget !== undefined),
    checkForget: Effect.forEach(providers, ({ checkForget }) => checkForget ?? Effect.void, {
      discard: true,
    }),
    forget: Effect.forEach(providers, ({ forget }) => forget ?? Effect.void, { discard: true }),
    recordOnly: (providerId: ProviderId, appId: AppId) =>
      providers.some((entry) => entry.providerId === providerId && entry.recordOnly.includes(appId)),
    preservesArtifacts: (providerId: ProviderId, appId: AppId) =>
      providers.some((entry) => entry.providerId === providerId && entry.preserve.includes(appId)),
    storageFor: (providerId: ProviderId) =>
      providers.find((entry) => entry.providerId === providerId)?.storage,
  };
});

export const ownedCleanupChanged = (result: OwnedResourcesCleanupResult): boolean =>
  result.servicesRemoved.length > 0 || result.networksRemoved > 0 || volumesRemovedAny(result.volumesRemoved);
