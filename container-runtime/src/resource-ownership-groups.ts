import { canonicalJson } from "@lando/sdk/digest";
import {
  type AppId,
  type AppPlanBase,
  type EngineIdentity,
  landoOwnedNetworkNames,
  planAppIdentity,
} from "@lando/sdk/schema";
import { SCRATCH_ID_LABEL, scratchLabelsForPlan } from "./labels.ts";
import { isSharedNetwork } from "./native-ownership.ts";
import {
  type AdoptionBatch,
  type InventoryGroup,
  type OwnedResource,
  type ResourceInventory,
  groupIsEmpty,
  legacyResourceDigest,
  ownershipFailure,
} from "./resource-ownership-inventory.ts";

const groupBelongsToEngine = (
  group: InventoryGroup,
  engine: EngineIdentity | undefined,
  binding: "legacy" | "exact",
): boolean =>
  group.engine === undefined ? binding === "legacy" : group.engine.fingerprint === engine?.fingerprint;

export const ownedGroups = (
  inventory: ResourceInventory,
  engine: EngineIdentity | undefined,
  binding: "legacy" | "exact" = "legacy",
) => inventory.groups.filter((group) => groupBelongsToEngine(group, engine, binding));

export const foreignGroups = (
  inventory: ResourceInventory,
  engine: EngineIdentity | undefined,
  binding: "legacy" | "exact" = "legacy",
) =>
  engine === undefined && binding === "legacy"
    ? []
    : inventory.groups.filter((group) => !groupBelongsToEngine(group, engine, binding));

const groupIndex = (groups: readonly InventoryGroup[], engine: EngineIdentity | undefined) =>
  groups.findIndex((group) => group.engine?.fingerprint === engine?.fingerprint);

export const groupAppIds = (groups: readonly InventoryGroup[]) => [
  ...new Set(groups.flatMap((group) => group.resources.map((item) => item.appId))),
];

const networkSlot = (item: OwnedResource) =>
  item.kind === "network"
    ? canonicalJson({
        appRoot: item.appRoot,
        ownerKey: item.ownerKey,
        providerId: item.providerId,
        appId: item.appId,
        nativeName: item.nativeName,
        role: item.role ?? null,
      })
    : undefined;

export const mergePlanGroups = (input: {
  readonly groups: readonly InventoryGroup[];
  readonly engine: EngineIdentity | undefined;
  readonly binding?: "legacy" | "exact";
  readonly resources: readonly OwnedResource[];
  readonly plan: AppPlanBase;
}): InventoryGroup[] => {
  const { groups, engine, binding = "legacy", resources, plan } = input;
  const owner = planAppIdentity(plan);
  const slotKey = (item: OwnedResource, slot = networkSlot(item)) =>
    slot === undefined ? `resource:${item.identityDigest}` : `network:${slot}`;
  const finalScratchId = scratchLabelsForPlan(plan)[SCRATCH_ID_LABEL];
  const finalNetworkNames = new Set(
    landoOwnedNetworkNames(plan).filter((name) => !isSharedNetwork(plan, name)),
  );
  const finalScratchSlots = new Set(
    finalScratchId === undefined
      ? []
      : resources
          .filter(
            (item) =>
              item.kind === "network" &&
              item.scratchId === finalScratchId &&
              finalNetworkNames.has(item.nativeName) &&
              (item.role === "authored") ===
                !!plan.networking?.authoredNetworks?.some(
                  (network) => !network.external && network.name === item.nativeName,
                ),
          )
          .map((item) => networkSlot(item)),
  );
  const targetIndex = groupIndex(groups, engine);
  const target = groups[targetIndex];
  // Only unattributed records can be claimed by a different group, not records from another engine.
  const donorIndex = engine === undefined || binding === "exact" ? -1 : groupIndex(groups, undefined);
  const donor = groups[donorIndex];
  const unionByKey = new Map<string, OwnedResource>();
  for (const item of [...(target?.resources ?? []), ...resources]) {
    const slot = networkSlot(item);
    const key = slotKey(item, slot);
    const existing = unionByKey.get(key);
    if (slot !== undefined && existing?.kind === "network" && item.kind === "network") {
      if (existing.scratchId !== undefined && item.scratchId === undefined) {
        // A prior scratch proof cannot be downgraded by an ordinary plan.
        // A previous ordinary attempt is allowed only when the final plan restores proof.
        if (!finalScratchSlots.has(slot)) throw ownershipFailure(plan.provider);
        continue;
      }
      if (
        existing.scratchId !== undefined &&
        item.scratchId !== undefined &&
        existing.scratchId !== item.scratchId
      )
        throw ownershipFailure(plan.provider);
    }
    unionByKey.set(key, item);
  }
  // Old unattributed rows still prove this data root, so they also suppress an unscoped duplicate.
  const pool = [...(target?.resources ?? []), ...(donor?.resources ?? []), ...resources];
  const scoped = new Set(
    pool
      .filter((item) => item.dataRoot === owner.dataRoot && item.dataRoot !== undefined)
      .map(legacyResourceDigest),
  );
  const union = [...unionByKey.values()].filter(
    (item) => item.dataRoot !== undefined || !scoped.has(item.identityDigest),
  );
  const attributedKeys = new Set(union.map((item) => slotKey(item)));
  const next: InventoryGroup = {
    ...(engine === undefined ? {} : { engine }),
    resources: union,
    ...(target?.adoptions === undefined ? {} : { adoptions: target.adoptions }),
  };
  const nextGroups = groups.map((group, index) => {
    if (index === targetIndex) return next;
    if (index === donorIndex)
      return {
        ...group,
        resources: group.resources.filter((item) => !attributedKeys.has(slotKey(item))),
      };
    return group;
  });
  if (targetIndex < 0) nextGroups.push(next);
  return nextGroups.filter((group) => !groupIsEmpty(group));
};

