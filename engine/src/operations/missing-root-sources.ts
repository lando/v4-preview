import { type AdoptionReceipt, adoptionReceiptHints } from "@lando/container-runtime/native-ownership";
import { isGlobalScopedVolume, volumeClassFromLabels } from "@lando/container-runtime/volume-classes";
import { isPathWithin } from "@lando/paths";
import { AbsolutePath, AppId, ProviderId, appIdentityKey } from "@lando/sdk/schema";
import {
  PathsService,
  type ProviderRuntimeSnapshot,
  RuntimeProviderRegistry,
  StateStore,
} from "@lando/sdk/services";
import { Effect, Option, Result } from "effect";
import { TeardownProvider } from "../providers/app-placement.ts";
import { acceleratedStartInventory } from "./accelerated-start-inventory.ts";
import { type PendingStart, digest } from "./accelerated-start-record.ts";
import { appRootIdentityKey } from "./app-root-identity.ts";
import { currentDataRoot, localAppliedRecord, scopeRuntimeSnapshot } from "./data-root-scope.ts";
import type { MissingAppRoot, MissingRootScan } from "./missing-app-root-schema.ts";
import { enumerateCommandCaches, enumerateRootRecords } from "./missing-root-records.ts";
import { readRootRecovery } from "./missing-root-recovery.ts";

interface RootGroup {
  apps: Set<AppId>;
  providers: Set<ProviderId>;
  /** Providers whose engine records classify this root; host records alone never do. */
  placementProviders: Set<ProviderId>;
  appliedState: boolean;
  runtimeObserved: boolean;
  services: Set<string>;
  dataVolumes: Set<string>;
  cacheVolumes: Set<string>;
  journals: PendingStart[];
  ownershipMembers: Set<string>;
  workerState: boolean;
  appCaches: boolean;
  dataIdentity: boolean;
  recovery?: MissingAppRoot["recovery"];
  observations: Set<string>;
}

const makeRootGroups = () => {
  const groups = new Map<AbsolutePath, RootGroup>();
  const groupFor = (
    root: AbsolutePath,
    app: AppId,
    providerId: ProviderId | undefined,
    runtimeObserved: boolean,
    placement = true,
  ) => {
    let group = groups.get(root);
    if (group === undefined) {
      group = {
        apps: new Set(),
        providers: new Set(),
        placementProviders: new Set(),
        appliedState: false,
        runtimeObserved: true,
        services: new Set(),
        dataVolumes: new Set(),
        cacheVolumes: new Set(),
        journals: [],
        ownershipMembers: new Set(),
        workerState: false,
        appCaches: false,
        dataIdentity: false,
        observations: new Set(),
      };
      groups.set(root, group);
    }
    group.apps.add(app);
    if (providerId !== undefined) {
      group.providers.add(providerId);
      if (placement) group.placementProviders.add(providerId);
    }
    group.runtimeObserved &&= runtimeObserved;
    return group;
  };
  return { groups, groupFor };
};

/** Reads every inventory once, so the sources below only attribute what it holds to app roots. */
export const readRootInventories = Effect.fnUntraced(function* (
  snapshots: readonly ProviderRuntimeSnapshot[],
  commandCachesOf?: AbsolutePath,
) {
  const registry = yield* RuntimeProviderRegistry;
  const dataRoot = yield* currentDataRoot;
  const receipts: AdoptionReceipt[] = [];
  const scanFailures = new Map<ProviderId, typeof MissingRootScan.Type>();
  const candidateRoots = new Set<string>();
  for (const snapshot of snapshots) {
    for (const plan of snapshot.appliedPlans) {
      if (plan.identity?.appRoot !== undefined) candidateRoots.add(plan.identity.appRoot);
    }
    for (const service of snapshot.services) {
      if (service.appRoot !== undefined) candidateRoots.add(service.appRoot);
    }
    for (const volume of snapshot.volumes) {
      if (volume.identity?.ownerRoot !== undefined) candidateRoots.add(volume.identity.ownerRoot);
    }
  }
  if (registry.resourceOwnership !== undefined) {
    for (const root of [...candidateRoots].sort()) {
      for (const snapshot of snapshots) {
        const ownership = yield* registry
          .resourceOwnership(snapshot.providerId, AbsolutePath.make(root))
          .pipe(Effect.result);
        if (Result.isFailure(ownership)) {
          if (scanFailures.has(snapshot.providerId)) continue;
          scanFailures.set(snapshot.providerId, {
            providerId: snapshot.providerId,
            runtimeObserved: snapshot.runtimeObservation.state === "running",
            recordedState: true,
            complete: false,
            message: ownership.failure.message,
            errorTag: ownership.failure._tag,
            remediation: `Resolve the resource ownership inventory read failure. ${ownership.failure.remediation}`,
          });
        } else {
          receipts.push(...adoptionReceiptHints(ownership.success));
        }
      }
    }
  }
  const store = yield* Effect.serviceOption(StateStore);
  const selected = yield* TeardownProvider;
  const journals = Option.isNone(store)
    ? { records: [], unreadable: [] }
    : yield* acceleratedStartInventory.pipe(Effect.provideService(StateStore, store.value));
  return {
    ...makeRootGroups(),
    registry,
    dataRoot,
    paths: yield* PathsService,
    selected,
    snapshots,
    scoped: snapshots.map((snapshot) =>
      scopeRuntimeSnapshot(
        snapshot,
        dataRoot,
        receipts.filter((receipt) => receipt.providerId === snapshot.providerId),
      ),
    ),
    journals,
    rootRecords: yield* enumerateRootRecords(),
    recovery: selected === undefined ? yield* readRootRecovery(commandCachesOf) : undefined,
    commandCachesOf,
    scanFailures,
  };
});

