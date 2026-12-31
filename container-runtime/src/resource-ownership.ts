import { mapFailures } from "@lando/sdk/command-result";
import { type ProviderInternalError, ProviderUnavailableError, StateStoreError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import {
  type AbsolutePath,
  type AppId,
  type AppPlanBase,
  type EngineIdentity,
  ProviderId,
  type ResourceOwnership,
  planAppIdentity,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import {
  type ForeignRecordRelease,
  foreignGroups,
  forgetEngineGroup,
  forgetForeignGroups,
  groupAppIds,
  mergePlanGroups,
  ownedGroups,
  recordGroupAdoption,
  retireGroupResource,
} from "./resource-ownership-groups.ts";
import {
  type AdoptionBatch,
  ResourceOwnershipInventory as Inventory,
  type InventoryGroup,
  type OwnedResource,
  RESOURCE_OWNERSHIP_NAMESPACE,
  RESOURCE_OWNERSHIP_VERSION,
  type ResourceInventory,
  inventoryResources,
  ownershipFailure,
  resourcesForPlan,
  validate,
} from "./resource-ownership-inventory.ts";
import { migrateLegacyInventory } from "./resource-ownership-migration.ts";
import { makeUnchangedWriteCheck } from "./unchanged-state-write.ts";

export {
  OwnedResource,
  RESOURCE_OWNERSHIP_VERSION,
  type ResourceInventory,
  ResourceOwnershipInventory,
  ownershipFailure,
} from "./resource-ownership-inventory.ts";

const inventoryKey = (root: AbsolutePath) => `${planAppIdentity({ root }).ownerKey}.json`;

type OwnedInventory = {
  readonly resources: OwnedResource[];
  readonly adoptions: AdoptionBatch[];
};

export const makeResourceOwnershipStore = (
  providerId: string,
  state?: PluginStateStore,
  engine?: EngineIdentity,
  exact?: {
    readonly confirm?: Effect.Effect<void, ProviderUnavailableError | ProviderInternalError>;
  },
) => {
  const binding = exact === undefined ? "legacy" : "exact";
  const writes = makeUnchangedWriteCheck(Inventory);
  const open = (key: string) =>
    state === undefined
      ? Effect.fail(ownershipFailure(providerId))
      : state
          .open({
            namespace: RESOURCE_OWNERSHIP_NAMESPACE,
            key,
            schema: Inventory,
            version: RESOURCE_OWNERSHIP_VERSION,
            codec: "json",
            mode: 0o600,
            lock: "advisory",
            onCorrupt: "fail",
            onVersionMismatch: (raw, version): ResourceInventory => {
              if (version === 4) return writes.migrated(Schema.decodeUnknownSync(Inventory)(raw));
              if (version === 1 || version === 2 || version === 3)
                return writes.migrated(migrateLegacyInventory(raw));
              throw new StateStoreError({
                reason: "version",
                operation: "resource-ownership",
                cause: version,
                remediation:
                  "Upgrade Lando or clear the resource-ownership state written by an incompatible build.",
              });
            },
          })
          .pipe(mapFailures((cause) => ownershipFailure(providerId, cause)));
  const loadRecord = Effect.fn("ResourceOwnership.loadRecord")(function* (key: string, root?: AbsolutePath) {
    const bucket = yield* open(key);
    const value = yield* bucket.get.pipe(mapFailures((cause) => ownershipFailure(providerId, cause)));
    return yield* Effect.try({
      try: () => {
        if (value === null) return undefined;
        if (inventoryKey(value.appRoot) !== key) throw ownershipFailure(providerId);
        return validate(value, root ?? value.appRoot, providerId);
      },
      catch: (cause) => ownershipFailure(providerId, cause),
    });
  });
  const load = (root: AbsolutePath) => loadRecord(inventoryKey(root), root);
  const loadOwned = (root: AbsolutePath) =>
    state === undefined
      ? Effect.succeed<OwnedInventory | undefined>(undefined)
      : load(root).pipe(
          Effect.map((inventory) => {
            if (inventory === undefined) return undefined;
            const owned = ownedGroups(inventory, engine, binding);
            return {
              resources: owned.flatMap((group) => group.resources),
              adoptions: owned.flatMap((group) => group.adoptions ?? []),
            };
          }),
        );
  const loadForeign = (root: AbsolutePath) =>
    state === undefined
      ? Effect.succeed<readonly InventoryGroup[]>([])
      : load(root).pipe(
          Effect.map((inventory) =>
            inventory === undefined ? [] : foreignGroups(inventory, engine, binding),
          ),
        );
  const prepare = Effect.fn("ResourceOwnership.prepare")(function* (
    plan: AppPlanBase,
    previous?: AppPlanBase,
    authorize?: (
      inventory: ResourceInventory | undefined,
    ) => Effect.Effect<EngineIdentity, ProviderUnavailableError | ProviderInternalError>,
  ) {
    const owner = planAppIdentity(plan);
    const root = owner.appRoot;
    if (
      plan.root !== root ||
      owner.ownerKey !== planAppIdentity({ root }).ownerKey ||
      plan.provider !== providerId
    )
      return yield* Effect.fail(ownershipFailure(providerId));
    if (previous !== undefined && previous.root !== root) {
      const previousOwner = planAppIdentity(previous);
      if (
        previous.provider !== providerId ||
        previous.id !== plan.id ||
        previousOwner.appRoot !== previous.root ||
        previousOwner.ownerKey !== planAppIdentity({ root: previous.root }).ownerKey
      )
        return yield* Effect.fail(ownershipFailure(providerId));
      return yield* Effect.fail(
        new ProviderUnavailableError({
          providerId,
          operation: "resource-ownership",
          message: `App name ${plan.name} is still assigned to the project at ${previous.root}. Stopping that project does not release its name.`,
          remediation:
            "Give this project its own `name:` in .lando.local.yml, then run `lando start` again. To release the runtime name instead, run `lando destroy --keep-data` from the other project, only if you intend to tear it down.",
          details: { root: previous.root, app: plan.id, name: plan.name, reason: "name-reserved" },
        }),
      );
    }
    const resources: OwnedResource[] = [];
    for (const attempt of previous === undefined ? [plan] : [previous, plan]) {
      const attemptOwner = planAppIdentity(attempt);
      if (
        attempt.root !== root ||
        attempt.provider !== providerId ||
        attemptOwner.appRoot !== root ||
        attemptOwner.ownerKey !== owner.ownerKey
      )
        return yield* Effect.fail(ownershipFailure(providerId));
      resources.push(...resourcesForPlan(attempt));
    }
    const bucket = yield* open(inventoryKey(root));
    return yield* bucket
      .mutate((current) =>
        Effect.gen(function* () {
          if (current !== null) validate(current, root, providerId);
          const identity = authorize === undefined ? engine : yield* authorize(current ?? undefined);
          const groups = mergePlanGroups({
            groups: current?.groups ?? [],
            engine: identity,
            binding: authorize === undefined ? binding : "exact",
            resources,
            plan,
          });
          const next = {
            appRoot: root,
            ownerKey: owner.ownerKey,
            providerId: plan.provider,
            appIds: groupAppIds(groups),
            groups,
          } satisfies ResourceInventory;
          return writes.unchanged(current, next)
            ? { _tag: "Keep" as const, result: identity }
            : { _tag: "Set" as const, value: next, result: identity };
        }),
      )
      .pipe(
        mapFailures((cause) =>
          cause instanceof StateStoreError ? ownershipFailure(providerId, cause) : cause,
        ),
        Effect.catchDefect((defect) =>
          Schema.is(ProviderUnavailableError)(defect) ? Effect.fail(defect) : Effect.die(defect),
        ),
      );
  });
  const mutateGroups = Effect.fnUntraced(function* <A>(
    root: AbsolutePath,
    absent: A,
    change: (groups: readonly InventoryGroup[]) => {
      readonly groups: readonly InventoryGroup[];
      readonly result: A;
    },
  ) {
    const bucket = yield* open(inventoryKey(root));
    return yield* bucket
      .mutate((current) =>
        Effect.try({
          try: () => {
            if (current === null) return { _tag: "Keep" as const, result: absent };
            validate(current, root, providerId);
            const { groups, result } = change(current.groups);
            if (groups.length === 0) return { _tag: "Remove" as const, result };
            return {
              _tag: "Set" as const,
              value: {
                ...current,
                groups,
                appIds: groupAppIds(groups),
              },
              result,
            };
          },
          catch: (cause) => ownershipFailure(providerId, cause),
        }),
      )
      .pipe(mapFailures((cause) => ownershipFailure(providerId, cause)));
  });
  const retire = Effect.fn("ResourceOwnership.retire")(function* (
    root: AbsolutePath,
    resource: OwnedResource,
  ) {
    if (exact?.confirm !== undefined) yield* exact.confirm;
    yield* mutateGroups(root, undefined, (groups) => ({
      groups: retireGroupResource(groups, resource, engine, binding),
      result: undefined,
    }));
  });

  const forgetForeign = Effect.fn("ResourceOwnership.forgetForeign")(function* (
    root: AbsolutePath,
    appIds: ReadonlyArray<AppId>,
  ) {
    if (engine === undefined) return [];
    return yield* mutateGroups<ForeignRecordRelease[]>(root, [], (groups) => {
      const { groups: remaining, result } = forgetForeignGroups(groups, {
        engine,
        appIds,
        binding: "legacy",
      });
      return {
        groups: remaining,
        result: result.flatMap((entry) =>
          entry.engine === undefined ? [] : [{ engine: entry.engine, resources: entry.resources }],
        ),
      };
    });
  });
  /**
   * Explicit Podman record retirement. `engine` is the freshly read fingerprint to keep, if any.
   * With no verified marker there is no connected group to keep. This reads only local records.
   */
  const forgetUnverifiedStorageRecords = (root: AbsolutePath, appIds: ReadonlyArray<AppId>) =>
    mutateGroups(root, [], (groups) => forgetForeignGroups(groups, { engine, appIds, binding: "exact" }));
  /**
   * Drops every record the store's own engine holds. Used only by an explicit decision to forget an
   * engine, never by cleanup: no resource is inspected, deleted, or claimed removed.
   */
  const forgetEngine = Effect.fn("ResourceOwnership.forgetEngine")(function* (root: AbsolutePath) {
    if (engine === undefined) return [];
    return yield* mutateGroups<string[]>(root, [], (groups) => forgetEngineGroup(groups, engine));
  });
  const recordAdoption = Effect.fn("ResourceOwnership.recordAdoption")(function* (
    root: AbsolutePath,
    batch: AdoptionBatch,
    verifiedVolumes: readonly OwnedResource[],
  ) {
    const bucket = yield* open(inventoryKey(root));
    yield* bucket
      .modify((current) => {
        const existing = current === null ? undefined : validate(current, root, providerId);
        if (
          existing !== undefined &&
          ownedGroups(existing, engine, binding).some((group) =>
            group.adoptions?.some(
              (entry) => entry.dataRoot === batch.dataRoot && entry.previousAppId === batch.previousAppId,
            ),
          )
        )
          return [undefined, existing];
        const groups = recordGroupAdoption({
          groups: existing?.groups ?? [],
          engine,
          batch,
          verifiedVolumes,
        });
        return [
          undefined,
          validate(
            {
              appRoot: root,
              ownerKey: planAppIdentity({ root }).ownerKey,
              providerId: ProviderId.make(providerId),
              appIds: groupAppIds(groups),
              groups,
            },
            root,
            providerId,
          ),
        ];
      })
      .pipe(mapFailures((cause) => ownershipFailure(providerId, cause)));
  });
  return {
    identity: engine,
    load,
    loadRecord,
    loadOwned,
    loadForeign,
    forgetForeign,
    forgetUnverifiedStorageRecords,
    forgetEngine,
    prepare,
    retire,
    recordAdoption,
    summary: (root: AbsolutePath) => load(root).pipe(Effect.map(resourceOwnershipSummary)),
  };
};

/** The public summary of one inventory; an inventory with no members has none. */
export const resourceOwnershipSummary = (
  inventory: ResourceInventory | undefined,
): ResourceOwnership | undefined => {
  const resources = inventoryResources(inventory);
  const adoptions =
    inventory?.groups.flatMap(({ engine, adoptions }) =>
      (adoptions ?? []).map((batch) => ({ engine, receipts: batch.receipts })),
    ) ?? [];
  return inventory === undefined ||
    (resources.length === 0 && !adoptions.some((batch) => batch.receipts.length > 0))
    ? undefined
    : {
        appRoot: inventory.appRoot,
        ownerKey: inventory.ownerKey,
        providerId: inventory.providerId,
        appIds: [
          ...new Set([
            ...inventory.appIds,
            ...adoptions.flatMap((batch) => batch.receipts.map((receipt) => receipt.appId)),
          ]),
        ],
        members: [
          ...resources.map((resource) => ({
            kind: resource.kind,
            nativeName: resource.nativeName,
            appId: resource.appId,
            ...(resource.kind === "container" ? { service: resource.service } : {}),
            ...(resource.kind === "volume"
              ? { volumeClass: resource.volumeClass, volumeScope: resource.volumeScope }
              : {}),
          })),
          ...adoptions.flatMap((batch) =>
            batch.receipts.map((receipt) => ({
              kind: receipt.kind,
              nativeName: receipt.nativeName,
              appId: receipt.appId,
              dataRoot: receipt.dataRoot,
              ...(batch.engine === undefined ? {} : { engineFingerprint: batch.engine.fingerprint }),
              ...(receipt.kind === "volume"
                ? receipt.volumeInstance === undefined
                  ? {}
                  : { volumeInstance: receipt.volumeInstance }
                : { nativeId: receipt.nativeId }),
            })),
          ),
        ],
      };
};