export const recordGroupAdoption = (input: {
  readonly groups: readonly InventoryGroup[];
  readonly engine: EngineIdentity | undefined;
  readonly batch: AdoptionBatch;
  readonly verifiedVolumes: readonly OwnedResource[];
}): readonly InventoryGroup[] => {
  const { groups, engine, batch, verifiedVolumes } = input;
  const targetIndex = groupIndex(groups, engine);
  const target = groups[targetIndex];
  const next: InventoryGroup = {
    ...(engine === undefined ? {} : { engine }),
    resources: [
      ...new Map(
        [...(target?.resources ?? []), ...verifiedVolumes].map((item) => [item.identityDigest, item]),
      ).values(),
    ],
    adoptions: [...(target?.adoptions ?? []), batch],
  };
  return targetIndex < 0
    ? [...groups, next]
    : groups.map((group, index) => (index === targetIndex ? next : group));
};

/**
 * Retires one member from the groups this run may act on: the connected engine's and the
 * unattributed one. Two engines can hold identical records for one app, so a member is addressed by
 * the group that holds it, never by its identity digest across every group.
 */
export const retireGroupResource = (
  groups: readonly InventoryGroup[],
  resource: OwnedResource,
  engine: EngineIdentity | undefined,
  binding: "legacy" | "exact" = "legacy",
) =>
  groups
    .map((group) => {
      if (!groupBelongsToEngine(group, engine, binding)) return group;
      return {
        ...group,
        resources: group.resources.filter((item) => item.identityDigest !== resource.identityDigest),
        // An empty batch still records that a data root's legacy adoption was checked.
        ...(group.adoptions === undefined
          ? {}
          : {
              adoptions: group.adoptions.map((batch) => ({
                ...batch,
                receipts: batch.receipts.filter(
                  (receipt) =>
                    receipt.kind !== resource.kind ||
                    receipt.nativeName !== resource.nativeName ||
                    receipt.appId !== resource.appId,
                ),
              })),
            }),
      };
    })
    .filter((group) => !groupIsEmpty(group));

export type ForeignRecordRelease = {
  readonly engine: EngineIdentity;
  readonly resources: string[];
};

type StorageRecordRelease = {
  readonly engine: EngineIdentity | undefined;
  readonly resources: string[];
};

export const forgetForeignGroups = (
  groups: readonly InventoryGroup[],
  input: {
    readonly engine: EngineIdentity | undefined;
    readonly binding: "legacy" | "exact";
    readonly appIds: readonly AppId[];
  },
) => {
  const { appIds, engine, binding } = input;
  const waived = new Set(appIds);
  const released: StorageRecordRelease[] = [];
  const remaining = groups
    .map((group) => {
      if (groupBelongsToEngine(group, engine, binding)) return group;
      const removed = group.resources.filter((item) => waived.has(item.appId));
      const adopted =
        binding === "legacy"
          ? []
          : (group.adoptions ?? []).flatMap((batch) =>
              batch.receipts.filter((receipt) => waived.has(receipt.appId)),
            );
      if (removed.length > 0 || adopted.length > 0)
        released.push({
          engine: group.engine,
          resources: [...new Set([...removed, ...adopted].map((item) => item.nativeName))],
        });
      return {
        ...group,
        resources: group.resources.filter((item) => !waived.has(item.appId)),
        ...(group.adoptions === undefined
          ? {}
          : {
              adoptions: group.adoptions
                .map((batch) => ({
                  ...batch,
                  receipts: batch.receipts.filter((receipt) => !waived.has(receipt.appId)),
                }))
                .filter(
                  (batch) =>
                    binding === "legacy" || !waived.has(batch.previousAppId) || batch.receipts.length > 0,
                ),
            }),
      };
    })
    .filter((group) => !groupIsEmpty(group));
  return { groups: remaining, result: released };
};

export const forgetEngineGroup = (groups: readonly InventoryGroup[], engine: EngineIdentity) => {
  const released = new Set<string>();
  const remaining = groups.filter((group) => {
    if (group.engine?.fingerprint !== engine.fingerprint) return true;
    for (const item of group.resources) released.add(item.nativeName);
    return false;
  });
  return { groups: remaining, result: [...released] };
};