type RootInventories = Effect.Success<ReturnType<typeof readRootInventories>>;

const isObserved = (snapshot: ProviderRuntimeSnapshot): boolean =>
  snapshot.runtimeObservation.state === "running";

/**
 * Every way `apps:gc` learns of an app root, run in this order. A durable store that outlives its
 * app names the source that finds it in `scripts/persisted-stores/internal-stores.ts`.
 */
export const missingRootSources = {
  appliedState: ({ scoped, dataRoot, groupFor }: RootInventories) =>
    Effect.sync(() => {
      for (const snapshot of scoped) {
        for (const plan of snapshot.appliedPlans) {
          // Teardown only targets plans by their recorded identity, so report nothing it cannot act on.
          if (
            plan.identity === undefined ||
            !localAppliedRecord(plan, dataRoot) ||
            plan.id === "global" ||
            plan.extensions["@lando/core/scratch"] !== undefined
          )
            continue;
          const group = groupFor(plan.identity.appRoot, plan.id, snapshot.providerId, isObserved(snapshot));
          group.appliedState = true;
          group.observations.add(digest(plan));
        }
      }
    }),
  runtimeResources: ({ scoped, groupFor }: RootInventories) =>
    Effect.sync(() => {
      for (const snapshot of scoped) {
        const snapshotObserved = isObserved(snapshot);
        for (const service of snapshot.services) {
          if (
            service.containerId === undefined ||
            service.appRoot === undefined ||
            service.app === "global" ||
            service.labels?.["dev.lando.scratch"] === "TRUE"
          )
            continue;
          const group = groupFor(service.appRoot, service.app, snapshot.providerId, snapshotObserved);
          group.services.add(`${service.app}/${service.service}`);
          group.observations.add(digest(service));
        }
        for (const volume of snapshot.volumes) {
          if (
            volume.identity === undefined ||
            volume.ref.app === "global" ||
            isGlobalScopedVolume(volume.labels) ||
            volume.labels?.["dev.lando.scratch"] === "TRUE"
          )
            continue;
          const group = groupFor(
            volume.identity.ownerRoot,
            volume.ref.app,
            snapshot.providerId,
            snapshotObserved,
          );
          const names =
            volumeClassFromLabels(volume.labels) === "cache" ? group.cacheVolumes : group.dataVolumes;
          names.add(volume.identity.nativeName);
          group.observations.add(digest(volume));
        }
      }
    }),
  startJournals: ({ journals, selected, snapshots, groupFor }: RootInventories) =>
    Effect.sync(() => {
      for (const { path, remediation: _remediation, ...journal } of journals.records) {
        if (journal.appId === "global" || (selected !== undefined && selected !== journal.providerId))
          continue;
        // The filename binds app kind and root; scratch journals cannot claim a user root.
        if (!path.endsWith(`${digest(appRootIdentityKey({ kind: "user" }, journal.appRoot))}.json`)) continue;
        const observed =
          snapshots.find((snapshot) => snapshot.providerId === journal.providerId)?.runtimeObservation
            .state === "running";
        groupFor(
          AbsolutePath.make(journal.appRoot),
          AppId.make(journal.appId),
          ProviderId.make(journal.providerId),
          observed,
        ).journals.push(journal);
      }
    }),
  resourceOwnership: Effect.fnUntraced(function* (inventories: RootInventories) {
    const { snapshots, selected, registry, paths, scanFailures, groupFor } = inventories;
    const claimable = (root: AbsolutePath) =>
      root !== paths.globalAppRoot && !isPathWithin(paths.scratchDir, root);
    const observedByProvider = new Map(
      snapshots.map((snapshot) => [snapshot.providerId, isObserved(snapshot)]),
    );
    for (const providerId of [...new Set(snapshots.map((snapshot) => snapshot.providerId))]) {
      if (selected !== undefined && selected !== providerId) continue;
      const listed =
        registry.listResourceOwnership === undefined
          ? undefined
          : yield* registry.listResourceOwnership(providerId).pipe(Effect.result);
      if (listed === undefined || Result.isFailure(listed)) {
        const recorded =
          listed !== undefined ||
          (yield* (registry.hasRecordedOwnership?.(providerId) ?? Effect.succeed(false)).pipe(
            Effect.catch(() => Effect.succeed(true)),
          ));
        if (recorded && !scanFailures.has(providerId))
          scanFailures.set(providerId, {
            providerId,
            runtimeObserved: observedByProvider.get(providerId) ?? false,
            recordedState: true,
            complete: false,
            message:
              listed === undefined
                ? "Provider ownership inventories cannot be enumerated by this registry."
                : listed.failure.message,
            ...(listed === undefined
              ? {}
              : { errorTag: listed.failure._tag, remediation: listed.failure.remediation }),
          });
        continue;
      }
      for (const ownership of listed.success) {
        // Every app shares a global cache, so an app's record of one is not a leftover of its folder.
        const sharedCaches = new Set(
          (ownership.members ?? []).flatMap((member) =>
            member.volumeClass === "cache" && member.volumeScope === "global" ? [member.nativeName] : [],
          ),
        );
        const members = (ownership.members ?? []).filter(
          (member) => member.kind !== "volume" || !sharedCaches.has(member.nativeName),
        );
        if (members.length === 0 && (ownership.members ?? []).length > 0) continue;
        const apps = [...new Set([...ownership.appIds, ...members.map((member) => member.appId)])].filter(
          (app) => app !== "global",
        );
        // A scratch or otherwise foreign owner key is not a user root's inventory.
        if (apps.length === 0 || ownership.ownerKey !== appIdentityKey("owner", ownership.appRoot)) continue;
        if (!claimable(ownership.appRoot)) continue;
        for (const app of apps) {
          const group = groupFor(
            ownership.appRoot,
            app,
            providerId,
            observedByProvider.get(providerId) ?? false,
          );
          for (const member of members) group.ownershipMembers.add(`${member.kind}:${member.nativeName}`);
          group.observations.add(digest(ownership));
        }
      }
    }
  }),
  workerState: ({ rootRecords, selected, groupFor }: RootInventories) =>
    Effect.sync(() => {
      for (const worker of rootRecords.workers) {
        if (worker.retained === "held") continue;
        if (selected !== undefined && worker.providerId !== selected) continue;
        const group = groupFor(worker.root, worker.appId, worker.providerId, true, false);
        group.workerState = true;
        group.observations.add(digest(worker));
      }
    }),
  /** Only a sweep of every provider removes app caches, so a scoped one does not report them. */
  commandCaches: Effect.fnUntraced(function* ({ selected, commandCachesOf, groupFor }: RootInventories) {
    if (selected !== undefined) return;
    for (const cache of yield* enumerateCommandCaches(commandCachesOf)) {
      const group = groupFor(cache.root, cache.appId, undefined, true, false);
      group.appCaches = true;
      group.observations.add(digest(cache));
    }
  }),
  // A checkpoint can span providers and host files. A scoped run cannot authorize its removal.
  recovery: ({ recovery, groupFor }: RootInventories) =>
    Effect.sync(() => {
      for (const record of recovery?.records ?? []) {
        for (const app of record.apps) {
          const group = groupFor(record.root, app, undefined, true, false);
          group.recovery = record.recovery;
          group.observations.add(record.recovery.approval);
        }
      }
    }),
  /** After every provider source: a provider-scoped sweep notes the record only on a root another source found. */
  dataIdentity: ({ rootRecords, selected, groups, groupFor }: RootInventories) =>
    Effect.sync(() => {
      for (const identity of rootRecords.dataIdentities) {
        const group =
          selected === undefined
            ? groupFor(identity.root, identity.appId, undefined, true, false)
            : groups.get(identity.root);
        if (group === undefined) continue;
        group.dataIdentity = true;
        group.observations.add(digest(identity));
      }
    }),
  /** Removed with the app caches, and last because its app id is only a guess when nothing else found the root. */
  configUpgrades: ({ rootRecords, selected, groups, groupFor }: RootInventories) =>
    Effect.sync(() => {
      if (selected !== undefined) return;
      for (const record of rootRecords.configUpgrades) {
        const group = groups.get(record.root) ?? groupFor(record.root, record.appId, undefined, true, false);
        group.appCaches = true;
        group.observations.add(digest(record));
      }
    }),
};

export type MissingRootSource = keyof typeof missingRootSources;
