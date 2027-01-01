import { type AbsolutePath, ProviderId } from "@lando/sdk/schema";
import { FileSystem, type ProviderRuntimeSnapshot } from "@lando/sdk/services";
import { Effect } from "effect";
import { digest } from "./accelerated-start-record.ts";
import { type PlacementLookup, classifyMissingRoot } from "./missing-root-placement.ts";
import { missingRootSources, readRootInventories } from "./missing-root-sources.ts";

/** Groups observed and recorded leftovers by the app root whose folder no longer exists. */
export const collectMissingAppRoots = Effect.fnUntraced(function* (
  snapshots: readonly ProviderRuntimeSnapshot[],
  placement?: PlacementLookup,
  commandCachesOf?: AbsolutePath,
) {
  const fs = yield* FileSystem;
  const inventories = yield* readRootInventories(snapshots, commandCachesOf);
  for (const source of Object.values(missingRootSources)) yield* source(inventories);
  const { groups, registry, scanFailures, journals, rootRecords } = inventories;
  const results = yield* Effect.forEach(
    [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)),
    Effect.fnUntraced(function* ([root, group]) {
      if (yield* fs.exists(root).pipe(Effect.catch(() => Effect.succeed(true)))) return [];
      const evidence =
        placement === undefined
          ? undefined
          : yield* classifyMissingRoot({ root, providers: group.placementProviders, placement });
      const providers = yield* Effect.forEach(
        group.journals.filter((journal) => journal.targets.length > 0),
        ({ providerId: id, appId, targets }) =>
          registry.select(ProviderId.make(id)).pipe(
            Effect.flatMap((provider) => {
              if (provider.capabilities.fileSyncTargets !== "prepared-volume") return Effect.succeed(true);
              if (provider.prepareRecordedFileSyncDisposal === undefined) return Effect.succeed(false);
              if (provider.inspectRecordedFileSyncDisposal === undefined) return Effect.succeed(true);
              return provider
                .inspectRecordedFileSyncDisposal(
                  { kind: "user", id: appId, root },
                  targets,
                  snapshots.some(
                    (snapshot) =>
                      snapshot.providerId === id && snapshot.runtimeObservation.state === "running",
                  ),
                )
                .pipe(
                  Effect.map(({ supported, identity }) => {
                    group.observations.add(digest([id, appId, identity]));
                    return supported;
                  }),
                );
            }),
            Effect.catch((error) => {
              const providerId = ProviderId.make(id);
              if (scanFailures.has(providerId)) return Effect.succeed(false);
              scanFailures.set(providerId, {
                providerId,
                runtimeObserved: snapshots.some(
                  (snapshot) => snapshot.providerId === id && snapshot.runtimeObservation.state === "running",
                ),
                recordedState: true,
                complete: false,
                message: error.message,
                errorTag: error._tag,
                remediation: error.remediation,
              });
              return Effect.succeed(false);
            }),
          ),
      );
      return [
        {
          root,
          apps: [...group.apps].sort(),
          providers: [...group.providers].sort(),
          appliedState: group.appliedState,
          runtimeObserved: group.runtimeObserved && (evidence?.observed ?? true),
          fileSyncCopiesRemovable: providers.every(Boolean),
          services: [...group.services].sort(),
          dataVolumes: [...group.dataVolumes].sort(),
          cacheVolumes: [...group.cacheVolumes].sort(),
          journals: group.journals,
          ownershipMembers: [...group.ownershipMembers].sort(),
          workerState: group.workerState,
          appCaches: group.appCaches,
          dataIdentity: group.dataIdentity,
          ...(group.recovery === undefined ? {} : { recovery: group.recovery }),
          ...(evidence === undefined || evidence.foreignEngines.length === 0
            ? {}
            : { foreignEngines: evidence.foreignEngines }),
          ...(evidence?.foreignOnly === true ? { foreignOnly: true } : {}),
          ...(evidence === undefined || evidence.unverifiedProviders.length === 0
            ? {}
            : { unverifiedProviders: evidence.unverifiedProviders }),
        },
      ];
    }),
  );
  return {
    candidates: results.flat(),
    unreadableJournals: journals.unreadable,
    unreadableRecords: [...rootRecords.unreadable, ...(inventories.recovery?.unreadable ?? [])],
    unattributableRecords: rootRecords.unattributable,
    dataIdentityRoots: new Set(rootRecords.dataIdentities.map((record) => record.root)),
    journalProviders: new Set(journals.records.map((journal) => journal.providerId)),
    scanFailures,
    identities: new Map(
      [...groups.entries()].map(([root, group]) => [root, digest([...group.observations].sort())]),
    ),
  };
});
