import { type AdoptionReceipt, adoptionReceiptsFromSummary } from "@lando/container-runtime/native-ownership";
import { isGlobalScopedVolume, volumeClassFromLabels } from "@lando/container-runtime/volume-classes";
import { isPathWithin } from "@lando/paths";
import { AbsolutePath, AppId, ProviderId, appIdentityKey } from "@lando/sdk/schema";
import {
  FileSystem,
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
import type { MissingRootScan } from "./missing-app-root-schema.ts";
import { type PlacementLookup, classifyMissingRoot } from "./missing-root-placement.ts";
import { enumerateRootRecords } from "./missing-root-records.ts";

/** Groups observed and recorded leftovers by the app root whose folder no longer exists. */
export const collectMissingAppRoots = Effect.fnUntraced(function* (
  snapshots: readonly ProviderRuntimeSnapshot[],
  placement?: PlacementLookup,
) {
  const fs = yield* FileSystem;
  const groups = new Map<
    AbsolutePath,
    {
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
      dataIdentity: boolean;
      observations: Set<string>;
    }
  >();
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
          receipts.push(...adoptionReceiptsFromSummary(ownership.success));
        }
      }
    }
  }
  for (const snapshot of snapshots.map((snapshot) =>
    scopeRuntimeSnapshot(
      snapshot,
      dataRoot,
      receipts.filter((receipt) => receipt.providerId === snapshot.providerId),
    ),
  )) {
    const snapshotObserved = snapshot.runtimeObservation.state === "running";
    for (const plan of snapshot.appliedPlans) {
      // Teardown only targets plans by their recorded identity, so report nothing it cannot act on.
      if (
        plan.identity === undefined ||
        !localAppliedRecord(plan, dataRoot) ||
        plan.id === "global" ||
        plan.extensions["@lando/core/scratch"] !== undefined
      )
        continue;
      const group = groupFor(plan.identity.appRoot, plan.id, snapshot.providerId, snapshotObserved);
      group.appliedState = true;
      group.observations.add(digest(plan));
    }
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
      const names = volumeClassFromLabels(volume.labels) === "cache" ? group.cacheVolumes : group.dataVolumes;
      names.add(volume.identity.nativeName);
      group.observations.add(digest(volume));
    }
  }
  const store = yield* Effect.serviceOption(StateStore);
  const selected = yield* TeardownProvider;
  const journals = Option.isNone(store)
    ? { records: [], unreadable: [] }
    : yield* acceleratedStartInventory.pipe(Effect.provideService(StateStore, store.value));
  for (const { path, remediation: _remediation, ...journal } of journals.records) {
    if (journal.appId === "global" || (selected !== undefined && selected !== journal.providerId)) continue;
    // The filename binds app kind and root; scratch journals cannot claim a user root.
    if (!path.endsWith(`${digest(appRootIdentityKey({ kind: "user" }, journal.appRoot))}.json`)) continue;
    const observed =
      snapshots.find((snapshot) => snapshot.providerId === journal.providerId)?.runtimeObservation.state ===
      "running";
    groupFor(
      AbsolutePath.make(journal.appRoot),
      AppId.make(journal.appId),
      ProviderId.make(journal.providerId),
      observed,
    ).journals.push(journal);
  }
  // Ownership hints, worker state, and data-identity records can be the only
  // state a deleted folder leaves; enumerate them so the root still surfaces.
  const paths = yield* PathsService;
  const claimable = (root: AbsolutePath) =>
    root !== paths.globalAppRoot && !isPathWithin(paths.scratchDir, root);
  const observedByProvider = new Map(
    snapshots.map((snapshot) => [snapshot.providerId, snapshot.runtimeObservation.state === "running"]),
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
  const rootRecords = yield* enumerateRootRecords();
  for (const worker of rootRecords.workers) {
    if (selected !== undefined && worker.providerId !== selected) continue;
    const group = groupFor(worker.root, worker.appId, worker.providerId, true, false);
    group.workerState = true;
    group.observations.add(digest(worker));
  }
  const dataIdentityRoots = new Set(rootRecords.dataIdentities.map((record) => record.root));
  for (const identity of rootRecords.dataIdentities) {
    const group =
      selected === undefined
        ? groupFor(identity.root, identity.appId, undefined, true, false)
        : groups.get(identity.root);
    if (group === undefined) continue;
    group.dataIdentity = true;
    group.observations.add(digest(identity));
  }
  const results = yield* Effect.forEach(
    [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)),
    Effect.fnUntraced(function* ([root, group]) {
      if (yield* fs.exists(root).pipe(Effect.catch(() => Effect.succeed(true)))) return [];
      const evidence =
        placement === undefined
          ? undefined
          : yield* classifyMissingRoot({ root, providers: group.placementProviders, placement });
      const providers = yield* Effect.forEach(
        [
          ...new Set(
            group.journals
              .filter((journal) => journal.targets.length > 0)
              .map((journal) => journal.providerId),
          ),
        ],
        (id) =>
          registry.select(ProviderId.make(id)).pipe(
            Effect.map((provider) => provider.capabilities.fileSyncTargets !== "prepared-volume"),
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
          dataIdentity: group.dataIdentity,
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
    unreadableRecords: rootRecords.unreadable,
    unattributableRecords: rootRecords.unattributable,
    dataIdentityRoots,
    journalProviders: new Set(journals.records.map((journal) => journal.providerId)),
    scanFailures,
    identities: new Map(
      [...groups.entries()].map(([root, group]) => [root, digest([...group.observations].sort())]),
    ),
  };
});
